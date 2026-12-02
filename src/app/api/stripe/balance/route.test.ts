import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockVerifyToken = vi.fn();
const mockFrom = vi.fn();
const mockBalanceRetrieve = vi.fn();
const mockResolveBusinessScope = vi.fn();

vi.mock('@/lib/auth/jwt', () => ({ verifyToken: (...args: unknown[]) => mockVerifyToken(...args) }));
vi.mock('@/lib/secrets', () => ({ getJwtSecret: () => 'secret' }));
vi.mock('@/lib/server/optional-deps', () => ({
  getStripe: async () => ({ balance: { retrieve: (...args: unknown[]) => mockBalanceRetrieve(...args) } }),
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: (table: string) => mockFrom(table) }),
}));
// Tenant scoping is the shared helper (src/lib/auth/tenant-scope.ts); stubbed so
// each test states whether the caller may read the business.
vi.mock('@/lib/auth/tenant-scope', () => ({
  resolveBusinessScope: (...args: unknown[]) => mockResolveBusinessScope(...args),
}));

import { GET } from './route';

function makeRequest(url: string) {
  return new NextRequest(new URL(url, 'http://localhost'), {
    headers: { authorization: 'Bearer test-token' },
  });
}

describe('GET /api/stripe/balance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role';
    mockVerifyToken.mockReturnValue({ userId: 'merchant-a' });
    mockFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          single: async () => ({
            data: { stripe_account_id: 'acct_victim', charges_enabled: true, payouts_enabled: true },
            error: null,
          }),
        }),
      }),
    }));
    mockBalanceRetrieve.mockResolvedValue({
      available: [{ amount: 12345, currency: 'usd' }],
      pending: [{ amount: 500, currency: 'usd' }],
    });
  });

  it("refuses another merchant's business and never reads its Stripe account", async () => {
    mockResolveBusinessScope.mockResolvedValue({ ok: false, error: 'Business not found', status: 404 });

    const res = await GET(makeRequest('http://localhost/api/stripe/balance?business_id=victim-biz'));
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.success).toBe(false);
    expect(mockResolveBusinessScope).toHaveBeenCalledWith(
      expect.anything(),
      'merchant-a',
      'victim-biz',
      'business.read'
    );
    expect(mockFrom).not.toHaveBeenCalledWith('stripe_accounts');
    expect(mockBalanceRetrieve).not.toHaveBeenCalled();
  });

  it('passes through a 403 from the scope check (team member without access)', async () => {
    mockResolveBusinessScope.mockResolvedValue({ ok: false, error: 'Insufficient permissions', status: 403 });

    const res = await GET(makeRequest('http://localhost/api/stripe/balance?business_id=biz-1'));

    expect(res.status).toBe(403);
    expect(mockBalanceRetrieve).not.toHaveBeenCalled();
  });

  it("returns the balance for the caller's own business", async () => {
    mockResolveBusinessScope.mockResolvedValue({ ok: true, businessId: 'biz-1' });

    const res = await GET(makeRequest('http://localhost/api/stripe/balance?business_id=biz-1'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.balance.available.total_usd).toBe('123.45');
    expect(mockBalanceRetrieve).toHaveBeenCalledWith({ stripeAccount: 'acct_victim' });
  });

  it('still requires business_id', async () => {
    const res = await GET(makeRequest('http://localhost/api/stripe/balance'));
    expect(res.status).toBe(400);
    expect(mockResolveBusinessScope).not.toHaveBeenCalled();
  });
});
