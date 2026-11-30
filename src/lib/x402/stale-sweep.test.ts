import { describe, expect, it, vi } from 'vitest';
import { staleReason, sweepStaleX402Payments, type StaleRow } from './stale-sweep';

const NOW = new Date('2026-11-30T12:00:00Z');
const nowSec = Math.floor(NOW.getTime() / 1000);

function proof(validBefore?: number) {
  return JSON.stringify({
    x402Version: 2,
    payload: {
      signature: 'sha256:x',
      ...(validBefore === undefined
        ? {}
        : { authorization: { from: '0x6dcC4b552c2f2f65a470dE105a9D64724C612446', nonce: '0x01', validBefore: String(validBefore) } }),
    },
  });
}

function row(over: Partial<StaleRow>): StaleRow {
  return {
    id: 'r1',
    status: 'verified',
    network: 'eip155:8453',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    raw_proof: proof(nowSec - 3600),
    created_at: '2026-11-30T10:00:00Z',
    updated_at: '2026-11-30T10:00:00Z',
    ...over,
  };
}

describe('staleReason', () => {
  it('closes a verified EIP-3009 proof whose validBefore has passed', () => {
    expect(staleReason(row({}), NOW)).toMatch(/expired before settlement/);
  });
  it('keeps a verified proof that can still settle, including the grace window', () => {
    expect(staleReason(row({ raw_proof: proof(nowSec + 300) }), NOW)).toBeNull();
    expect(staleReason(row({ raw_proof: proof(nowSec - 60) }), NOW)).toBeNull();
  });
  it('closes an untimed (tx-hash) proof only after a day', () => {
    expect(staleReason(row({ raw_proof: proof(), created_at: '2026-11-30T00:00:00Z' }), NOW)).toBeNull();
    expect(staleReason(row({ raw_proof: proof(), created_at: '2026-11-28T00:00:00Z' }), NOW)).toMatch(/24h/);
  });
  it('leaves a recent or unexpired settling claim alone', () => {
    expect(staleReason(row({ status: 'settling', updated_at: '2026-11-30T11:30:00Z' }), NOW)).toBeNull();
    expect(staleReason(row({ status: 'settling', raw_proof: proof(nowSec + 600), updated_at: '2026-11-30T09:00:00Z' }), NOW)).toBeNull();
    expect(staleReason(row({ status: 'settling', raw_proof: proof(), updated_at: '2026-11-01T00:00:00Z' }), NOW)).toBeNull();
  });
  it('closes a stranded, expired settling claim', () => {
    expect(staleReason(row({ status: 'settling', updated_at: '2026-11-30T09:00:00Z' }), NOW)).toMatch(/stranded/);
  });
  it('ignores an unreadable proof', () => {
    expect(staleReason(row({ raw_proof: 'not json', created_at: '2026-11-30T11:00:00Z' }), NOW)).toBeNull();
  });
});

function fakeSupabase(rows: StaleRow[]) {
  const updates: Array<{ id: string; status: string; patch: Record<string, unknown> }> = [];
  const select = {
    in: () => select,
    lt: () => select,
    order: () => select,
    limit: async () => ({ data: rows, error: null }),
  };
  const client = {
    from: () => ({
      select: () => select,
      update: (patch: Record<string, unknown>) => {
        const f: { id?: string; status?: string } = {};
        const chain = {
          eq: (col: string, v: string) => {
            (f as Record<string, string>)[col] = v;
            return chain;
          },
          select: async () => {
            const r = rows.find((x) => x.id === f.id && x.status === f.status);
            if (!r) return { data: [], error: null };
            updates.push({ id: r.id, status: r.status, patch });
            r.status = String(patch.status);
            return { data: [{ id: r.id }], error: null };
          },
        };
        return chain;
      },
    }),
  };
  return { client: client as never, updates };
}

describe('sweepStaleX402Payments', () => {
  it('closes expired rows as settlement_failed, conditioned on their status', async () => {
    const rows = [row({ id: 'a' }), row({ id: 'b', raw_proof: proof(nowSec + 600) })];
    const { client, updates } = fakeSupabase(rows);
    const stats = await sweepStaleX402Payments(client, NOW, vi.fn());
    expect(stats).toEqual({ checked: 2, closed: 1, leftForHuman: 0 });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ id: 'a', status: 'verified', patch: { status: 'settlement_failed' } });
    expect(String(updates[0].patch.error)).toMatch(/swept 2026-11-30$/);
  });

  it('never fails a settling row whose nonce was used on-chain', async () => {
    const rows = [row({ id: 's', status: 'settling', updated_at: '2026-11-30T09:00:00Z' })];
    const { client, updates } = fakeSupabase(rows);
    const stats = await sweepStaleX402Payments(client, NOW, async () => true);
    expect(stats.leftForHuman).toBe(1);
    expect(updates).toHaveLength(0);
  });

  it('leaves a settling row when the chain cannot be asked', async () => {
    const rows = [row({ id: 's', status: 'settling', updated_at: '2026-11-30T09:00:00Z' })];
    const { client, updates } = fakeSupabase(rows);
    const stats = await sweepStaleX402Payments(client, NOW, async () => {
      throw new Error('rpc down');
    });
    expect(stats.leftForHuman).toBe(1);
    expect(updates).toHaveLength(0);
  });

  it('closes a stranded settling row whose nonce is unused', async () => {
    const rows = [row({ id: 's', status: 'settling', updated_at: '2026-11-30T09:00:00Z' })];
    const { client, updates } = fakeSupabase(rows);
    const stats = await sweepStaleX402Payments(client, NOW, async () => false);
    expect(stats.closed).toBe(1);
    expect(updates[0].patch.status).toBe('settlement_failed');
  });
});
