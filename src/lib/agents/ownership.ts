/**
 * Proving control of an address before it becomes an agent wallet.
 *
 * An agent row decides whether settlements from that payer address go through,
 * so registering an address must take more than knowing it. The registrant asks
 * for a challenge, signs it with the address's key, and presents the signature
 * when creating the agent. The challenge names the address, the business, a
 * random nonce and an expiry, is stored server-side, expires in minutes and is
 * consumed on first use, so a signature cannot be replayed into another
 * business or reused later.
 *
 * Proof kinds:
 *   evm     0x + 40 hex   EIP-191 personal_sign (ethers.verifyMessage)
 *   solana  base58 32-byte ed25519 public key, signMessage over the UTF-8 text
 *
 * Other address formats cannot be proven this way. They are still accepted,
 * because they can never match an x402 v2 payer (which is always an EVM
 * address) and are scoped to the registering business; they are bookkeeping,
 * not a control over anyone's settlements.
 */

import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ethers } from 'ethers';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { normaliseAddress } from './store';

/** How long a challenge stays signable. */
export const CHALLENGE_TTL_MS = 10 * 60 * 1000;

export type OwnershipProofKind = 'evm' | 'solana';

/** Which proof an address needs, or null when its format cannot sign one. */
export function ownershipProofKind(address: string): OwnershipProofKind | null {
  const a = address.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) return 'evm';
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) {
    try {
      if (bs58.decode(a).length === 32) return 'solana';
    } catch {
      /* not base58 */
    }
  }
  return null;
}

/** The exact text the address must sign. */
export function buildChallengeMessage(input: {
  address: string;
  businessId: string;
  nonce: string;
  expiresAt: string;
}): string {
  return [
    'CoinPay agent wallet ownership',
    '',
    'I control this address and authorise registering it as an agent wallet',
    'for the business below. This signature moves no funds.',
    '',
    `Address: ${input.address}`,
    `Business: ${input.businessId}`,
    `Nonce: ${input.nonce}`,
    `Expires: ${input.expiresAt}`,
  ].join('\n');
}

/** Decode a Solana signature given as base58, base64 or hex. */
function decodeSolanaSignature(signature: string): Uint8Array | null {
  const s = signature.trim();
  const attempts: Array<() => Uint8Array> = [
    () => (/^(0x)?[0-9a-fA-F]{128}$/.test(s) ? Uint8Array.from(Buffer.from(s.replace(/^0x/, ''), 'hex')) : new Uint8Array()),
    () => bs58.decode(s),
    () => Uint8Array.from(Buffer.from(s, 'base64')),
  ];
  for (const attempt of attempts) {
    try {
      const bytes = attempt();
      if (bytes.length === 64) return bytes;
    } catch {
      /* next encoding */
    }
  }
  return null;
}

/** Does `signature` prove `address` signed `message`? Never throws. */
export function verifyOwnershipSignature(address: string, message: string, signature: string): boolean {
  if (typeof signature !== 'string' || !signature) return false;
  const kind = ownershipProofKind(address);
  try {
    if (kind === 'evm') {
      return ethers.verifyMessage(message, signature).toLowerCase() === address.toLowerCase();
    }
    if (kind === 'solana') {
      const sig = decodeSolanaSignature(signature);
      if (!sig) return false;
      return nacl.sign.detached.verify(new TextEncoder().encode(message), sig, bs58.decode(address.trim()));
    }
  } catch {
    return false;
  }
  return false;
}

export interface IssuedChallenge {
  address: string;
  businessId: string;
  nonce: string;
  message: string;
  expiresAt: string;
  kind: OwnershipProofKind;
}

/**
 * Store and return a fresh challenge. Returns an error string for an address
 * that cannot prove ownership, so the caller can say why.
 */
export async function issueOwnershipChallenge(
  supabase: SupabaseClient,
  businessId: string,
  rawAddress: string,
  now: Date = new Date(),
): Promise<{ ok: true; challenge: IssuedChallenge } | { ok: false; error: string; status: number }> {
  const address = normaliseAddress(String(rawAddress ?? ''));
  const kind = address ? ownershipProofKind(address) : null;
  if (!kind) {
    return {
      ok: false,
      status: 400,
      error: 'Ownership challenges are issued for EVM (0x…) and Solana addresses only; other formats need no proof.',
    };
  }
  const nonce = `0x${randomBytes(16).toString('hex')}`;
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
  const message = buildChallengeMessage({ address, businessId, nonce, expiresAt });
  const { error } = await supabase.from('agent_wallet_challenges').insert({
    business_id: businessId,
    address,
    nonce,
    message,
    expires_at: expiresAt,
  });
  if (error) return { ok: false, status: 503, error: 'Could not issue an ownership challenge' };
  return { ok: true, challenge: { address, businessId, nonce, message, expiresAt, kind } };
}

export type OwnershipCheck =
  | { ok: true; verified: boolean }
  | { ok: false; error: string; status: number };

/**
 * Enforce the ownership rule for a new agent wallet.
 *
 * For an address that can sign (EVM, Solana) a proof is required: the
 * challenge must exist for THIS business and THIS address, be unexpired and
 * unused, and carry a valid signature. It is consumed atomically, so two
 * concurrent creates cannot both spend one challenge. Returns `verified: true`
 * when a proof was checked, `verified: false` for a format that needs none.
 */
export async function requireOwnershipProof(
  supabase: SupabaseClient,
  businessId: string,
  address: string,
  proof: unknown,
  now: Date = new Date(),
): Promise<OwnershipCheck> {
  if (!ownershipProofKind(address)) return { ok: true, verified: false };

  const p = (proof && typeof proof === 'object' ? proof : {}) as { nonce?: unknown; signature?: unknown };
  if (typeof p.nonce !== 'string' || typeof p.signature !== 'string' || !p.nonce || !p.signature) {
    return {
      ok: false,
      status: 400,
      error:
        'ownershipProof {nonce, signature} is required: request a challenge for this address, ' +
        'sign its message with the wallet, and send the signature.',
    };
  }

  const { data: row, error } = await supabase
    .from('agent_wallet_challenges')
    .select('id, business_id, address, message, expires_at, used_at')
    .eq('nonce', p.nonce)
    .eq('business_id', businessId)
    .maybeSingle();
  if (error) return { ok: false, status: 503, error: 'Could not check the ownership proof' };

  const invalid = { ok: false as const, status: 400, error: 'Ownership proof is invalid, expired or already used.' };
  if (!row || row.address !== address || row.used_at) return invalid;
  if (new Date(row.expires_at).getTime() <= now.getTime()) return invalid;
  if (!verifyOwnershipSignature(address, row.message, p.signature)) return invalid;

  // Single use: only the update that flips used_at from null wins.
  const { data: consumed, error: consumeError } = await supabase
    .from('agent_wallet_challenges')
    .update({ used_at: now.toISOString() })
    .eq('id', row.id)
    .is('used_at', null)
    .select('id');
  if (consumeError) return { ok: false, status: 503, error: 'Could not check the ownership proof' };
  if (!consumed || consumed.length === 0) return invalid;

  return { ok: true, verified: true };
}
