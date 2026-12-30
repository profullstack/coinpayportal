import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/checkout/sessions', () => ({
  eligibleMethods: vi.fn(async () => [{ code: 'USDC_POL' }, { code: 'PAYPAL' }]),
  generateSessionId: vi.fn(() => 'cs_abcdefghijklmnopqrstuvwx'),
}));

import { createSubscriptionCheckout, subscriptionDiscountUse } from './checkout';
import { DEFAULT_BILLING_BUSINESS_ID } from './plans';

/**
 * The discount side of createSubscriptionCheckout. The undiscounted session,
 * field by field, is pinned in upgrade.test.ts.
 */

const MERCHANT = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';

type Use = { paid: number; open: number } | 'error' | 'throws';

function fakeSupabase(use: Use = { paid: 0, open: 0 }) {
  const inserts: Array<{ table: string; row: Record<string, any> }> = [];
  const counts: Array<Record<string, unknown>> = [];
  const from = (table: string) => {
    const filters: Record<string, unknown> = {};
    const chain: any = {
      select: () => chain,
      eq: (column: string, value: unknown) => ((filters[column] = value), chain),
      gt: (column: string, value: unknown) => ((filters[`${column}>`] = value), chain),
      maybeSingle: async () =>
        table === 'merchants'
          ? { data: { id: MERCHANT, email: 'buyer@example.com' } }
          : table === 'businesses'
            ? { data: { id: DEFAULT_BILLING_BUSINESS_ID, merchant_id: OWNER } }
            : { data: null },
      insert: async (row: Record<string, any>) => {
        inserts.push({ table, row });
        return { error: null };
      },
      then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
        counts.push({ table, ...filters });
        if (use === 'throws') return reject(new Error('connection refused'));
        if (use === 'error') return resolve({ count: null, error: { message: 'boom' } });
        return resolve({ count: filters.status === 'paid' ? use.paid : use.open, error: null });
      },
    };
    return chain;
  };
  return { client: { from } as any, inserts, counts };
}

const input = (extra: Record<string, unknown> = {}) => ({
  merchantId: MERCHANT,
  planId: 'professional',
  billingPeriod: 'monthly' as const,
  ...extra,
});

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-06T12:00:00.000Z'));
  process.env.NEXT_PUBLIC_APP_URL = 'https://coinpayportal.com';
  delete process.env.COINPAY_BILLING_BUSINESS_ID;
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
  vi.useRealTimers();
});

describe('createSubscriptionCheckout without a code', () => {
  it('charges the plan price and reads nothing about discounts', async () => {
    const supabase = fakeSupabase();
    const out = await createSubscriptionCheckout(supabase.client, input());
    expect(out).toMatchObject({ success: true, session: { amount: 49 } });
    expect(supabase.inserts[0].row.amount).toBe(49);
    expect(supabase.inserts[0].row.description).toBe('Professional Plan - Monthly Subscription');
    expect(Object.keys(supabase.inserts[0].row.metadata).sort()).toEqual([
      'billing_period',
      'merchant_id',
      'plan_id',
      'type',
    ]);
    expect(supabase.counts).toHaveLength(0);

    // An empty code is no code.
    const empty = fakeSupabase();
    expect(await createSubscriptionCheckout(empty.client, input({ discountCode: '' }))).toMatchObject({
      success: true,
      session: { amount: 49 },
    });
    expect(empty.counts).toHaveLength(0);
  });
});

