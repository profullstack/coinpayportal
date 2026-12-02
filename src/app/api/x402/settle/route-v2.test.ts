/**
 * POST /api/x402/settle with a v2 (EIP-3009) proof.
 *
 * A v2 proof names its chain as CAIP-2 (`eip155:8453`), which the v1 network
 * table does not list, and the v1 scheme check ran on every proof — so every
 * v2 proof was refused at the door with "Unsupported network: eip155:8453"
 * after verify had already accepted and recorded it. Measured live on
 * 2026-09-05 by paying rssamplifier.com's gateway from a Node client: the
 * buyer's authorization was verified, nothing settled, and the gateway
 * answered 402. These tests hold the door open for v2 and closed for the
 * shapes it should still refuse.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ethers } from 'ethers';
import { POST } from './route';
import { NextRequest } from 'next/server';
import { v2AuthorizationDigest, TRANSFER_WITH_AUTHORIZATION_TYPES } from '@/lib/x402/v2';

const mockSingle = vi.fn();
const mockEq = vi.fn();
const mockUpdate = vi.fn();

function makeQueryChain() {
  const chain: any = {};
  let isWrite = false;
  for (const method of ['select', 'in', 'order', 'limit', 'not', 'neq']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.eq = vi.fn((...args: unknown[]) => {
    mockEq(...args);
    return chain;
  });
  chain.single = mockSingle;
  chain.maybeSingle = mockSingle;
  chain.update = vi.fn((values: unknown) => {
    mockUpdate(values);
    isWrite = true;
    return chain;
  });
  // The settle claim is a conditional update that must return the claimed row.
  chain.then = (resolve: any) =>
    Promise.resolve(isWrite ? { data: [{ id: 'p1' }], error: null } : { data: null, error: null }).then(resolve);
  return chain;
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: vi.fn(() => makeQueryChain()) }),
}));

const mockResolveScopedKey = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/scoped-keys', () => ({
  resolveScopedKey: mockResolveScopedKey,
  scopesSatisfy: (granted: string[], required: string) => granted.includes('*') || granted.includes(required),
}));

vi.mock('@/lib/entitlements/service', () => ({
  isBusinessPaidTier: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/payments/fees', () => ({
  splitTieredPayment: vi.fn((amount: number) => ({
    merchantAmount: amount * 0.995,
    platformFee: amount * 0.005,
    total: amount,
    feePercentage: 0.005,
  })),
}));

// The v2 settler broadcasts through the gas relayer, which a unit test must
// not reach. The route imports it lazily; vi.mock covers dynamic imports too.
const mockSettleExactEvmV2 = vi.hoisted(() => vi.fn());
vi.mock('@/lib/x402/settle-v2', () => ({ settleExactEvmV2: mockSettleExactEvmV2 }));

// Agent limits: the route's contract with them is what these tests pin down.
const mockAuthorise = vi.hoisted(() => vi.fn());
const mockConfirm = vi.hoisted(() => vi.fn());
const mockRelease = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agents/authorise', () => ({
  authoriseAgentSpend: mockAuthorise,
  confirmAgentSpend: mockConfirm,
  releaseAgentSpend: mockRelease,
}));

const mockRateLimit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/web-wallet/rate-limit', () => ({ checkRateLimitAsync: mockRateLimit }));

const payerWallet = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

function makeRequest(body: unknown) {
  return new NextRequest('http://localhost/api/x402/settle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'test-api-key' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/x402/settle — v2 (EIP-3009) proofs name their chain as CAIP-2', () => {
  const NONCE = '0x' + '22'.repeat(32);
  const PAYER = payerWallet.address;
  const PAYEE = '0xCC3b072391AE7A8d10cF00DdC5F61DB2cA5541E5';
  const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

  const VALID_BEFORE = String(Math.floor(Date.now() / 1000) + 600);
  const DOMAIN = { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC_BASE };
  const AUTH = { from: PAYER, to: PAYEE, value: '1000000', validAfter: '0', validBefore: VALID_BEFORE, nonce: NONCE };
  let SIGNATURE = '';
  let DIGEST = '';

  function v2Payment(overrides: Record<string, unknown> = {}, auth: Record<string, string> = AUTH, signature = SIGNATURE) {
    return {
      x402Version: 2,
      scheme: 'exact',
      network: 'eip155:8453',
      payload: { signature, authorization: { ...auth } },
      ...overrides,
    };
  }

  function verifiedRow(extra: Record<string, unknown> = {}) {
    return {
      id: 'p1',
      status: 'verified',
      amount: '1000000',
      network: 'eip155:8453',
      from_address: PAYER,
      to_address: PAYEE,
      asset: USDC_BASE,
      unique_key: NONCE,
      authorization_digest: DIGEST,
      ...extra,
    };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockSingle.mockReset();
    SIGNATURE = await payerWallet.signTypedData(DOMAIN, TRANSFER_WITH_AUTHORIZATION_TYPES, AUTH);
    DIGEST = v2AuthorizationDigest({ chainId: 8453, asset: USDC_BASE, authorization: AUTH, signature: SIGNATURE })!;
    mockRateLimit.mockResolvedValue({ allowed: true, limit: 60, remaining: 59, resetAt: 0 });
    mockAuthorise.mockResolvedValue({ allowed: true, agentId: null, reservationId: null });
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
    mockResolveScopedKey.mockResolvedValue({
      keyId: 'key1',
      business: { id: 'biz1', merchant_id: 'm1', name: 'Biz', active: true },
      scopes: ['payments:create'],
    });
    mockSingle.mockResolvedValue({ data: verifiedRow(), error: null });
    mockSettleExactEvmV2.mockResolvedValue({ txHash: '0xabc' });
  });

  it('settles a v2 proof on eip155:8453 instead of refusing the network', async () => {
    const res = await POST(makeRequest({ payment: v2Payment() }));
    const data = await res.json();

    expect(data.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(mockSettleExactEvmV2).toHaveBeenCalledWith(
      expect.objectContaining({ network: 'eip155:8453', asset: USDC_BASE, signature: SIGNATURE }),
    );
    // The ledger row is looked up under the CAIP-2 name verify stored it as,
    // keyed by the EIP-3009 nonce.
    expect(mockEq).toHaveBeenCalledWith('network', 'eip155:8453');
    expect(mockEq).toHaveBeenCalledWith('unique_key', NONCE);
  });

  it('records the seller metadata (sanitized) in its own write', async () => {
    const res = await POST(
      makeRequest({
        payment: v2Payment(),
        metadata: { property: 'example.com', resource_path: '/a/b', ip: '1.2.3.4', ip_hash: 'h1' },
      }),
    );
    expect(res.status).toBe(200);
    expect(mockUpdate).toHaveBeenCalledWith({
      metadata: { property: 'example.com', resource_path: '/a/b', ip_hash: 'h1' },
    });
  });

  it('writes no metadata when none is sent', async () => {
    await POST(makeRequest({ payment: v2Payment() }));
    expect(mockUpdate.mock.calls.some(([v]) => v && typeof v === 'object' && 'metadata' in v)).toBe(false);
  });

  it('still refuses a v2 proof whose scheme is not exact', async () => {
    const res = await POST(makeRequest({ payment: v2Payment({ scheme: 'upto' }) }));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain('not valid for an x402 v2 proof');
    expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
  });

  it('still refuses a v2 proof on a chain settlement cannot reach', async () => {
    const res = await POST(
      makeRequest({ payment: v2Payment({ network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }) }),
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain('Unsupported network');
    expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
  });

  it('a v1 proof still goes through the v1 network table', async () => {
    mockSingle.mockResolvedValue({
      data: { id: 'p1', status: 'verified', amount: '10', network: 'dogecoin', to_address: 'D-house', asset: null },
      error: null,
    });
    const res = await POST(makeRequest({ payment: { payload: { network: 'dogecoin', scheme: 'exact' } } }));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain('Unsupported network');
  });

  describe('settlement is bound to the verified authorization (disclosure 2026-12-02, finding 1)', () => {
    async function substituted(fields: Record<string, string>) {
      const auth = { ...AUTH, ...fields };
      const sig = await payerWallet.signTypedData(DOMAIN, TRANSFER_WITH_AUTHORIZATION_TYPES, auth);
      return v2Payment({}, auth, sig);
    }

    for (const [label, fields] of [
      ['a larger value', { value: '50000000000' }],
      ['a different payee', { to: '0x' + '44'.repeat(20) }],
      ['a different validity window', { validBefore: String(Number(VALID_BEFORE) + 1) }],
    ] as const) {
      it(`refuses an authorization sharing only the nonce, with ${label}`, async () => {
        const res = await POST(makeRequest({ payment: await substituted(fields) }));
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/does not match the verified payment/i);
        expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
        expect(mockAuthorise).not.toHaveBeenCalled();
        // Refused before the claim: the row was never moved to settling.
        expect(mockUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'settling' }));
      });
    }

    it('refuses a substituted payer (another key signing the same nonce)', async () => {
      const other = ethers.Wallet.createRandom();
      const auth = { ...AUTH, from: other.address };
      const sig = await other.signTypedData(DOMAIN, TRANSFER_WITH_AUTHORIZATION_TYPES, auth);
      const res = await POST(makeRequest({ payment: v2Payment({}, auth, sig) }));
      expect(res.status).toBe(400);
      expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
    });

    it('refuses the verified fields with a different signature', async () => {
      const res = await POST(makeRequest({ payment: v2Payment({}, AUTH, '0x' + '11'.repeat(64) + '1b') }));
      expect(res.status).toBe(400);
      expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
    });

    it('refuses a row verified without a digest rather than trusting the request', async () => {
      mockSingle.mockResolvedValue({ data: verifiedRow({ authorization_digest: null }), error: null });
      const res = await POST(makeRequest({ payment: v2Payment() }));
      expect(res.status).toBe(409);
      expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
    });

    it('refuses a ledger row whose asset is not canonical USDC (finding 2)', async () => {
      const attacker = '0x' + 'ab'.repeat(20);
      mockSingle.mockResolvedValue({ data: verifiedRow({ asset: attacker }), error: null });
      const res = await POST(makeRequest({ payment: v2Payment() }));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/not a supported x402 v2 settlement asset/i);
      expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
    });

    it('enforces the per-business gas relay quota (finding 2)', async () => {
      mockRateLimit.mockImplementation(async (_key: string, category: string) =>
        category === 'x402_v2_relay' ? { allowed: false, limit: 1, remaining: 0, resetAt: 0 } : { allowed: true, limit: 60, remaining: 59, resetAt: 0 },
      );
      const res = await POST(makeRequest({ payment: v2Payment() }));
      expect(res.status).toBe(429);
      expect(mockRateLimit).toHaveBeenCalledWith('biz1', 'x402_v2_relay');
      expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
    });

    it('checks agent limits for the settling business with the verified value', async () => {
      await POST(makeRequest({ payment: v2Payment() }));
      expect(mockAuthorise).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ businessId: 'biz1', payer: PAYER, amountUnits: 1000000n, nonce: NONCE }),
      );
    });

    it('confirms the agent reservation once the transfer is mined', async () => {
      mockAuthorise.mockResolvedValue({ allowed: true, agentId: 'a1', reservationId: 's1' });
      const res = await POST(makeRequest({ payment: v2Payment() }));
      expect(res.status).toBe(200);
      expect(mockConfirm).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reservationId: 's1' }), '0xabc');
      expect(mockRelease).not.toHaveBeenCalled();
    });

    it('releases the reservation when nothing was broadcast', async () => {
      mockAuthorise.mockResolvedValue({ allowed: true, agentId: 'a1', reservationId: 's1' });
      mockSettleExactEvmV2.mockRejectedValue(Object.assign(new Error('would revert'), { broadcast: false }));
      const res = await POST(makeRequest({ payment: v2Payment() }));
      expect(res.status).toBe(500);
      expect(mockRelease).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reservationId: 's1' }));
    });

    it('keeps the reservation when the broadcast outcome is unknown', async () => {
      mockAuthorise.mockResolvedValue({ allowed: true, agentId: 'a1', reservationId: 's1' });
      mockSettleExactEvmV2.mockRejectedValue(Object.assign(new Error('timeout'), { broadcast: true }));
      const res = await POST(makeRequest({ payment: v2Payment() }));
      expect(res.status).toBe(500);
      expect(mockRelease).not.toHaveBeenCalled();
    });

    it('does not broadcast when the agent is refused', async () => {
      mockAuthorise.mockResolvedValue({ allowed: false, agentId: 'a1', reason: 'daily_limit', message: 'over' });
      const res = await POST(makeRequest({ payment: v2Payment() }));
      expect(res.status).toBe(403);
      expect(mockSettleExactEvmV2).not.toHaveBeenCalled();
    });
  });
});
