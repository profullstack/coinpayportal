import { beforeEach, describe, expect, it, vi } from 'vitest';

/** One feed failing must not hide the others, and a switched-off provider is never called. */
vi.mock('server-only', () => ({}));
const db = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock('../supabase/server', () => ({
  getSupabaseAdmin: () => ({
    from: () => {
      const filters: Array<(r: any) => boolean> = [];
      let patch: any = null;
      const run = () => {
        const hit = db.rows.filter((r) => filters.every((f) => f(r)));
        if (patch) hit.forEach((r) => Object.assign(r, patch));
        return hit;
      };
      const q: any = {
        select: () => q,
        order: () => q,
        update: (p: any) => ((patch = p), q),
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
        maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
        single: async () => ({ data: run()[0] ?? null, error: null }),
        then: (res: any, rej: any) => Promise.resolve({ data: run(), error: null }).then(res, rej),
      };
      return q;
    },
  }),
}));
vi.mock('./budget', async (orig) => ({
  ...(await orig<typeof import('./budget')>()),
  checkRequestBudget: async () => ({ allowed: true }),
  recordRequestUsage: async () => undefined,
}));
const { VaultLockedError } = await import('../vault/vault-service');
const open = vi.hoisted(() => vi.fn());
vi.mock('../vault/merchant-secret', () => ({ openMerchantSecret: open, sealForMerchant: vi.fn() }));

const { syncAllConnections, syncConnection } = await import('./sync');
const row = (id: string, provider: string) => ({
  id, provider, label: null, merchant_id: 'm1', is_active: true, lifecycle_state: 'active',
  access_url_encrypted: 'x', last_synced_at: '2026-01-01T00:00:00Z', last_sync_status: 'ok', last_sync_error: null,
});

beforeEach(() => {
  vi.unstubAllEnvs();
  open.mockReset().mockRejectedValue(new Error('boom'));
});

describe('syncAllConnections', () => {
  it('does not touch Plaid when it is switched off, even with credentials present', async () => {
    vi.stubEnv('FINANCES_PLAID_ENABLED', 'false');
    vi.stubEnv('PLAID_CLIENT_ID', 'id');
    vi.stubEnv('PLAID_SECRET', 'secret');
    db.rows = [row('p', 'plaid')];
    expect(await syncAllConnections('m1')).toEqual({ results: [], failures: [] });
    await expect(syncConnection('p', 'm1')).rejects.toMatchObject({ code: 'provider_disabled' });
    expect(open).not.toHaveBeenCalled();
    expect(db.rows[0].last_sync_status).toBe('ok');
  });

  it('tries every feed after one fails, and throws only when none worked', async () => {
    db.rows = [row('a', 'simplefin'), row('b', 'simplefin')];
    await expect(syncAllConnections('m1')).rejects.toThrow(/boom/);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good sync time on failure, and calls a locked vault locked', async () => {
    db.rows = [row('a', 'simplefin')];
    open.mockRejectedValue(new VaultLockedError('merchant'));
    await expect(syncAllConnections('m1')).rejects.toMatchObject({ code: 'vault_locked' });
    expect(db.rows[0]).toMatchObject({ last_sync_status: 'locked', last_synced_at: '2026-01-01T00:00:00Z' });
  });
});
