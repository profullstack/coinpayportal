import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Deploy handoff: export gives the current unlock (key + original expiry),
 * import unlocks with the time that is LEFT, never more, and a nearly expired
 * or missing unlock is refused.
 */
const keys = vi.hoisted(() => ({
  current: null as { dataKey: string; expiresAt: string } | null,
  unlockOperatorKeys: vi.fn(async (_k: string, ttl: number) => ({ expiresAt: new Date(Date.now() + ttl).toISOString(), names: [] })),
  relayer: '0xOLD',
  rotate: vi.fn(async (_g: () => string, force: boolean) => {
    keys.relayer = '0xNEW';
    return { names: [], replaced: force };
  }),
  added: vi.fn(async (name: string, _g: () => string) => ({ names: ['SYSTEM_MNEMONIC_ETH', name] })),
  legacy: null as Map<string, string> | null,
  purged: [] as Array<{ table: string; filters: unknown[] }>,
  rotateGen: vi.fn(async (_g: () => string, n: number) => ({
    generation: n,
    previousGeneration: n - 1,
    retiredFingerprints: ['00000000000000aa'],
    groups: [['SYSTEM_MNEMONIC_ETH']],
    addedFloatKeys: [],
  })),
}));
vi.mock('./operator-keys', () => ({
  operatorHandoffExport: () => keys.current,
  unlockOperatorKeys: keys.unlockOperatorKeys,
  rotateGasRelayerMnemonic: keys.rotate,
  addSystemMnemonic: keys.added,
  rotateSystemKeyGeneration: keys.rotateGen,
  legacyMnemonics: () => keys.legacy,
  exportSystemMnemonics: () => ({ generation: 3, groups: [{ names: ['SYSTEM_MNEMONIC_ETH'], mnemonic: 'm' }] }),
}));
vi.mock('./address-pool', () => ({ refillAddressPool: vi.fn(async () => ({})) }));
vi.mock('./system-wallet', () => ({
  deriveSystemPaymentAddress: vi.fn(),
  deriveGasRelayerWallet: () => ({ address: keys.relayer, privateKey: '' }),
  generateSystemMnemonic: () => 'x',
  deriveTronRelayerWallet: () => ({ address: 'TNEW', privateKey: 'tk' }),
  deriveSolanaFeePayer: async () => ({ address: 'SolNew', privateKey: 'sk' }),
  deriveLegacyFloatKeys: async () => [{ kind: 'evm_relayer', address: '0xOLDR', privateKey: 'ok' }],
}));
vi.mock('../supabase/server', () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const filters: unknown[] = [];
      const q: any = {
        delete: () => q,
        is: (...a: unknown[]) => (filters.push(['is', ...a]), q),
        lt: (...a: unknown[]) => (filters.push(['lt', ...a]), q),
        select: async () => {
          keys.purged.push({ table, filters });
          return { data: [{ id: 1 }, { id: 2 }], error: null };
        },
      };
      return q;
    },
  }),
}));

import { handleHandoffRequest, startOperatorHandoffSocket } from './operator-handoff';

afterEach(() => {
  keys.current = null;
  keys.unlockOperatorKeys.mockClear();
});

