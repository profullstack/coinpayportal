/**
 * Deploy handoff for the operator unlock.
 *
 * The operator unlock lives in process memory only, so every redeploy used to
 * lock the vault and pause forwarding until Anthony unlocked again (six times
 * on 2026-10-28). Now the outgoing process hands its unlock to the incoming
 * one: deploy-app.sh asks the old container for it before `compose up`, and
 * gives it to the new container once it is healthy
 * (scripts/operator-vault-handoff.sh).
 *
 * The channel is a Unix socket inside the container, in a 0700 directory of
 * its own (socket 0600, root), so only
 * `docker exec` reaches it: nothing on HTTP, nothing on disk, nothing in env.
 * Whoever can docker exec can already read this process's memory, so the
 * socket adds no new way in. The imported unlock keeps the ORIGINAL expiry:
 * a deploy never extends it, and an unlock with under a minute left is refused.
 *
 * Protocol: one JSON line in, one JSON line out.
 *   {"op":"export"}                              -> {"ok":true,"data_key":"...","expires_at":"..."} | {"ok":false,"error":"locked"}
 *   {"op":"import","data_key":"...","expires_at":"..."} -> {"ok":true,"expires_at":"..."} | {"ok":false,"error":"..."}
 *   {"op":"rotate-gas-relayer","force"?:true}     -> {"ok":true,"address":"0x..","previous":"0x..","replaced":false} | {"ok":false,"error":"..."}
 *     gives the EVM gas relayer a fresh key of its own (needs the unlock); fund the new address afterwards.
 *   {"op":"rotate-generation","generation":3}     -> {"ok":true,"generation":3,"retired_fingerprints":[..],"groups":[[names]],..}
 *     a new generation of every payment seed (needs the unlock); TRON relayer + Solana fee payer get keys of
 *     their own; unclaimed pool addresses of older generations are deleted and the pool refilled.
 *   {"op":"export-system-keys"}                   -> {"ok":true,"generation":3,"groups":[{"names":[..],"mnemonic":".."}],"floats":[..]}
 *   {"op":"export-legacy-floats"}                 -> {"ok":true,"floats":[{"kind":..,"address":..,"private_key":..}]}
 *     secrets on stdout: pipe them straight into the backup (logicsrc) or the sweep, never to a terminal or file.
 *     Whoever can docker exec can already read this process's memory (and export the data key), so these add
 *     no new way in.
 */
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { createServer, type Server } from 'node:net';
import { getSupabaseAdmin } from '../supabase/server';
import {
  addSystemMnemonic,
  exportSystemMnemonics,
  legacyMnemonics,
  operatorHandoffExport,
  rotateGasRelayerMnemonic,
  rotateSystemKeyGeneration,
  unlockOperatorKeys,
} from './operator-keys';
import { refillAddressPool } from './address-pool';
import {
  deriveGasRelayerWallet,
  deriveLegacyFloatKeys,
  deriveSolanaFeePayer,
  deriveSystemPaymentAddress,
  deriveTronRelayerWallet,
  generateSystemMnemonic,
} from './system-wallet';

export const DEFAULT_HANDOFF_SOCKET = '/run/coinpay-operator/handoff.sock';
const MIN_REMAINING_MS = 60_000;
const MAX_LINE = 4096;
const SERVER_KEY = Symbol.for('coinpay.operator-handoff.server');

type HandoffReply =
  | { ok: true; data_key?: string; expires_at: string }
  | { ok: true; address: string; previous: string | null; replaced: boolean }
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; error: string };

/** Current float addresses (public). */
async function floatAddresses(): Promise<{ evm_relayer: string | null; tron_relayer: string | null; sol_fee_payer: string | null }> {
  const safe = async <T>(f: () => T | Promise<T>): Promise<T | null> => {
    try {
      return await f();
    } catch {
      return null;
    }
  };
  return {
    evm_relayer: await safe(() => deriveGasRelayerWallet('USDC_ETH').address),
    tron_relayer: await safe(() => deriveTronRelayerWallet().address),
    sol_fee_payer: await safe(async () => (await deriveSolanaFeePayer()).address),
  };
}

