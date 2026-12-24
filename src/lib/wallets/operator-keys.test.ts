import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'crypto';

/**
 * Operator keys (SYSTEM_MNEMONIC_*) sealed to the operator vault: env is
 * ignored once sealed, locked means OperatorKeysLockedError, unlock opens
 * them into memory only, a restart locks, and per-address keys follow.
 */
const db = vi.hoisted(() => ({ tables: {} as Record<string, any[]> }));
vi.mock('../supabase/server', () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const filters: Array<(r: any) => boolean> = [];
      let op: 'select' | 'insert' | 'upsert' | 'update' = 'select';
      let payload: any = null;
      const run = () => {
        const rows = (db.tables[table] ??= []);
        if (op === 'insert' || op === 'upsert') {
          const key = table === 'secret_vaults' ? (r: any) => `${r.subject_type}:${r.subject_id}` : (r: any) => r.name ?? r.payment_id ?? r.id;
          if (op === 'insert' && rows.some((r) => key(r) === key(payload))) return { error: { code: '23505', message: 'dup' } };
          const i = rows.findIndex((r) => key(r) === key(payload));
          if (i >= 0) rows[i] = { ...rows[i], ...payload };
          else rows.push({ ...payload });
          return { error: null };
        }
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        if (op === 'update') hit.forEach((r) => Object.assign(r, payload));
        return { data: hit, error: null };
      };
      const q: any = {
        select: () => q,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
        insert: (p: any) => ((op = 'insert'), (payload = p), q),
        upsert: (p: any) => ((op = 'upsert'), (payload = p), q),
        update: (p: any) => ((op = 'update'), (payload = p), q),
        maybeSingle: async () => {
          const r = run() as any;
          return { data: r.data?.[0] ?? null, error: null };
        },
        then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
      };
      return q;
    },
  }),
}));

const ok = await import('./operator-keys');
const sv = await import('../vault/sealed-vault');
const svc = await import('../vault/vault-service');
const { resetUnlockStore } = await import('../vault/unlock-store');
const { encrypt } = await import('../crypto/encryption');

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

async function setUpVault() {
  const { record, dek } = await sv.createVault('operator passphrase', 'operator', svc.OPERATOR_SUBJECT_ID);
  await svc.createVault('operator', svc.OPERATOR_SUBJECT_ID, record);
  return sv.bytesToBase64(dek);
}

beforeEach(() => {
  db.tables = {};
  resetUnlockStore();
  ok.resetOperatorState();
  svc.resetVaultCache();
  vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('SYSTEM_MNEMONIC_ETH', PHRASE);
});
afterEach(() => vi.unstubAllEnvs());

