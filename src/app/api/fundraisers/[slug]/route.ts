import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { callerFrom, canManage, isAdmin } from '@/lib/fundraisers/access';
import {
  FUNDRAISER_COLUMNS,
  creditFundraiserFromCheckoutSession,
  listUpdates,
  loadFundraiserBySlug,
  managerFundraiser,
  organizerName,
  publicFundraiser,
  recentDonations,
  type FundraiserRow,
} from '@/lib/fundraisers/service';
import { notifyAdminsOfSubmission } from '@/lib/fundraisers/notify';
import {
  FUNDRAISER_STATUSES,
  PUBLIC_STATUSES,
  editNeedsReview,
  ownerMayChangeStatus,
  validateFundraiserFields,
} from '@/lib/fundraisers/validate';

type Ctx = { params: Promise<{ slug: string }> };

function db(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? createClient(url, key) : null;
}

/**
 * GET /api/fundraisers/:slug — public campaign, recent donations and updates.
 * A campaign that is not approved (in review, rejected, removed) reads as not
 * found to everyone but its organizer and admins.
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
  const admin = !!(caller && caller.kind === 'merchant' && (await isAdmin(supabase, caller.merchantId)));
  if (!row || (!PUBLIC_STATUSES.includes(row.status) && !manager && !admin)) {
    return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });
  }

  const [organizer, donations, updates] = await Promise.all([
    organizerName(supabase, row.business_id),
    recentDonations(supabase, row.id),
    listUpdates(supabase, row.id),
  ]);
  return NextResponse.json({
    success: true,
    fundraiser: manager || admin ? managerFundraiser(row, organizer) : publicFundraiser(row, organizer),
    donations,
    updates,
    can_manage: manager,
  });
}

/**
 * PATCH /api/fundraisers/:slug — the organizer edits the campaign or changes
 * status within what ownerMayChangeStatus allows (pause/resume/close after
 * approval, resubmit after rejection, withdraw while in review). Editing a
 * donor-facing field of an approved campaign sends it back to review.
 * Approving, rejecting and removing are admin actions: /api/admin/fundraisers/:slug.
 */
export async function PATCH(request: NextRequest, { params }: Ctx) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const { slug } = await params;
  const caller = await callerFrom(supabase, request.headers.get('authorization'));
  if (!caller) return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });

  const row = await loadFundraiserBySlug(supabase, slug);
  if (!row || !(await canManage(supabase, caller, row))) {
    return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });
  }
  if (row.status === 'removed') {
    return NextResponse.json({ success: false, error: 'This fundraiser was removed by CoinPay. Contact support.', code: 'REMOVED' }, { status: 403 });
  }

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
  let nextStatus: string = row.status;
  if (body.status !== undefined) {
    const status = String(body.status);
    if (!(FUNDRAISER_STATUSES as readonly string[]).includes(status)) {
      return NextResponse.json({ success: false, error: 'Invalid status', code: 'INVALID_STATUS' }, { status: 400 });
    }
    if (!ownerMayChangeStatus(row.status, status)) {
      const error =
        status === 'active' && (row.status === 'pending_review' || row.status === 'rejected')
          ? 'This fundraiser goes live once CoinPay approves it.'
          : `Cannot change status from ${row.status} to ${status}`;
      return NextResponse.json({ success: false, error, code: 'STATUS_NOT_ALLOWED' }, { status: 403 });
    }
    nextStatus = status;
  }

  const fields = { ...body };
  delete fields.status;
  delete fields.slug;
  delete fields.business_id;
  delete fields.review_note;
  if (Object.keys(fields).length > 0) {
    const parsed = validateFundraiserFields(fields, { partial: true });
    if (!parsed.ok) return NextResponse.json({ success: false, error: parsed.error, code: parsed.code }, { status: 400 });
    Object.assign(update, parsed.value);
    // An approved page cannot be swapped for different content without a new review.
    if (PUBLIC_STATUSES.includes(nextStatus) && nextStatus !== 'closed' && editNeedsReview(row as unknown as Record<string, unknown>, parsed.value)) {
      nextStatus = 'pending_review';
    }
  }

  const resubmitted = nextStatus === 'pending_review' && row.status !== 'pending_review';
  if (nextStatus !== row.status) update.status = nextStatus;
  if (resubmitted) update.submitted_at = new Date().toISOString();
  if (Object.keys(update).length === 0) {
    return NextResponse.json({ success: false, error: 'Nothing to update' }, { status: 400 });
  }
  update.updated_at = new Date().toISOString();

  const { data, error } = await supabase
    .from('fundraisers')
    .update(update)
    .eq('id', row.id)
    .eq('status', row.status) // lost a race with an admin decision: refuse rather than overwrite it
    .select(FUNDRAISER_COLUMNS)
    .maybeSingle();
  if (error) {
    console.error('[Fundraisers] update failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to update fundraiser' }, { status: 500 });
  }
  if (!data) {
    return NextResponse.json({ success: false, error: 'The fundraiser changed meanwhile. Reload and try again.', code: 'CONFLICT' }, { status: 409 });
  }
  const organizer = await organizerName(supabase, row.business_id);
  const saved = data as FundraiserRow;
  if (resubmitted) await notifyAdminsOfSubmission(supabase, saved, organizer);
  return NextResponse.json({
    success: true,
    fundraiser: managerFundraiser(saved, organizer),
    ...(resubmitted ? { message: 'Sent for review. It is hidden until CoinPay approves the changes.' } : {}),
  });
}