export async function handleHandoffRequest(line: string, now: number = Date.now()): Promise<HandoffReply> {
  let req: { op?: string; data_key?: string; expires_at?: string; force?: boolean; generation?: number; name?: string };
  try {
    req = JSON.parse(line);
  } catch {
    return { ok: false, error: 'bad json' };
  }
  if (req.op === 'export') {
    const h = operatorHandoffExport();
    if (!h) return { ok: false, error: 'locked' };
    return { ok: true, data_key: h.dataKey, expires_at: h.expiresAt };
  }
  if (req.op === 'import') {
    const until = Date.parse(String(req.expires_at ?? ''));
    if (!Number.isFinite(until)) return { ok: false, error: 'expires_at missing' };
    if (until - now < MIN_REMAINING_MS) return { ok: false, error: 'unlock expires in under a minute' };
    try {
      const { expiresAt } = await unlockOperatorKeys(String(req.data_key ?? ''), until - now);
      console.log(`[operator-vault] unlock handed over from the previous process, until ${expiresAt}`);
      void refillAddressPool(getSupabaseAdmin(), (c, i) => deriveSystemPaymentAddress(c, i)).catch((err) =>
        console.error('[operator-vault] pool refill failed', err instanceof Error ? err.message : err),
      );
      return { ok: true, expires_at: expiresAt };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'import failed' };
    }
  }
  if (req.op === 'rotate-gas-relayer') {
    try {
      const previous = (() => {
        try {
          return deriveGasRelayerWallet('USDC_ETH').address;
        } catch {
          return null;
        }
      })();
      const { replaced } = await rotateGasRelayerMnemonic(generateSystemMnemonic, req.force === true);
      const { address } = deriveGasRelayerWallet('USDC_ETH');
      console.log(`[operator-vault] EVM gas relayer rotated ${previous ?? '?'} -> ${address}`);
      return { ok: true, address, previous, replaced };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'rotate failed' };
    }
  }
  if (req.op === 'add-system-mnemonic') {
    try {
      const name = String(req.name ?? '');
      const { names } = await addSystemMnemonic(name, generateSystemMnemonic);
      // Pre-derive deposit addresses for the new coin so checkout works while locked.
      void refillAddressPool(getSupabaseAdmin(), (c, i) => deriveSystemPaymentAddress(c, i)).catch((err) =>
        console.error('[operator-vault] pool refill failed', err instanceof Error ? err.message : err),
      );
      return { ok: true, name, sealed: names.length };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'add failed' };
    }
  }
  if (req.op === 'rotate-generation') {
    try {
      const before = await floatAddresses();
      const r = await rotateSystemKeyGeneration(generateSystemMnemonic, Number(req.generation));
      // Unclaimed pool addresses of older generations would hand out keys the old seed holder can sign for.
      const supabase = getSupabaseAdmin();
      const { data: purged, error: purgeErr } = await supabase
        .from('operator_address_pool')
        .delete()
        .is('claimed_at', null)
        .lt('key_generation', r.generation)
        .select('id');
      if (purgeErr) console.error('[operator-vault] pool purge failed', purgeErr.message);
      void refillAddressPool(supabase, (c, i) => deriveSystemPaymentAddress(c, i)).catch((err) =>
        console.error('[operator-vault] pool refill failed', err instanceof Error ? err.message : err),
      );
      const after = await floatAddresses();
      console.log(`[operator-vault] generation ${r.generation}: floats ${JSON.stringify(after)}, pool purged ${purged?.length ?? 0}`);
      return {
        ok: true,
        generation: r.generation,
        previous_generation: r.previousGeneration,
        retired_fingerprints: r.retiredFingerprints,
        groups: r.groups,
        added_float_keys: r.addedFloatKeys,
        floats_before: before,
        floats: after,
        pool_purged: purged?.length ?? 0,
        pool_purge_error: purgeErr?.message ?? null,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'rotate failed' };
    }
  }
  if (req.op === 'export-system-keys') {
    try {
      const { generation, groups } = exportSystemMnemonics();
      const floats = [];
      try {
        const w = deriveGasRelayerWallet('USDC_ETH');
        floats.push({ kind: 'evm_relayer', address: w.address, private_key: w.privateKey });
      } catch { /* none */ }
      try {
        const w = deriveTronRelayerWallet();
        floats.push({ kind: 'tron_relayer', address: w.address, private_key: w.privateKey });
      } catch { /* none */ }
      try {
        const w = await deriveSolanaFeePayer();
        floats.push({ kind: 'sol_fee_payer', address: w.address, private_key: w.privateKey });
      } catch { /* none */ }
      return { ok: true, generation, groups, floats };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'export failed' };
    }
  }
  if (req.op === 'export-legacy-floats') {
    const legacy = legacyMnemonics();
    if (!legacy) return { ok: false, error: 'no previous generation in this process (rotate first, before any restart)' };
    const floats = (await deriveLegacyFloatKeys(legacy)).map((f) => ({ kind: f.kind, address: f.address, private_key: f.privateKey }));
    return { ok: true, floats };
  }
  return { ok: false, error: 'unknown op' };
}

/** Listen on the handoff socket (once per process). OPERATOR_HANDOFF=off disables it. */
export function startOperatorHandoffSocket(path: string = process.env.OPERATOR_HANDOFF_SOCKET || DEFAULT_HANDOFF_SOCKET): Server | null {
  if (process.env.OPERATOR_HANDOFF === 'off') return null;
  const g = globalThis as unknown as Record<symbol, Server | undefined>;
  if (g[SERVER_KEY]) return g[SERVER_KEY]!;
  // A private directory, never a shared one like /tmp: refuse a symlink or a
  // directory someone else owns or can write to.
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    console.error(`[operator-vault] handoff socket NOT started: ${dir} is not a private directory`);
    return null;
  }
  try {
    unlinkSync(path);
  } catch {
    /* no stale socket */
  }
  const server = createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.setTimeout(10_000, () => conn.destroy());
    conn.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE) return conn.destroy();
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = '';
      void handleHandoffRequest(line).then((reply) => conn.end(`${JSON.stringify(reply)}\n`));
    });
    conn.on('error', () => conn.destroy());
  });
  server.on('error', (err) => console.error('[operator-vault] handoff socket error', err.message));
  server.listen(path, () => {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort; /tmp in the container is root's anyway */
    }
  });
  server.unref();
  g[SERVER_KEY] = server;
  return server;
}
