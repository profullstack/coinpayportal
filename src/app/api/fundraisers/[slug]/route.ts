import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { callerFrom, canManage, isAdmin } from '@/lib/fundraisers/access';
import {
  FUNDRAISER_COLUMNS,
  creditFundraiserFromCheckoutSession,
  listUpdates,
  loadFundraiserBySlug,
  organizerName,
  publicFundraiser,
  recentDonations,
  type FundraiserRow,
} from '@/lib/fundraisers/service';
import { FUNDRAISER_STATUSES, OWNER_STATUSES, validateFundraiserFields, type FundraiserStatus } from '@/lib/fundraisers/validate';

type Ctx = { params: Promise<{ slug: string }> };

function db(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? createClient(url, key) : null;
}

/**
 * GET /api/fundraisers/:slug — public campaign, recent donations and updates.
 * ?thanks=cs_... (the checkout success redirect) credits that session now if
 * its webhook has not landed yet; the call is idempotent.
 */
export async function GET(request: NextRequest, { params }: Ctx) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const { slug } = await params;
  const thanks = request.nextUrl.searchParams.get('thanks');
  if (thanks) await creditFundraiserFromCheckoutSession(supabase, thanks);

  const row = await loadFundraiserBySlug(supabase, slug);
  const caller = await callerFrom(supabase, request.headers.get('authorization'));
  const manager = !!(row && caller && (await canManage(supabase, caller, row)));
  if (!row || (row.status === 'removed' && !manager)) {
    return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });
  }

  const [organizer, donations, updates] = await Promise.all([
    organizerName(supabase, row.business_id),
    recentDonations(supabase, row.id),
    listUpdates(supabase, row.id),
  ]);
  return NextResponse.json({
    success: true,
    fundraiser: { ...publicFundraiser(row, organizer), ...(manager ? { business_id: row.business_id } : {}) },
    donations,
    updates,
    can_manage: manager,
  });
}

/**
 * PATCH /api/fundraisers/:slug — the organizer edits the campaign or sets
 * status active|paused|closed. Only an admin may set (or lift) `removed`.
 */
export async function PATCH(request: NextRequest, { params }: Ctx) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const { slug } = await params;
  const caller = await callerFrom(supabase, request.headers.get('authorization'));
  if (!caller) return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });

  const row = await loadFundraiserBySlug(supabase, slug);
  if (!row) return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });
  const admin = caller.kind === 'merchant' && (await isAdmin(supabase, caller.merchantId));
  const manager = await canManage(supabase, caller, row);
  if (!manager && !admin) return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });

  const rl = await checkRateLimitAsync(caller.merchantId, 'fundraiser_write');
  if (!rl.allowed) return NextResponse.json({ success: false, error: 'Too many requests. Try again later.' }, { status: 429 });

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Request body must be JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ success: false, error: 'Request body must be a JSON object' }, { status: 400 });
  }

  const update: Record<string, unknown> = {};
  if (body.status !== undefined) {
    const status = body.status as FundraiserStatus;
    if (!(FUNDRAISER_STATUSES as readonly string[]).includes(String(status))) {
      return NextResponse.json({ success: false, error: 'Invalid status', code: 'INVALID_STATUS' }, { status: 400 });
    }
    const touchesRemoved = status === 'removed' || row.status === 'removed';
    if (touchesRemoved && !admin) {
      return NextResponse.json(
        { success: false, error: 'This fundraiser was removed by CoinPay. Contact support.', code: 'REMOVED' },
        { status: 403 }
      );
    }
    if (!admin && !OWNER_STATUSES.includes(status)) {
      return NextResponse.json({ success: false, error: 'Invalid status', code: 'INVALID_STATUS' }, { status: 400 });
    }
    update.status = status;
  }

  const fields = { ...body };
  delete fields.status;
  delete fields.slug;
  delete fields.business_id;
  if (Object.keys(fields).length > 0) {
    if (row.status === 'removed' && !admin) {
      return NextResponse.json({ success: false, error: 'This fundraiser was removed by CoinPay.', code: 'REMOVED' }, { status: 403 });
    }
    const parsed = validateFundraiserFields(fields, { partial: true });
    if (!parsed.ok) return NextResponse.json({ success: false, error: parsed.error, code: parsed.code }, { status: 400 });
    Object.assign(update, parsed.value);
  }
  if (Object.keys(update).length === 0) {
    return NextResponse.json({ success: false, error: 'Nothing to update' }, { status: 400 });
  }
  update.updated_at = new Date().toISOString();

  const { data, error } = await supabase
    .from('fundraisers')
    .update(update)
    .eq('id', row.id)
    .select(FUNDRAISER_COLUMNS)
    .single();
  if (error || !data) {
    console.error('[Fundraisers] update failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to update fundraiser' }, { status: 500 });
  }
  const organizer = await organizerName(supabase, row.business_id);
  return NextResponse.json({
    success: true,
    fundraiser: { ...publicFundraiser(data as FundraiserRow, organizer), business_id: row.business_id },
  });
}
