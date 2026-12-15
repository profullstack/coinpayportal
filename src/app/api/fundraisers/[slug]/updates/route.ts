import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { callerFrom, canManage } from '@/lib/fundraisers/access';
import { listUpdates, loadFundraiserBySlug } from '@/lib/fundraisers/service';
import { PUBLIC_STATUSES } from '@/lib/fundraisers/validate';

type Ctx = { params: Promise<{ slug: string }> };

function db() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? createClient(url, key) : null;
}

/** GET /api/fundraisers/:slug/updates — public. */
export async function GET(_request: NextRequest, { params }: Ctx) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const { slug } = await params;
  const row = await loadFundraiserBySlug(supabase, slug);
  if (!row || !PUBLIC_STATUSES.includes(row.status)) return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });
  return NextResponse.json({ success: true, updates: await listUpdates(supabase, row.id, 100) });
}

/** POST /api/fundraisers/:slug/updates { body } — organizer posts a campaign update. */
export async function POST(request: NextRequest, { params }: Ctx) {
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
    return NextResponse.json({ success: false, error: 'This fundraiser was removed by CoinPay.', code: 'REMOVED' }, { status: 403 });
  }
  const rl = await checkRateLimitAsync(caller.merchantId, 'fundraiser_write');
  if (!rl.allowed) return NextResponse.json({ success: false, error: 'Too many requests. Try again later.' }, { status: 429 });

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Request body must be JSON' }, { status: 400 });
  }
  const text = typeof body?.body === 'string' ? body.body.trim() : '';
  if (!text || text.length > 5000) {
    return NextResponse.json({ success: false, error: 'body is required (1-5000 characters)', code: 'INVALID_BODY' }, { status: 400 });
  }
  const { data, error } = await supabase
    .from('fundraiser_updates')
    .insert({ fundraiser_id: row.id, body: text })
    .select('id, body, created_at')
    .single();
  if (error || !data) {
    console.error('[Fundraisers] update insert failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to post update' }, { status: 500 });
  }
  await supabase.from('fundraisers').update({ updated_at: new Date().toISOString() }).eq('id', row.id);
  return NextResponse.json({ success: true, update: data }, { status: 201 });
}
