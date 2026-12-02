import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyToken } from '@/lib/auth/jwt';
import { getJwtSecret } from '@/lib/secrets';
import { getStripe } from '@/lib/server/optional-deps';
import { resolveBusinessScope } from '@/lib/auth/tenant-scope';

/**
 * GET /api/stripe/balance
 * Get Stripe balance summary for authenticated merchant
 */
export async function GET(request: NextRequest) {
  try {
    // Get token from Authorization header
    const authHeader = request.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json(
        { success: false, error: 'Missing authorization header' },
        { status: 401 }
      );
    }

    const token = authHeader.substring(7);
    
    // Verify token
    const jwtSecret = getJwtSecret();
    if (!jwtSecret) {
      return NextResponse.json(
        { success: false, error: 'Server configuration error' },
        { status: 500 }
      );
    }

    let decoded;
    try {
      decoded = verifyToken(token, jwtSecret);
    } catch (error) {
      return NextResponse.json(
        { success: false, error: 'Invalid or expired token' },
        { status: 401 }
      );
    }

    const merchantId = decoded.userId;
    const { searchParams } = new URL(request.url);
    const businessId = searchParams.get('business_id');

    if (!businessId) {
      return NextResponse.json(
        { success: false, error: 'business_id query parameter is required' },
        { status: 400 }
      );
    }

    // Create Supabase client
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseKey) {
      return NextResponse.json(
        { success: false, error: 'Server configuration error' },
        { status: 500 }
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // The token proves who the caller is, not which business they may read.
    // `business_id` came straight from the query string and was used with the
    // service-role client, so any signed-in merchant could read any other
    // business's Stripe balance and payout status by naming its id.
    const tenant = await resolveBusinessScope(supabase, merchantId, businessId, 'business.read');
    if (!tenant.ok) {
      return NextResponse.json(
        { success: false, error: tenant.error },
        { status: tenant.status }
      );
    }

    // Get business's Stripe account
    const { data: stripeAccount, error: accountError } = await supabase
      .from('stripe_accounts')
      .select('stripe_account_id, charges_enabled, payouts_enabled')
      .eq('business_id', businessId)
      .single();

    if (accountError || !stripeAccount) {
      return NextResponse.json(
        { success: false, error: 'Stripe account not found' },
        { status: 404 }
      );
    }

    if (!stripeAccount.stripe_account_id) {
      return NextResponse.json(
        { success: false, error: 'Stripe account not properly configured' },
        { status: 400 }
      );
    }

    let stripeBalance;
    try {
      // Get balance from Stripe for the connected account
      stripeBalance = await (await getStripe()).balance.retrieve({
        stripeAccount: stripeAccount.stripe_account_id,
      });
    } catch (stripeError: any) {
      console.error('Error fetching Stripe balance:', stripeError);
      return NextResponse.json(
        { success: false, error: 'Failed to fetch Stripe balance' },
        { status: 500 }
      );
    }

    // Transform Stripe balance data
    const available = stripeBalance.available.map((balance: any) => ({
      amount_cents: balance.amount,
      amount_usd: (balance.amount / 100).toFixed(2),
      currency: balance.currency,
    }));

    const pending = stripeBalance.pending.map((balance: any) => ({
      amount_cents: balance.amount,
      amount_usd: (balance.amount / 100).toFixed(2),
      currency: balance.currency,
    }));

    // Calculate totals (assuming primary currency is USD)
    const totalAvailable = available.find((b: any) => b.currency === 'usd')?.amount_cents || 0;
    const totalPending = pending.find((b: any) => b.currency === 'usd')?.amount_cents || 0;

    const transformedBalance = {
      available: {
        total_usd: (totalAvailable / 100).toFixed(2),
        by_currency: available,
      },
      pending: {
        total_usd: (totalPending / 100).toFixed(2),
        by_currency: pending,
      },
      account_status: {
        charges_enabled: stripeAccount.charges_enabled,
        payouts_enabled: stripeAccount.payouts_enabled,
      },
    };

    return NextResponse.json(
      { success: true, balance: transformedBalance },
      { status: 200 }
    );
  } catch (error) {
    console.error('Get Stripe balance error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
