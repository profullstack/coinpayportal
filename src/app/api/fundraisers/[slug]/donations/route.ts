import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { callerFrom, canManage } from '@/lib/fundraisers/access';
import { loadFundraiserBySlug } from '@/lib/fundraisers/service';

type Ctx = { params: Promise<{ slug: string }> };

/**
 * GET /api/fundraisers/:slug/donations — organizer only. Every donation with
 * the donor's email (for thank-yous and receipts), paid and pending.
 * ?status=paid|pending, ?format=csv
 */
export async function GET(request: NextRequest, { params }: Ctx) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const supabase = createClient(url, key);
  const { slug } = await params;
  const caller = await callerFrom(supabase, request.headers.get('authorization'));
  if (!caller) return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });
  const row = await loadFundraiserBySlug(supabase, slug);
  if (!row || !(await canManage(supabase, caller, row))) {
    return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });
  }

  let query = supabase
    .from('fundraiser_donations')
    .select('id, checkout_session_id, amount_usd, donor_name, donor_email, message, is_anonymous, status, paid_method, created_at, paid_at')
    .eq('fundraiser_id', row.id)
    .order('created_at', { ascending: false })
    .limit(1000);
  const status = request.nextUrl.searchParams.get('status');
  if (status === 'paid' || status === 'pending') query = query.eq('status', status);
  const { data, error } = await query;
  if (error) return NextResponse.json({ success: false, error: 'Failed to load donations' }, { status: 500 });
  const donations = (data ?? []).map((d) => ({ ...d, amount_usd: Number(d.amount_usd) }));

  if (request.nextUrl.searchParams.get('format') === 'csv') {
    const cols = ['paid_at', 'status', 'amount_usd', 'donor_name', 'donor_email', 'is_anonymous', 'paid_method', 'message', 'checkout_session_id'] as const;
    const esc = (v: unknown) => {
      let s = v === null || v === undefined ? '' : String(v);
      // Neutralize spreadsheet formulas in donor-supplied text.
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(','), ...donations.map((d) => cols.map((c) => esc(d[c])).join(','))].join('\n');
    return new NextResponse(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${row.slug}-donations.csv"`,
      },
    });
  }
  return NextResponse.json({ success: true, donations });
}
