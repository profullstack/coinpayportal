import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireAdmin } from '@/lib/auth/admin-guard';
import { FUNDRAISER_COLUMNS, managerFundraiser, type FundraiserRow } from '@/lib/fundraisers/service';
import { FUNDRAISER_STATUSES } from '@/lib/fundraisers/validate';

/**
 * GET /api/admin/fundraisers?status=pending_review (default) | any status | all
 * The review queue, oldest submission first, with organizer and owner email.
 */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const supabase = createClient(url, key);

  const status = request.nextUrl.searchParams.get('status') || 'pending_review';
  let query = supabase.from('fundraisers').select(FUNDRAISER_COLUMNS).limit(200);
  if (status !== 'all') {
    if (!(FUNDRAISER_STATUSES as readonly string[]).includes(status)) {
      return NextResponse.json({ success: false, error: 'Invalid status' }, { status: 400 });
    }
    query = query.eq('status', status);
  }
  query = status === 'pending_review' ? query.order('submitted_at', { ascending: true }) : query.order('updated_at', { ascending: false });
  const { data, error } = await query;
  if (error) return NextResponse.json({ success: false, error: 'Failed to load fundraisers' }, { status: 500 });
  const rows = (data ?? []) as FundraiserRow[];

  const bizIds = Array.from(new Set(rows.map((r) => r.business_id)));
  const merchantIds = Array.from(new Set(rows.map((r) => r.merchant_id)));
  const [{ data: biz }, { data: merchants }, { count: pending }] = await Promise.all([
    bizIds.length ? supabase.from('businesses').select('id, name').in('id', bizIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
    merchantIds.length ? supabase.from('merchants').select('id, email, created_at').in('id', merchantIds) : Promise.resolve({ data: [] as { id: string; email: string; created_at: string }[] }),
    supabase.from('fundraisers').select('id', { count: 'exact', head: true }).eq('status', 'pending_review'),
  ]);
  const bizName = new Map((biz ?? []).map((b) => [b.id as string, b.name as string]));
  const owner = new Map((merchants ?? []).map((m) => [m.id as string, { email: m.email as string, since: m.created_at as string }]));

  return NextResponse.json({
    success: true,
    pending_count: pending ?? 0,
    fundraisers: rows.map((r) => ({
      ...managerFundraiser(r, bizName.get(r.business_id) ?? null),
      owner_email: owner.get(r.merchant_id)?.email ?? null,
      owner_since: owner.get(r.merchant_id)?.since ?? null,
    })),
  });
}