describe('operator handoff', () => {
  it('rotate-gas-relayer reports the old and new relayer address', async () => {
    expect(await handleHandoffRequest('{"op":"rotate-gas-relayer"}')).toEqual({ ok: true, address: '0xNEW', previous: '0xOLD', replaced: false });
    expect(keys.rotate).toHaveBeenCalledWith(expect.any(Function), false);
    keys.rotate.mockRejectedValueOnce(new Error('locked'));
    expect(await handleHandoffRequest('{"op":"rotate-gas-relayer","force":true}')).toEqual({ ok: false, error: 'locked' });
  });

  it('add-system-mnemonic seals a new chain seed and reports names only', async () => {
    const r: any = await handleHandoffRequest('{"op":"add-system-mnemonic","name":"SYSTEM_MNEMONIC_NANO"}');
    expect(r).toEqual({ ok: true, name: 'SYSTEM_MNEMONIC_NANO', sealed: 2 });
    expect(keys.added).toHaveBeenCalledWith('SYSTEM_MNEMONIC_NANO', expect.any(Function));
    expect(JSON.stringify(r)).not.toMatch(/mnemonic":|private/);
    keys.added.mockRejectedValueOnce(new Error('SYSTEM_MNEMONIC_NANO already set; refusing to replace a payment seed'));
    expect((await handleHandoffRequest('{"op":"add-system-mnemonic","name":"SYSTEM_MNEMONIC_NANO"}')).ok).toBe(false);
  });

  it('rotate-generation rotates, purges older unclaimed pool rows and reports public info only', async () => {
    const r: any = await handleHandoffRequest('{"op":"rotate-generation","generation":3}');
    expect(r.ok).toBe(true);
    expect(keys.rotateGen).toHaveBeenCalledWith(expect.any(Function), 3);
    expect(r.retired_fingerprints).toEqual(['00000000000000aa']);
    expect(r.pool_purged).toBe(2);
    expect(r.floats).toEqual({ evm_relayer: '0xNEW', tron_relayer: 'TNEW', sol_fee_payer: 'SolNew' });
    expect(keys.purged).toEqual([{ table: 'operator_address_pool', filters: [['is', 'claimed_at', null], ['lt', 'key_generation', 3]] }]);
    expect(JSON.stringify(r)).not.toMatch(/private|mnemonic/);
    keys.rotateGen.mockRejectedValueOnce(new Error('generation must be above the current 3'));
    expect(await handleHandoffRequest('{"op":"rotate-generation","generation":3}')).toEqual({ ok: false, error: 'generation must be above the current 3' });
  });

  it('export-legacy-floats needs a rotation in this process', async () => {
    expect((await handleHandoffRequest('{"op":"export-legacy-floats"}')).ok).toBe(false);
    keys.legacy = new Map([['SYSTEM_MNEMONIC_ETH', 'old']]);
    expect(await handleHandoffRequest('{"op":"export-legacy-floats"}')).toEqual({
      ok: true,
      floats: [{ kind: 'evm_relayer', address: '0xOLDR', private_key: 'ok' }],
    });
    keys.legacy = null;
  });

  it('export-system-keys returns the seeds and float keys for the backup', async () => {
    const r: any = await handleHandoffRequest('{"op":"export-system-keys"}');
    expect(r.ok).toBe(true);
    expect(r.groups).toEqual([{ names: ['SYSTEM_MNEMONIC_ETH'], mnemonic: 'm' }]);
    expect(r.floats.map((f: any) => f.kind)).toEqual(['evm_relayer', 'tron_relayer', 'sol_fee_payer']);
  });

  it('export answers locked while locked', async () => {
    expect(await handleHandoffRequest('{"op":"export"}')).toEqual({ ok: false, error: 'locked' });
  });

  it('export returns the data key and the original expiry', async () => {
    keys.current = { dataKey: 'a2V5', expiresAt: '2026-11-05T03:43:03.288Z' };
    expect(await handleHandoffRequest('{"op":"export"}')).toEqual({ ok: true, data_key: 'a2V5', expires_at: '2026-11-05T03:43:03.288Z' });
  });

  it('import unlocks for the remaining time only', async () => {
    const now = Date.parse('2026-10-29T04:00:00Z');
    const r = await handleHandoffRequest('{"op":"import","data_key":"a2V5","expires_at":"2026-10-29T10:00:00Z"}', now);
    expect(r.ok).toBe(true);
    expect(keys.unlockOperatorKeys).toHaveBeenCalledWith('a2V5', 6 * 3600_000);
  });

  it('import refuses an unlock that is about to expire', async () => {
    const now = Date.parse('2026-10-29T04:00:00Z');
    expect(await handleHandoffRequest('{"op":"import","data_key":"a2V5","expires_at":"2026-10-29T04:00:30Z"}', now)).toEqual({
      ok: false,
      error: 'unlock expires in under a minute',
    });
    expect(keys.unlockOperatorKeys).not.toHaveBeenCalled();
  });

  it('import reports a wrong key without unlocking', async () => {
    keys.unlockOperatorKeys.mockRejectedValueOnce(new Error('Wrong key'));
    const r = await handleHandoffRequest(`{"op":"import","data_key":"x","expires_at":"${new Date(Date.now() + 3600_000).toISOString()}"}`);
    expect(r).toEqual({ ok: false, error: 'Wrong key' });
  });

  it('rejects junk', async () => {
    expect(await handleHandoffRequest('nope')).toEqual({ ok: false, error: 'bad json' });
    expect(await handleHandoffRequest('{"op":"dump"}')).toEqual({ ok: false, error: 'unknown op' });
  });

  it('serves the protocol on a Unix socket', async () => {
    keys.current = { dataKey: 'a2V5', expiresAt: '2026-11-05T03:43:03.288Z' };
    const path = join(mkdtempSync(join(tmpdir(), 'cp-handoff-')), 'private', 's.sock');
    const server = startOperatorHandoffSocket(path)!;
    await new Promise((r) => (server.listening ? r(null) : server.once('listening', r)));
    const reply = await new Promise<string>((resolve, reject) => {
      let out = '';
      const c = connect(path, () => c.write('{"op":"export"}\n'));
      c.setEncoding('utf8');
      c.on('data', (d) => (out += d));
      c.on('end', () => resolve(out));
      c.on('error', reject);
    });
    server.close();
    expect(JSON.parse(reply)).toEqual({ ok: true, data_key: 'a2V5', expires_at: '2026-11-05T03:43:03.288Z' });
  });
});
