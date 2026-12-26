import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const authenticate = vi.hoisted(() => vi.fn());
const limiter = vi.hoisted(() => vi.fn());

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: { merchant_id: 'merch_1' }, error: null }),
    }),
  }),
}));
vi.mock('@/lib/auth/middleware', () => ({
  authenticateRequest: authenticate,
  isMerchantAuth: (c: any) => c?.type === 'merchant',
  hasScope: () => true,
}));
vi.mock('@/lib/auth/authz', () => ({
  getAccessibleBusinessRoles: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock('@/lib/web-wallet/rate-limit', () => ({ checkRateLimitAsync: limiter }));
vi.mock('@/lib/entitlements/service', () => ({ isBusinessPaidTier: vi.fn().mockResolvedValue(false) }));
vi.mock('@/lib/multisig/engine', () => ({ isMultisigEnabled: () => false, isMultisigDefault: () => false }));
vi.mock('@/lib/escrow', () => ({
  createEscrow: vi.fn().mockResolvedValue({ success: true, escrow: { id: 'esc_1' } }),
  listEscrows: vi.fn(),
}));
vi.mock('@/lib/payments/payee', () => ({ resolvePayee: vi.fn() }));

import { POST } from './route';

const post = () =>
  POST(
    new NextRequest('http://localhost/api/escrow', {
      method: 'POST',
      headers: { 'x-api-key': 'k', 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/json' },
      body: JSON.stringify({ chain: 'SOL', amount: 1, depositor_address: 'D', beneficiary_address: 'B' }),
    })
  );

describe('POST /api/escrow rate limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
    limiter.mockResolvedValue({ allowed: true });
  });

  it('counts a business key against the business, not its server IP', async () => {
    authenticate.mockResolvedValue({ success: true, context: { type: 'business', businessId: 'biz_1' } });
    expect((await post()).status).toBe(201);
    expect(limiter.mock.calls).toEqual([['biz_1', 'escrow_creation_business']]);
  });

  it('still stops a business that is over its own limit', async () => {
    authenticate.mockResolvedValue({ success: true, context: { type: 'business', businessId: 'biz_1' } });
    limiter.mockResolvedValue({ allowed: false });
    expect((await post()).status).toBe(429);
  });

  it('keeps the IP limit for merchant sessions and failed logins', async () => {
    authenticate.mockResolvedValue({ success: true, context: { type: 'merchant', merchantId: 'm' } });
    await post();
    authenticate.mockResolvedValue({ success: false });
    expect((await post()).status).toBe(401);
    expect(limiter.mock.calls).toEqual([
      ['203.0.113.9', 'escrow_creation'],
      ['203.0.113.9', 'escrow_creation'],
    ]);
  });
});
