import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { eligibleMethods } from '@/lib/checkout/sessions';
import { verifyBusinessAccess } from '@/lib/wallets/supported-coins';
import { callerFrom } from '@/lib/fundraisers/access';
import {
  FUNDRAISER_COLUMNS,
  managerFundraiser,
  publicFundraiser,
  uniqueSlug,
  type FundraiserRow,
} from '@/lib/fundraisers/service';
import { notifyAdminsOfSubmission } from '@/lib/fundraisers/notify';
import { FUNDRAISER_CATEGORIES, isValidSlug, slugify, validateFundraiserFields } from '@/lib/fundraisers/validate';

function db(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? createClient(url, key) : null;
}

async function organizerNames(supabase: SupabaseClient, rows: FundraiserRow[]): Promise<Map<string, string>> {
  const ids = Array.from(new Set(rows.map((r) => r.business_id)));
  if (ids.length === 0) return new Map();
  const { data } = await supabase.from('businesses').select('id, name').in('id', ids);
  return new Map((data ?? []).map((b) => [b.id as string, b.name as string]));
}

/**
 * GET /api/fundraisers
 *   Public: active campaigns, newest activity first. ?category=, ?q=, ?limit= (max 60), ?offset=
 *   ?mine=1 with a session token or business key: the caller's own campaigns, every status.
 */
export async function GET(request: NextRequest) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const sp = request.nextUrl.searchParams;
  const limit = Math.min(Math.max(Number(sp.get('limit')) || 24, 1), 60);
  const offset = Math.max(Number(sp.get('offset')) || 0, 0);

  if (sp.get('mine') === '1') {
    const caller = await callerFrom(supabase, request.headers.get('authorization'));
    if (!caller) return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });
    let query = supabase.from('fundraisers').select(FUNDRAISER_COLUMNS).order('created_at', { ascending: false });
    query = caller.kind === 'business' ? query.eq('business_id', caller.businessId) : query.eq('merchant_id', caller.merchantId);
    const { data, error } = await query.range(offset, offset + limit - 1);
    if (error) return NextResponse.json({ success: false, error: 'Failed to load fundraisers' }, { status: 500 });
    const rows = (data ?? []) as FundraiserRow[];
    const names = await organizerNames(supabase, rows);
    return NextResponse.json({
      success: true,
      fundraisers: rows.map((r) => managerFundraiser(r, names.get(r.business_id) ?? null)),
    });
  }

  let query = supabase
    .from('fundraisers')
    .select(FUNDRAISER_COLUMNS)
    .eq('status', 'active')
    .order('updated_at', { ascending: false });
  const category = sp.get('category');
  if (category && (FUNDRAISER_CATEGORIES as readonly string[]).includes(category)) query = query.eq('category', category);
  const q = (sp.get('q') || '').trim().slice(0, 80);
  if (q) query = query.ilike('title', `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
  const { data, error } = await query.range(offset, offset + limit - 1);
  if (error) return NextResponse.json({ success: false, error: 'Failed to load fundraisers' }, { status: 500 });
  const rows = (data ?? []) as FundraiserRow[];
  const names = await organizerNames(supabase, rows);
  return NextResponse.json(
    { success: true, fundraisers: rows.map((r) => publicFundraiser(r, names.get(r.business_id) ?? null)) },
    { headers: { 'Cache-Control': 'public, max-age=30' } }
  );
}

/**
 * POST /api/fundraisers  (session token with business_id, or a business API key)
 * { business_id, title, goal_usd, story?, summary?, beneficiary?, category?, image_url?, ends_at?, slug? }
 * Donations settle to that business's wallets (or PayPal), so it must be able to receive one.
 */
export async function POST(request: NextRequest) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const caller = await callerFrom(supabase, request.headers.get('authorization'));
  if (!caller) return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });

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

  let businessId: string;
  if (caller.kind === 'business') {
    if (body.business_id && body.business_id !== caller.businessId) {
      return NextResponse.json({ success: false, error: 'business_id does not match API key scope' }, { status: 403 });
    }
    businessId = caller.businessId;
  } else {
    if (typeof body.business_id !== 'string' || !body.business_id) {
      return NextResponse.json({ success: false, error: 'business_id is required: the business that receives the donations' }, { status: 400 });
    }
    businessId = body.business_id;
    const access = await verifyBusinessAccess(supabase, businessId, caller.merchantId, 'business.update');
    if (!access.ok) return NextResponse.json({ success: false, error: access.error }, { status: access.status ?? 404 });
  }

  const parsed = validateFundraiserFields(body);
  if (!parsed.ok) return NextResponse.json({ success: false, error: parsed.error, code: parsed.code }, { status: 400 });

  const { data: business } = await supabase.from('businesses').select('id, name, merchant_id').eq('id', businessId).maybeSingle();
  if (!business) return NextResponse.json({ success: false, error: 'Business not found' }, { status: 404 });

  const methods = await eligibleMethods(supabase, {
    business_id: business.id,
    merchant_id: business.merchant_id || caller.merchantId,
    allowed_methods: null,
  });
  if (methods.length === 0) {
    return NextResponse.json(
      {
        success: false,
        error: 'This business cannot receive donations yet: add a wallet for at least one coin (or connect PayPal) first',
        code: 'NO_PAYMENT_METHODS',
      },
      { status: 400 }
    );
  }

  let slug: string;
  if (body.slug !== undefined && body.slug !== null && body.slug !== '') {
    if (!isValidSlug(body.slug)) {
      return NextResponse.json(
        { success: false, error: 'slug must be 3-60 lowercase letters, digits or dashes', code: 'INVALID_SLUG' },
        { status: 400 }
      );
    }
    const { data: taken } = await supabase.from('fundraisers').select('id').eq('slug', body.slug).maybeSingle();
    if (taken) return NextResponse.json({ success: false, error: 'That link is taken', code: 'SLUG_TAKEN' }, { status: 409 });
    slug = body.slug;
  } else {
    slug = await uniqueSlug(supabase, slugify(parsed.value.title!));
    if (!isValidSlug(slug)) slug = await uniqueSlug(supabase, `fund-${slug}`);
  }

  const { data: row, error } = await supabase
    .from('fundraisers')
    .insert({
      ...parsed.value,
      slug,
      merchant_id: business.merchant_id || caller.merchantId,
      business_id: business.id,
      // Nothing is public or takes money until an admin approves it.
      status: 'pending_review',
      submitted_at: new Date().toISOString(),
    })
    .select(FUNDRAISER_COLUMNS)
    .single();
  if (error || !row) {
    console.error('[Fundraisers] insert failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to create fundraiser' }, { status: 500 });
  }
  await notifyAdminsOfSubmission(supabase, row as FundraiserRow, business.name);
  return NextResponse.json(
    {
      success: true,
      fundraiser: managerFundraiser(row as FundraiserRow, business.name),
      message: 'Submitted for review. It goes public once CoinPay approves it, usually within a day.',
    },
    { status: 201 }
  );
}
