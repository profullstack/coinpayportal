import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({
  getSupabaseAdmin: vi.fn(),
}));

// subscriptionDiscountUse lives in ./checkout, which reads the payments stack.
vi.mock('@/lib/checkout/sessions', () => ({
  eligibleMethods: vi.fn(async () => []),
  generateSessionId: vi.fn(() => 'cs_abcdefghijklmnopqrstuvwx'),
}));

import { getSupabaseAdmin } from '@/lib/supabase/server';
import { DEFAULT_BILLING_BUSINESS_ID } from './plans';
import {
  describeExitOffer,
  exitOfferForMerchant,
  exitOfferForSession,
  exitOfferForUpgradePage,
  exitOfferHref,
} from './exit-offer';

const MERCHANT = '11111111-1111-4111-8111-111111111111';

/** A client answering the two head counts: discounted checkouts paid, and open. */
function fakeSupabase(use: { paid: number; open: number } | 'error' | 'throws' = { paid: 0, open: 0 }) {
  const queries: Array<Record<string, unknown>> = [];
  const from = vi.fn((table: string) => {
    const filters: Record<string, unknown> = { table };
    queries.push(filters);
    const chain: any = {
      select: () => chain,
      eq: (column: string, value: unknown) => ((filters[column] = value), chain),
      gt: (column: string, value: unknown) => ((filters[`${column}>`] = value), chain),
      then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
        if (use === 'throws') return reject(new Error('connection refused'));
        if (use === 'error') return resolve({ count: null, error: { message: 'boom' } });
        return resolve({ count: filters.status === 'paid' ? use.paid : use.open, error: null });
      },
    };
    return chain;
  });
  return { client: { from } as any, from, queries };
}

const OFFER = {
  code: 'STAY50',
  percent: 50,
  href: '/upgrade?code=STAY50&source=exit-offer',
  terms: [
    { period: 'monthly', name: 'Monthly', was: '$49', now: '$24.50' },
    { period: 'yearly', name: 'Yearly', was: '$490', now: '$245' },
  ],
};

const planSession = (overrides: Record<string, unknown> = {}) => ({
  business_id: DEFAULT_BILLING_BUSINESS_ID,
  status: 'open',
  account_id: MERCHANT,
  metadata: { type: 'subscription_payment', plan_id: 'professional', billing_period: 'monthly', merchant_id: MERCHANT },
  ...overrides,
});

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  delete process.env.COINPAY_BILLING_BUSINESS_ID;
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
});

describe('the offer', () => {
  it('quotes both terms from the price table, regular and discounted', () => {
    expect(describeExitOffer()).toEqual(OFFER);
  });

  it('links to /upgrade with the code, on the term the merchant was looking at', () => {
    expect(exitOfferHref()).toBe('/upgrade?code=STAY50&source=exit-offer');
    expect(exitOfferHref('monthly')).toBe('/upgrade?option=monthly&code=STAY50&source=exit-offer');
    expect(describeExitOffer('yearly')?.href).toBe('/upgrade?option=yearly&code=STAY50&source=exit-offer');
  });
});

describe('exitOfferForMerchant', () => {
  it('offers it to a merchant who has not used the discount', async () => {
    const supabase = fakeSupabase();
    expect(await exitOfferForMerchant(supabase.client, MERCHANT)).toEqual(OFFER);
    // Both counts are for this merchant's checkouts on the billing business, by code.
    expect(supabase.queries).toHaveLength(2);
    for (const query of supabase.queries) {
      expect(query).toMatchObject({
        table: 'checkout_sessions',
        business_id: DEFAULT_BILLING_BUSINESS_ID,
        account_id: MERCHANT,
        'metadata->>discount_code': 'STAY50',
      });
    }
    expect(supabase.queries.map((q) => q.status).sort()).toEqual(['open', 'paid']);
  });

  it('does not offer it once a discounted checkout has been paid', async () => {
    expect(await exitOfferForMerchant(fakeSupabase({ paid: 1, open: 0 }).client, MERCHANT)).toBeNull();
  });

  it('does not offer it while the merchant holds as many discounted checkouts as allowed', async () => {
    expect(await exitOfferForMerchant(fakeSupabase({ paid: 0, open: 1 }).client, MERCHANT)).toEqual(OFFER);
    expect(await exitOfferForMerchant(fakeSupabase({ paid: 0, open: 2 }).client, MERCHANT)).toBeNull();
  });

  it('offers nothing, without throwing, when use of the discount cannot be read', async () => {
    expect(await exitOfferForMerchant(fakeSupabase('error').client, MERCHANT)).toBeNull();
    expect(await exitOfferForMerchant(fakeSupabase('throws').client, MERCHANT)).toBeNull();
  });

  it('offers nothing, without a query, for an id that is not a merchant id', async () => {
    const supabase = fakeSupabase();
    expect(await exitOfferForMerchant(supabase.client, '')).toBeNull();
    expect(await exitOfferForMerchant(supabase.client, 'guest@example.com')).toBeNull();
    expect(supabase.from).not.toHaveBeenCalled();
  });
});

