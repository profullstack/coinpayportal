/**
 * Close out x402 payments that can no longer settle.
 *
 * `/api/x402/verify` records a proof as `verified`; nothing moves money until
 * the client calls `/api/x402/settle`. A client that verifies and never comes
 * back (or a settle that dies between its claim and the chain) leaves the row
 * open forever. On 2026-11-18 that was 527 rows: an EIP-3009 authorization is
 * only valid until its `validBefore` (minutes), and the stored proof has its
 * signature redacted, so none of them could ever settle — they just sat there
 * looking like money in flight.
 *
 * Rules, all ending in the status the settle route already uses for a
 * terminal failure (`settlement_failed`):
 *   - `verified`, EIP-3009, `validBefore` passed: expired before settlement.
 *   - `verified`, no `validBefore` (tx-hash proofs), verified over a day ago.
 *   - `settling` untouched for an hour with `validBefore` passed, and only when
 *     the chain says the authorization nonce is still unused. A used nonce
 *     means the transfer happened; that row is left alone and logged for a
 *     human, never marked failed.
 * Each update is conditioned on the status read, so it cannot race a settle.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { ethers } from 'ethers';
import { evmChainId } from './v2';
import { EIP3009_ABI, RPC_BY_CHAIN_ID } from './settle-v2';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Grace past validBefore, for clock skew and a settle that is mid-flight. */
export const EXPIRY_GRACE_MS = 5 * MINUTE;
/** A tx-hash proof nobody settled within this long is abandoned. */
export const UNTIMED_VERIFIED_MAX_AGE_MS = 24 * HOUR;
/** A claim this old without a result was stranded by a crash. */
export const SETTLING_STALE_MS = HOUR;

const BATCH = 500;

export interface StaleRow {
  id: string;
  status: string;
  network: string | null;
  asset: string | null;
  raw_proof: string | null;
  created_at: string;
  updated_at: string | null;
}

interface Authorization {
  from: string;
  nonce: string;
  validBefore: number;
}

export function authorizationOf(rawProof: string | null): Authorization | null {
  if (!rawProof) return null;
  try {
    const auth = JSON.parse(rawProof)?.payload?.authorization;
    const validBefore = Number(auth?.validBefore);
    if (!auth?.from || !auth?.nonce || !Number.isFinite(validBefore) || validBefore <= 0) return null;
    return { from: String(auth.from), nonce: String(auth.nonce), validBefore };
  } catch {
    return null;
  }
}

/** Why a row should be closed now, or null to leave it open. */
export function staleReason(row: StaleRow, now: Date): string | null {
  const nowMs = now.getTime();
  const auth = authorizationOf(row.raw_proof);
  const expired = auth !== null && auth.validBefore * 1000 + EXPIRY_GRACE_MS < nowMs;

  if (row.status === 'verified') {
    if (auth) return expired ? 'expired before settlement (EIP-3009 validBefore passed)' : null;
    return nowMs - Date.parse(row.created_at) > UNTIMED_VERIFIED_MAX_AGE_MS
      ? 'never settled within 24h of verification'
      : null;
  }
  if (row.status === 'settling') {
    const touched = Date.parse(row.updated_at ?? row.created_at);
    if (nowMs - touched < SETTLING_STALE_MS) return null;
    if (auth && !expired) return null;
    return auth
      ? 'stranded in settling and expired (EIP-3009 validBefore passed, nonce unused on-chain)'
      : null; // a stranded tx-hash claim needs a person: the transfer may exist
  }
  return null;
}

export type NonceUsedCheck = (row: StaleRow, auth: Authorization) => Promise<boolean>;

/** authorizationState(from, nonce) on the row's token: true once the transfer happened. */
export const nonceUsedOnChain: NonceUsedCheck = async (row, auth) => {
  const chainId = evmChainId(row.network);
  const rpc = chainId !== null ? RPC_BY_CHAIN_ID[chainId] : undefined;
  if (!rpc || !row.asset || !ethers.isAddress(row.asset)) {
    throw new Error(`cannot check nonce for ${row.network}/${row.asset}`);
  }
  const token = new ethers.Contract(row.asset, EIP3009_ABI, new ethers.JsonRpcProvider(rpc));
  return Boolean(await token.authorizationState(auth.from, auth.nonce));
};

export interface SweepStats {
  checked: number;
  closed: number;
  leftForHuman: number;
}

export async function sweepStaleX402Payments(
  supabase: SupabaseClient,
  now: Date = new Date(),
  nonceUsed: NonceUsedCheck = nonceUsedOnChain,
): Promise<SweepStats> {
  const stats: SweepStats = { checked: 0, closed: 0, leftForHuman: 0 };
  const cutoff = new Date(now.getTime() - EXPIRY_GRACE_MS).toISOString();
  const { data, error } = await supabase
    .from('x402_payments')
    .select('id, status, network, asset, raw_proof, created_at, updated_at')
    .in('status', ['verified', 'settling'])
    .lt('created_at', cutoff)
    .order('created_at', { ascending: true })
    .limit(BATCH);
  if (error) throw error;

  const day = now.toISOString().slice(0, 10);
  for (const row of (data ?? []) as StaleRow[]) {
    stats.checked += 1;
    const reason = staleReason(row, now);
    if (!reason) continue;

    if (row.status === 'settling') {
      const auth = authorizationOf(row.raw_proof)!;
      let used: boolean;
      try {
        used = await nonceUsed(row, auth);
      } catch (checkError) {
        console.error(`[x402 sweep] ${row.id}: nonce check failed, leaving it:`, checkError);
        stats.leftForHuman += 1;
        continue;
      }
      if (used) {
        console.error(`[x402 sweep] ${row.id} is stuck in settling but its nonce IS used on-chain: reconcile by hand`);
        stats.leftForHuman += 1;
        continue;
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from('x402_payments')
      .update({ status: 'settlement_failed', error: `${reason}, swept ${day}`, updated_at: now.toISOString() })
      .eq('id', row.id)
      .eq('status', row.status)
      .select('id');
    if (updateError) {
      console.error(`[x402 sweep] ${row.id}: update failed:`, updateError);
      continue;
    }
    if (updated && updated.length > 0) stats.closed += 1;
  }
  if (stats.closed > 0 || stats.leftForHuman > 0) {
    console.log(`[x402 sweep] closed ${stats.closed}, left ${stats.leftForHuman} for a human, of ${stats.checked} open`);
  }
  return stats;
}