describe('createSubscriptionCheckout with a discount code', () => {
  it('charges half, for either term, and returns the discounted amount', async () => {
    const monthly = fakeSupabase();
    const out = await createSubscriptionCheckout(monthly.client, input({ discountCode: 'STAY50' }));
    expect(out).toMatchObject({ success: true, session: { amount: 24.5, path: '/checkout/cs_abcdefghijklmnopqrstuvwx' } });
    expect(monthly.inserts[0].row).toMatchObject({
      amount: 24.5,
      currency: 'USD',
      description: 'Professional Plan - Monthly Subscription (50% off)',
      account_id: MERCHANT,
      metadata: { discount_code: 'STAY50', discount_percent: 50, list_price: 49 },
    });

    const yearly = fakeSupabase();
    const year = await createSubscriptionCheckout(yearly.client, input({ billingPeriod: 'yearly', discountCode: ' stay50 ' }));
    expect(year).toMatchObject({ success: true, session: { amount: 245 } });
    expect(yearly.inserts[0].row).toMatchObject({
      amount: 245,
      description: 'Professional Plan - Annual Subscription (50% off)',
      metadata: { discount_code: 'STAY50', discount_percent: 50, list_price: 490 },
    });
  });

  it('counts this merchant discounted checkouts on the billing business, paid and still open', async () => {
    const supabase = fakeSupabase();
    await createSubscriptionCheckout(supabase.client, input({ discountCode: 'STAY50' }));
    expect(supabase.counts).toHaveLength(2);
    for (const count of supabase.counts) {
      expect(count).toMatchObject({
        table: 'checkout_sessions',
        business_id: DEFAULT_BILLING_BUSINESS_ID,
        account_id: MERCHANT,
        'metadata->>discount_code': 'STAY50',
      });
    }
    const open = supabase.counts.find((c) => c.status === 'open');
    expect(open).toMatchObject({ 'expires_at>': '2026-06-06T12:00:00.000Z' });
    expect(supabase.counts.find((c) => c.status === 'paid')).toBeDefined();
  });

  it('refuses an unknown code rather than charging the full price', async () => {
    const supabase = fakeSupabase();
    const out = await createSubscriptionCheckout(supabase.client, input({ discountCode: 'HALF' }));
    expect(out).toEqual({ success: false, status: 400, error: 'That discount code is not valid', code: 'INVALID_DISCOUNT' });
    expect(supabase.inserts).toHaveLength(0);
  });

  it('refuses a second use once a discounted checkout has been paid', async () => {
    const supabase = fakeSupabase({ paid: 1, open: 0 });
    const out = await createSubscriptionCheckout(supabase.client, input({ discountCode: 'STAY50' }));
    expect(out).toMatchObject({ success: false, status: 409, code: 'DISCOUNT_USED' });
    expect(supabase.inserts).toHaveLength(0);
  });

  it('refuses a third discounted checkout while two are open', async () => {
    const supabase = fakeSupabase({ paid: 0, open: 2 });
    const out = await createSubscriptionCheckout(supabase.client, input({ discountCode: 'STAY50' }));
    expect(out).toMatchObject({ success: false, status: 409, code: 'DISCOUNT_PENDING' });
    expect(supabase.inserts).toHaveLength(0);
  });

  it('opens nothing when it cannot tell whether the discount was used', async () => {
    for (const failure of ['error', 'throws'] as const) {
      const supabase = fakeSupabase(failure);
      const out = await createSubscriptionCheckout(supabase.client, input({ discountCode: 'STAY50' }));
      expect(out).toEqual({ success: false, status: 500, error: 'Failed to start checkout' });
      expect(supabase.inserts).toHaveLength(0);
    }
  });
});

describe('subscriptionDiscountUse', () => {
  it('returns the paid and open counts', async () => {
    expect(await subscriptionDiscountUse(fakeSupabase({ paid: 1, open: 2 }).client, MERCHANT, 'STAY50')).toEqual({
      paid: 1,
      open: 2,
    });
  });

  it('is null, never zero, when the counts cannot be read', async () => {
    expect(await subscriptionDiscountUse(fakeSupabase('error').client, MERCHANT, 'STAY50')).toBeNull();
    expect(await subscriptionDiscountUse(fakeSupabase('throws').client, MERCHANT, 'STAY50')).toBeNull();
  });
});