describe('exitOfferForSession', () => {
  it('offers it on an open, full-price plan checkout, on that checkout term', async () => {
    const offer = await exitOfferForSession(fakeSupabase().client, planSession());
    expect(offer).toEqual({ ...OFFER, href: '/upgrade?option=monthly&code=STAY50&source=exit-offer' });
  });

  it.each([
    ['another business checkout', { business_id: '99999999-9999-4999-8999-999999999999' }],
    ['a paid checkout', { status: 'paid' }],
    ['an expired checkout', { status: 'expired' }],
    ['a checkout that is not a plan payment', { metadata: { type: 'donation' } }],
    ['a checkout with no metadata', { metadata: null }],
    ['another plan', { metadata: { type: 'subscription_payment', plan_id: 'enterprise', billing_period: 'monthly' } }],
    [
      'a checkout that is already discounted',
      { metadata: { type: 'subscription_payment', plan_id: 'professional', billing_period: 'monthly', discount_code: 'STAY50' } },
    ],
  ])('offers nothing, and reads nothing, on %s', async (_label, overrides) => {
    const supabase = fakeSupabase();
    expect(await exitOfferForSession(supabase.client, planSession(overrides))).toBeNull();
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('offers nothing when the buyer has used the discount', async () => {
    expect(await exitOfferForSession(fakeSupabase({ paid: 1, open: 0 }).client, planSession())).toBeNull();
  });

  it('follows COINPAY_BILLING_BUSINESS_ID', async () => {
    process.env.COINPAY_BILLING_BUSINESS_ID = '33333333-3333-4333-8333-333333333333';
    expect(await exitOfferForSession(fakeSupabase().client, planSession())).toBeNull();
    expect(
      await exitOfferForSession(fakeSupabase().client, planSession({ business_id: '33333333-3333-4333-8333-333333333333' }))
    ).not.toBeNull();
  });
});

describe('exitOfferForUpgradePage', () => {
  it('offers it on the term the link selected', async () => {
    vi.mocked(getSupabaseAdmin).mockReturnValue(fakeSupabase().client);
    expect(await exitOfferForUpgradePage(MERCHANT, {})).toEqual(OFFER);
    expect((await exitOfferForUpgradePage(MERCHANT, { plan: 'monthly', source: 'pricing' }))?.href).toBe(
      '/upgrade?option=monthly&code=STAY50&source=exit-offer'
    );
    expect((await exitOfferForUpgradePage(MERCHANT, { option: 'lifetime' }))?.href).toBe(
      '/upgrade?code=STAY50&source=exit-offer'
    );
  });

  it('offers nothing when the code is already applied on the page', async () => {
    const supabase = fakeSupabase();
    vi.mocked(getSupabaseAdmin).mockReturnValue(supabase.client);
    expect(await exitOfferForUpgradePage(MERCHANT, { code: 'STAY50' })).toBeNull();
    expect(await exitOfferForUpgradePage(MERCHANT, { code: ['stay50'] })).toBeNull();
    expect(supabase.from).not.toHaveBeenCalled();
    // A code that is not one still gets the offer.
    expect(await exitOfferForUpgradePage(MERCHANT, { code: 'HALF' })).toEqual(OFFER);
  });

  it('offers nothing, without throwing, when the database is not configured', async () => {
    vi.mocked(getSupabaseAdmin).mockImplementation(() => {
      throw new Error('Missing Supabase server environment variables');
    });
    expect(await exitOfferForUpgradePage(MERCHANT, {})).toBeNull();
  });
});
