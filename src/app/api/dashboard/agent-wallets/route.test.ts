/**
 * /api/dashboard/agent-wallets (security disclosure 2026-12-02, findings 3, 4).
 *
 * GET read whichever business_id the query named with the service role, so any
 * signed-in merchant could read another tenant's agent wallets. POST let any
 * merchant register any payer address without proving control of it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ethers } from 'ethers';

const queries = vi.hoisted(() => ({ from: [] as string[], eqs: [] as [string, unknown][], inserts: [] as Record<string, unknown>[] }));
const mockRequireOwnershipProof = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/service-client', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      queries.from.push(table);
      const chain: any = {};
      for (const m of ['select', 'order']) chain[m] = () => chain;
      chain.eq = (c: string, v: unknown) => (queries.eqs.push([c, v]), chain);
      chain.insert = (row: Record<string, unknown>) => (queries.inserts.push(row), chain);
      chain.single = async () => ({ data: { id: 'a1', business_id: 'biz-mine', name: 'bot', address: '0xabc', status: 'active', created_at: '', updated_at: '' }, error: null });
      chain.then = (resolve: any) => Promise.resolve({ data: [], error: null }).then(resolve);
      return chain;
    },
  }),
}));
vi.mock('@/lib/auth/middleware', () => ({
  authenticateRequest: vi.fn(async () => ({ success: true, context: { type: 'merchant', merchantId: 'm1' } })),
  isMerchantAuth: () => true,
}));
vi.mock('@/lib/business/service', () => ({
  listBusinesses: vi.fn(async () => ({ success: true, businesses: [{ id: 'biz-mine', name: 'Mine' }] })),
}));
vi.mock('@/lib/agents/ownership', () => ({ requireOwnershipProof: mockRequireOwnershipProof }));

import { GET, POST } from './route';

const get = (qs: string) => new NextRequest(`http://localhost/api/dashboard/agent-wallets${qs}`, { headers: { authorization: 'Bearer t' } });
const post = (body: unknown) =>
  new NextRequest('http://localhost/api/dashboard/agent-wallets', {
    method: 'POST',
    headers: { authorization: 'Bearer t', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  queries.from.length = 0;
  queries.eqs.length = 0;
  queries.inserts.length = 0;
  mockRequireOwnershipProof.mockReset();
});

describe('GET', () => {
  it("returns 403 for another tenant's business and reads nothing", async () => {
    const res = await GET(get('?business_id=biz-someone-else'));
    expect(res.status).toBe(403);
    expect(queries.from).not.toContain('agent_wallets');
  });

  it('reads the caller’s own business', async () => {
    const res = await GET(get('?business_id=biz-mine'));
    expect(res.status).toBe(200);
    expect(queries.eqs).toContainEqual(['business_id', 'biz-mine']);
  });

  it('defaults to the caller’s first business', async () => {
    const res = await GET(get(''));
    expect(res.status).toBe(200);
    expect(queries.eqs).toContainEqual(['business_id', 'biz-mine']);
  });
});

describe('POST', () => {
  const address = ethers.Wallet.createRandom().address;

  it('refuses an EVM address without a valid ownership proof, inserting nothing', async () => {
    mockRequireOwnershipProof.mockResolvedValue({ ok: false, status: 400, error: 'ownershipProof {nonce, signature} is required' });
    const res = await POST(post({ businessId: 'biz-mine', name: 'bot', address, network: 'base' }));
    expect(res.status).toBe(400);
    expect(queries.inserts).toHaveLength(0);
    expect(mockRequireOwnershipProof).toHaveBeenCalledWith(expect.anything(), 'biz-mine', address.toLowerCase(), undefined);
  });

  it('inserts with ownership_verified_at once the proof checks out', async () => {
    mockRequireOwnershipProof.mockResolvedValue({ ok: true, verified: true });
    const proof = { nonce: '0x01', signature: '0x02' };
    const res = await POST(post({ businessId: 'biz-mine', name: 'bot', address, network: 'base', ownershipProof: proof }));
    expect(res.status).toBe(201);
    expect(mockRequireOwnershipProof).toHaveBeenCalledWith(expect.anything(), 'biz-mine', address.toLowerCase(), proof);
    expect(queries.inserts[0]).toMatchObject({ business_id: 'biz-mine', ownership_verified_at: expect.any(String) });
  });

  it("refuses another tenant's business before checking anything else", async () => {
    const res = await POST(post({ businessId: 'biz-someone-else', name: 'bot', address }));
    expect(res.status).toBe(400);
    expect(mockRequireOwnershipProof).not.toHaveBeenCalled();
    expect(queries.inserts).toHaveLength(0);
  });
});
