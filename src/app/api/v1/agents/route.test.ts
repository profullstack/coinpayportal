/**
 * POST /api/v1/agents requires proof of control of the address
 * (security disclosure 2026-12-02, finding 3).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const inserts = vi.hoisted(() => [] as Record<string, unknown>[]);
const mockRequireOwnershipProof = vi.hoisted(() => vi.fn());

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => {
      const chain: any = {};
      for (const m of ['select', 'eq', 'order']) chain[m] = () => chain;
      chain.insert = (row: Record<string, unknown>) => (inserts.push(row), chain);
      chain.single = async () => ({ data: { id: 'a1', business_id: 'biz1', name: 'bot', address: '0xabc', status: 'active', created_at: '', updated_at: '' }, error: null });
      return chain;
    },
  }),
}));
vi.mock('@/lib/auth/scoped-keys', () => ({
  resolveScopedKey: vi.fn(async () => ({ keyId: 'k', business: { id: 'biz1' }, scopes: ['payouts:create'] })),
  scopesSatisfy: (granted: string[], required: string) => granted.includes(required),
}));
vi.mock('@/lib/web-wallet/rate-limit', () => ({ checkRateLimitAsync: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/agents/ownership', () => ({ requireOwnershipProof: mockRequireOwnershipProof }));

import { POST } from './route';

const ADDRESS = '0x46e9322933cc873b40535f9574357a97adee6c79';
const post = (body: unknown) =>
  new NextRequest('http://localhost/api/v1/agents', {
    method: 'POST',
    headers: { 'x-api-key': 'cp_test', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  inserts.length = 0;
  mockRequireOwnershipProof.mockReset();
});

describe('POST /api/v1/agents', () => {
  it('refuses to register an address the caller has not proven control of', async () => {
    mockRequireOwnershipProof.mockResolvedValue({ ok: false, status: 400, error: 'Ownership proof is invalid' });
    const res = await POST(post({ name: 'squat', address: ADDRESS, status: 'revoked' }));
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(0);
    expect(mockRequireOwnershipProof).toHaveBeenCalledWith(expect.anything(), 'biz1', ADDRESS, undefined);
  });

  it('registers with a valid proof, for the key’s own business', async () => {
    mockRequireOwnershipProof.mockResolvedValue({ ok: true, verified: true });
    const proof = { nonce: '0x01', signature: '0x02' };
    const res = await POST(post({ name: 'bot', address: ADDRESS, ownershipProof: proof }));
    expect(res.status).toBe(201);
    expect(mockRequireOwnershipProof).toHaveBeenCalledWith(expect.anything(), 'biz1', ADDRESS, proof);
    expect(inserts[0]).toMatchObject({ business_id: 'biz1', ownership_verified_at: expect.any(String) });
  });
});
