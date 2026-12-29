import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/checkout/sessions/:id, the public view: the Back-button offer is
 * in it for CoinPay's own open, full-price plan checkout and for nothing else.
 */

const db = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  use: { paid: 0, open: 0 },
  counted: 0,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const chain: any = {
        select: () => chain,
        eq: (column: string, value: unknown) => ((filters[column] = value), chain),
        gt: () => chain,
        maybeSingle: async () => ({ data: table === 'businesses' ? { name: 'CoinPay' } : null }),
        then: (resolve: (value: unknown) => void) => {
          db.counted += 1;
          return resolve({ count: filters.status === 'paid' ? db.use.paid : db.use.open, error: null });
        },
      };
      return chain;
    },
  })),
}));

vi.mock('@/lib/checkout/sessions', () => ({
  PAYPAL_METHOD: 'PAYPAL',
  loadSession: vi.fn(async () => db.session),
  refreshSessionStatus: vi.fn(async (_supabase: unknown, session: unknown) => session),
  eligibleMethods: vi.fn(async () => [{ code: 'USDC_POL' }]),
  generateSessionId: vi.fn(() => 'cs_abcdefghijklmnopqrstuvwx'),
  resolvedSuccessUrl: vi.fn(() => 'https://coinpayportal.com/pricing?upgraded=1'),
  sessionReturnUrl: vi.fn((url: string | null) => url),
}));

vi.mock('@/lib/auth/middleware', () => ({
  authenticateRequest: vi.fn(),
  isBusinessAuth: vi.fn(),
  isMerchantAuth: vi.fn(),
}));

vi.mock('@/lib/wallets/supported-coins', () => ({ verifyBusinessAccess: vi.fn() }));

vi.mock('@/lib/supabase/server', () => ({ getSupabaseAdmin: vi.fn() }));

import { GET } from './route';
import { DEFAULT_BILLING_BUSINESS_ID } from '@/lib/subscriptions/plans';

const ID = 'cs_abcdefghijklmnopqrstuvwx';
const MERCHANT = '11111111-1111-4111-8111-111111111111';

const planSession = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  business_id: DEFAULT_BILLING_BUSINESS_ID,
  merchant_id: '22222222-2222-4222-8222-222222222222',
  amount: 49,
  currency: 'USD',
  description: 'Professional Plan - Monthly Subscription',
  customer_email: 'buyer@example.com',
  account_id: MERCHANT,
  property: 'coinpayportal.com',
  metadata: { type: 'subscription_payment', plan_id: 'professional', billing_period: 'monthly', merchant_id: MERCHANT },
  success_url: 'https://coinpayportal.com/pricing?upgraded=1&session={CHECKOUT_SESSION_ID}',
  cancel_url: 'https://coinpayportal.com/pricing',
  status: 'open',
  selected_method: null,
  payment_id: null,
  expires_at: '2026-06-06T13:00:00.000Z',
  paid_at: null,
  paid_method: null,
  ...overrides,
});

async function view() {
  const res = await GET(new NextRequest(`https://coinpayportal.com/api/checkout/sessions/${ID}`), {
    params: Promise.resolve({ id: ID }),
  });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  delete process.env.COINPAY_BILLING_BUSINESS_ID;
  db.session = planSession();
  db.use = { paid: 0, open: 0 };
  db.counted = 0;
});

describe('GET /api/checkout/sessions/:id', () => {
  it('carries the offer on an open, full-price plan checkout', async () => {
    const { status, body } = await view();
    expect(status).toBe(200);
    expect(body.session.offer).toEqual({
      code: 'STAY50',
      percent: 50,
      href: '/upgrade?option=monthly&code=STAY50&source=exit-offer',
      terms: [
        { period: 'monthly', name: 'Monthly', was: '$49', now: '$24.50' },
        { period: 'yearly', name: 'Yearly', was: '$490', now: '$245' },
      ],
    });
    // The rest of the public view is as it was, and still hides the buyer.
    expect(body.session).toMatchObject({ id: ID, status: 'open', amount: 49, merchant_name: 'CoinPay' });
    expect(body.session).not.toHaveProperty('account_id');
    expect(body.session).not.toHaveProperty('customer_email');
    expect(body.session).not.toHaveProperty('metadata');
  });

  it('carries no offer once the buyer has used the discount', async () => {
    db.use = { paid: 1, open: 0 };
    expect((await view()).body.session).not.toHaveProperty('offer');
  });

  it.each([
    ['another merchant checkout', { business_id: '99999999-9999-4999-8999-999999999999', metadata: {} }],
    ['a paid plan checkout', { status: 'paid' }],
    ['an expired plan checkout', { status: 'expired' }],
    [
      'a plan checkout that is already discounted',
      {
        amount: 24.5,
        metadata: { type: 'subscription_payment', plan_id: 'professional', billing_period: 'monthly', discount_code: 'STAY50' },
      },
    ],
  ])('carries no offer, and counts nothing, on %s', async (_label, overrides) => {
    db.session = planSession(overrides);
    const { status, body } = await view();
    expect(status).toBe(200);
    expect(body.session).not.toHaveProperty('offer');
    expect(db.counted).toBe(0);
  });

  it('404s for a session that does not exist', async () => {
    db.session = null;
    expect((await view()).status).toBe(404);
  });
});
