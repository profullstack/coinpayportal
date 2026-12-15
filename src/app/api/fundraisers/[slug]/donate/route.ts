import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { getClientIp } from '@/lib/web-wallet/client-ip';
import { createDonationCheckout, loadFundraiserBySlug } from '@/lib/fundraisers/service';
import { PUBLIC_STATUSES, validateDonationInput } from '@/lib/fundraisers/validate';

type Ctx = { params: Promise<{ slug: string }> };

/**
 * POST /api/fundraisers/:slug/donate — public, no account needed.
 * { amount, donor_email, donor_name?, message?, is_anonymous? }
 * -> 201 { checkout_url }: the donor picks any coin the organizer receives, or PayPal.
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const supabase = createClient(url, key);

  const rl = await checkRateLimitAsync(getClientIp(request), 'fundraiser_donate');
  if (!rl.allowed) {
    return NextResponse.json({ success: false, error: 'Too many donation attempts. Try again in a few minutes.' }, { status: 429 });
  }

  const { slug } = await params;
  const fundraiser = await loadFundraiserBySlug(supabase, slug);
  if (!fundraiser || !PUBLIC_STATUSES.includes(fundraiser.status)) {
    return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Request body must be JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ success: false, error: 'Request body must be a JSON object' }, { status: 400 });
  }

  const parsed = validateDonationInput(body);
  if (!parsed.ok) return NextResponse.json({ success: false, error: parsed.error, code: parsed.code }, { status: 400 });

  const result = await createDonationCheckout(supabase, fundraiser, parsed.value);
  if (!result.success) {
    return NextResponse.json({ success: false, error: result.error, code: result.code }, { status: result.status });
  }
  return NextResponse.json(
    { success: true, checkout_url: result.checkout_url, session_id: result.session_id, expires_at: result.expires_at },
    { status: 201 }
  );
}