describe('operator keys', () => {
  it('before sealing, mnemonics come from the environment (unchanged behaviour)', async () => {
    await ok.refreshOperatorState(true);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toBe(PHRASE);
  });

  it('once sealed, env is ignored and a locked read throws', async () => {
    await setUpVault();
    await ok.sealEnvMnemonics();
    const stored = db.tables.operator_sealed_secrets[0];
    expect(stored.sealed).toMatch(/^cpv1\./);
    expect(JSON.stringify(stored)).not.toContain('abandon');
    expect(() => ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toThrow(ok.OperatorKeysLockedError);
  });

  it('unlock opens them into memory; lock and restart forget them and alert', async () => {
    const dataKey = await setUpVault();
    await ok.sealEnvMnemonics();
    vi.stubEnv('SYSTEM_MNEMONIC_ETH', ''); // removed from env after sealing
    const { names } = await ok.unlockOperatorKeys(dataKey, null);
    expect(names).toEqual(['SYSTEM_MNEMONIC_ETH']);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toBe(PHRASE);

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(ok.lockOperatorKeys()).toBe(true);
    expect(err.mock.calls.some((c) => String(c[0]).startsWith('[ALERT] coinpayportal: operator keys locked'))).toBe(true);
    expect(() => ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toThrow(ok.OperatorKeysLockedError);

    await ok.unlockOperatorKeys(dataKey, null);
    resetUnlockStore(); // restart
    expect(() => ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toThrow(ok.OperatorKeysLockedError);
    err.mockRestore();
  });

  it('deploy handoff: export only while unlocked, and the key unlocks a fresh process', async () => {
    const dataKey = await setUpVault();
    await ok.sealEnvMnemonics();
    vi.stubEnv('SYSTEM_MNEMONIC_ETH', '');
    expect(ok.operatorHandoffExport()).toBeNull();
    const { expiresAt } = await ok.unlockOperatorKeys(dataKey, 3600_000);
    const h = ok.operatorHandoffExport();
    expect(h).toEqual({ dataKey, expiresAt });

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    resetUnlockStore(); // the new process
    ok.resetOperatorState();
    expect(ok.operatorHandoffExport()).toBeNull();
    await ok.unlockOperatorKeys(h!.dataKey, Date.parse(h!.expiresAt) - Date.now());
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toBe(PHRASE);
    ok.lockOperatorKeys();
    expect(ok.operatorHandoffExport()).toBeNull();
    err.mockRestore();
  });

  it('gas relayer: a fresh key of its own, sealed with the rest, only while unlocked', async () => {
    const dataKey = await setUpVault();
    await ok.sealEnvMnemonics();
    vi.stubEnv('SYSTEM_MNEMONIC_ETH', '');
    const FRESH = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    await expect(ok.rotateGasRelayerMnemonic(() => FRESH)).rejects.toThrow(ok.OperatorKeysLockedError);
    await ok.unlockOperatorKeys(dataKey, null);
    const r = await ok.rotateGasRelayerMnemonic(() => FRESH);
    expect(r).toEqual({ names: ['SYSTEM_MNEMONIC_ETH', ok.GAS_RELAYER_EVM_VAR], replaced: false });
    expect(ok.readSystemMnemonicVar(ok.GAS_RELAYER_EVM_VAR)).toBe(FRESH);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toBe(PHRASE);
    expect(JSON.stringify(db.tables.operator_sealed_secrets)).not.toContain('legal');
    // survives a restart + unlock (it is in the sealed bundle)
    resetUnlockStore();
    ok.resetOperatorState();
    const { names } = await ok.unlockOperatorKeys(dataKey, null);
    expect(names).toContain(ok.GAS_RELAYER_EVM_VAR);
    expect(ok.readSystemMnemonicVar(ok.GAS_RELAYER_EVM_VAR)).toBe(FRESH);
    // never silently replaced
    await expect(ok.rotateGasRelayerMnemonic(() => PHRASE)).rejects.toThrow('already set');
    expect((await ok.rotateGasRelayerMnemonic(() => PHRASE, true)).replaced).toBe(true);
  });

  it('adds a seed for a newly supported chain, sealed, never replacing one', async () => {
    const dataKey = await setUpVault();
    await ok.sealEnvMnemonics();
    vi.stubEnv('SYSTEM_MNEMONIC_ETH', '');
    const FRESH = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    await expect(ok.addSystemMnemonic('SYSTEM_MNEMONIC_NANO', () => FRESH)).rejects.toThrow(ok.OperatorKeysLockedError);
    await ok.unlockOperatorKeys(dataKey, null);
    expect(await ok.addSystemMnemonic('SYSTEM_MNEMONIC_NANO', () => FRESH)).toEqual({ names: ['SYSTEM_MNEMONIC_ETH', 'SYSTEM_MNEMONIC_NANO'] });
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_NANO')).toBe(FRESH);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toBe(PHRASE);
    expect(JSON.stringify(db.tables.operator_sealed_secrets)).not.toContain('legal');
    resetUnlockStore();
    ok.resetOperatorState();
    expect((await ok.unlockOperatorKeys(dataKey, null)).names).toContain('SYSTEM_MNEMONIC_NANO');
    await expect(ok.addSystemMnemonic('SYSTEM_MNEMONIC_NANO', () => PHRASE)).rejects.toThrow('refusing to replace');
    await expect(ok.addSystemMnemonic('SYSTEM_MNEMONIC_ETH', () => FRESH)).rejects.toThrow('refusing to replace');
    await expect(ok.addSystemMnemonic(ok.GAS_RELAYER_EVM_VAR, () => FRESH)).rejects.toThrow('float key');
    await expect(ok.addSystemMnemonic('NANO', () => FRESH)).rejects.toThrow('Not a SYSTEM_MNEMONIC_');
  });

  it('rotates every payment seed to a new generation, keeping shared seeds shared', async () => {
    const BTC = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    vi.stubEnv('SYSTEM_MNEMONIC_POL', PHRASE);
    vi.stubEnv('SYSTEM_MNEMONIC_BTC', BTC);
    vi.stubEnv('SYSTEM_KEY_GENERATION', '2');
    const dataKey = await setUpVault();
    await ok.sealEnvMnemonics();
    vi.stubEnv('SYSTEM_MNEMONIC_ETH', '');
    const { getSystemKeyGeneration, mnemonicFingerprint } = await import('./key-generation');
    let n = 0;
    const gen = () => {
      n += 1;
      // distinct valid-looking phrases; validity is not checked here
      return `zoo ${n} `.repeat(12).trim();
    };
    await expect(ok.rotateSystemKeyGeneration(gen, 3)).rejects.toThrow(ok.OperatorKeysLockedError);
    await ok.unlockOperatorKeys(dataKey, null);
    await expect(ok.rotateSystemKeyGeneration(gen, 2)).rejects.toThrow(/above the current 2/);
    const RELAYER = 'evm relayer own key';
    await ok.rotateGasRelayerMnemonic(() => RELAYER);
    const r = await ok.rotateSystemKeyGeneration(gen, 3);
    expect(r.generation).toBe(3);
    expect(r.previousGeneration).toBe(2);
    expect(r.retiredFingerprints).toEqual([mnemonicFingerprint(PHRASE), mnemonicFingerprint(BTC)].sort());
    expect(r.groups).toEqual([['SYSTEM_MNEMONIC_BTC'], ['SYSTEM_MNEMONIC_ETH', 'SYSTEM_MNEMONIC_POL']]);
    expect(r.addedFloatKeys.sort()).toEqual([ok.FEE_PAYER_SOL_VAR, ok.GAS_RELAYER_TRON_VAR].sort());
    expect(getSystemKeyGeneration()).toBe(3);
    const eth = ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH');
    expect(eth).not.toBe(PHRASE);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_POL')).toBe(eth);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_BTC')).not.toBe(BTC);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_BTC')).not.toBe(eth);
    // the EVM relayer's own key is carried over, the new float keys are fresh
    expect(ok.readSystemMnemonicVar(ok.GAS_RELAYER_EVM_VAR)).toBe(RELAYER);
    expect(ok.readSystemMnemonicVar(ok.GAS_RELAYER_TRON_VAR)).toBeTruthy();
    // the old generation stays in memory only, for draining old floats
    expect(ok.legacyMnemonics()?.get('SYSTEM_MNEMONIC_ETH')).toBe(PHRASE);
    expect(db.tables.operator_sealed_secrets[0].meta.generation).toBe(3);
    expect(JSON.stringify(db.tables.operator_sealed_secrets)).not.toContain('zoo');
    // export groups shared names under one seed
    const exp = ok.exportSystemMnemonics();
    expect(exp.generation).toBe(3);
    expect(exp.groups.find((g) => g.names.includes('SYSTEM_MNEMONIC_ETH'))?.names).toEqual(['SYSTEM_MNEMONIC_ETH', 'SYSTEM_MNEMONIC_POL']);
    // a restart: generation comes back from the sealed bundle, the legacy set does not
    resetUnlockStore();
    ok.resetOperatorState();
    expect(getSystemKeyGeneration()).toBe(2);
    await ok.unlockOperatorKeys(dataKey, null);
    expect(getSystemKeyGeneration()).toBe(3);
    expect(ok.readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH')).toBe(eth);
    expect(ok.legacyMnemonics()).toBeNull();
    await expect(ok.rotateSystemKeyGeneration(gen, 3)).rejects.toThrow(/above the current 3/);
  });

  it('a wrong data key never unlocks', async () => {
    await setUpVault();
    await ok.sealEnvMnemonics();
    await expect(ok.unlockOperatorKeys(sv.bytesToBase64(randomBytes(32)), null)).rejects.toThrow('Wrong key');
    expect(ok.isOperatorUnlocked()).toBe(false);
  });

  it('refuses to seal a retired generation', async () => {
    await setUpVault();
    const { mnemonicFingerprint } = await import('./key-generation');
    vi.stubEnv('RETIRED_SYSTEM_MNEMONIC_FINGERPRINTS', mnemonicFingerprint(PHRASE));
    await expect(ok.sealEnvMnemonics()).rejects.toThrow(/retired/);
  });
});

describe('deposit-address keys', () => {
  const address = '0x00000000000000000000000000000000000000ab';
  const pk = 'aa'.repeat(32);

  it('before the vault: ENCRYPTION_KEY, as before', async () => {
    const stored = await ok.sealPaymentAddressKey(address, pk);
    expect(sv.isSealed(stored)).toBe(false);
    expect(await ok.openPaymentAddressKey({ address, encrypted_private_key: stored })).toBe(pk);
  });

  it('with the vault: sealed, opens only while unlocked', async () => {
    const dataKey = await setUpVault();
    await ok.sealEnvMnemonics();
    const stored = await ok.sealPaymentAddressKey(address, pk);
    expect(stored).toMatch(/^cpv1\./);
    await expect(ok.openPaymentAddressKey({ address, encrypted_private_key: stored })).rejects.toBeInstanceOf(ok.OperatorKeysLockedError);
    await ok.unlockOperatorKeys(dataKey, null);
    expect(await ok.openPaymentAddressKey({ address, encrypted_private_key: stored })).toBe(pk);
    await expect(ok.openPaymentAddressKey({ address: '0xother', encrypted_private_key: stored })).rejects.toThrow();
  });

  it('legacy rows: locked refuses, unlocked opens and re-seals', async () => {
    const legacy = encrypt(pk, process.env.ENCRYPTION_KEY!);
    const dataKey = await setUpVault();
    await ok.sealEnvMnemonics();
    await expect(ok.openPaymentAddressKey({ address, encrypted_private_key: legacy })).rejects.toBeInstanceOf(ok.OperatorKeysLockedError);
    await ok.unlockOperatorKeys(dataKey, null);
    const persist = vi.fn(async () => undefined);
    expect(await ok.openPaymentAddressKey({ address, encrypted_private_key: legacy }, persist)).toBe(pk);
    expect((persist.mock.calls[0] as unknown as [string])[0]).toMatch(/^cpv1\./);
  });

  it('parks locked forwarding on the queue without spending an attempt', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const supabase = (await import('../supabase/server')).getSupabaseAdmin();
    db.tables.payment_forwarding_queue = [{ payment_id: 'p1', attempts: 2, max_attempts: 5 }];
    await ok.parkForwardingWhileLocked(supabase as any, 'p1');
    const row = db.tables.payment_forwarding_queue.find((r) => r.payment_id === 'p1');
    expect(row.attempts).toBe(2);
    expect(row.status).toBe('retrying');
    expect(Date.parse(row.next_retry_at)).toBeGreaterThan(Date.now());
    err.mockRestore();
  });
});
