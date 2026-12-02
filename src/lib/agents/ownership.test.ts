/**
 * Ownership proofs for agent wallets (security disclosure 2026-12-02, finding 3).
 * Real keys: EVM signatures are EIP-191 via ethers, Solana ones ed25519 via nacl.
 */
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import {
  issueOwnershipChallenge,
  ownershipProofKind,
  requireOwnershipProof,
  verifyOwnershipSignature,
} from './ownership';

const BIZ = '22222222-2222-4222-8222-222222222222';
const OTHER_BIZ = '33333333-3333-4333-8333-333333333333';
const evm = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const sol = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
const solAddress = bs58.encode(sol.publicKey);

/** In-memory agent_wallet_challenges with just the calls ownership.ts makes. */
function fakeChallenges() {
  const rows: Record<string, any>[] = [];
  const client = {
    from(table: string) {
      if (table !== 'agent_wallet_challenges') throw new Error(table);
      return {
        insert: async (row: Record<string, unknown>) => {
          rows.push({ id: `c${rows.length + 1}`, used_at: null, ...row });
          return { error: null };
        },
        select: () => {
          const f: Record<string, unknown> = {};
          const chain: any = {
            eq: (c: string, v: unknown) => ((f[c] = v), chain),
            maybeSingle: async () => ({
              data: rows.find((r) => Object.entries(f).every(([c, v]) => r[c] === v)) ?? null,
              error: null,
            }),
          };
          return chain;
        },
        update: (values: Record<string, unknown>) => {
          const f: Record<string, unknown> = {};
          let nullCol: string | null = null;
          const chain: any = {
            eq: (c: string, v: unknown) => ((f[c] = v), chain),
            is: (c: string) => ((nullCol = c), chain),
            select: async () => {
              const hit = rows.filter(
                (r) => Object.entries(f).every(([c, v]) => r[c] === v) && (!nullCol || r[nullCol] == null),
              );
              hit.forEach((r) => Object.assign(r, values));
              return { data: hit.map((r) => ({ id: r.id })), error: null };
            },
          };
          return chain;
        },
      };
    },
  };
  return { client: client as unknown as SupabaseClient, rows };
}

async function proveEvm(supabase: SupabaseClient, business = BIZ, address = evm.address) {
  const issued = await issueOwnershipChallenge(supabase, business, address);
  if (!issued.ok) throw new Error(issued.error);
  return { nonce: issued.challenge.nonce, signature: await evm.signMessage(issued.challenge.message), challenge: issued.challenge };
}

describe('ownershipProofKind', () => {
  it('knows which addresses can sign', () => {
    expect(ownershipProofKind(evm.address)).toBe('evm');
    expect(ownershipProofKind(solAddress)).toBe('solana');
    expect(ownershipProofKind('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh')).toBeNull();
    expect(ownershipProofKind('rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh')).toBeNull();
  });
});

describe('requireOwnershipProof', () => {
  it('accepts an EIP-191 signature by the address over its challenge, once', async () => {
    const { client } = fakeChallenges();
    const proof = await proveEvm(client);
    const address = evm.address.toLowerCase();
    expect(proof.challenge.message).toContain(BIZ);
    expect(proof.challenge.message).toContain(address);

    expect(await requireOwnershipProof(client, BIZ, address, proof)).toEqual({ ok: true, verified: true });
    // Single use.
    expect((await requireOwnershipProof(client, BIZ, address, proof)).ok).toBe(false);
  });

  it('refuses registration without a proof (the squatting case)', async () => {
    const { client } = fakeChallenges();
    const result = await requireOwnershipProof(client, BIZ, evm.address.toLowerCase(), undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(400);
  });

  it('refuses a signature from a different key', async () => {
    const { client } = fakeChallenges();
    const issued = await issueOwnershipChallenge(client, BIZ, evm.address);
    if (!issued.ok) throw new Error();
    const imposter = ethers.Wallet.createRandom();
    const result = await requireOwnershipProof(client, BIZ, evm.address.toLowerCase(), {
      nonce: issued.challenge.nonce,
      signature: await imposter.signMessage(issued.challenge.message),
    });
    expect(result.ok).toBe(false);
  });

  it('refuses a challenge issued to another business', async () => {
    const { client } = fakeChallenges();
    const proof = await proveEvm(client, OTHER_BIZ);
    expect((await requireOwnershipProof(client, BIZ, evm.address.toLowerCase(), proof)).ok).toBe(false);
  });

  it('refuses a challenge issued for another address', async () => {
    const { client } = fakeChallenges();
    const proof = await proveEvm(client);
    expect((await requireOwnershipProof(client, BIZ, '0x' + '12'.repeat(20), proof)).ok).toBe(false);
  });

  it('refuses an expired challenge', async () => {
    const { client } = fakeChallenges();
    const proof = await proveEvm(client);
    const later = new Date(Date.now() + 11 * 60 * 1000);
    expect((await requireOwnershipProof(client, BIZ, evm.address.toLowerCase(), proof, later)).ok).toBe(false);
  });

  it('accepts an ed25519 signature for a Solana address (base58 or base64)', async () => {
    const { client } = fakeChallenges();
    for (const encode of [bs58.encode, (b: Uint8Array) => Buffer.from(b).toString('base64')]) {
      const issued = await issueOwnershipChallenge(client, BIZ, solAddress);
      if (!issued.ok) throw new Error(issued.error);
      const sig = nacl.sign.detached(new TextEncoder().encode(issued.challenge.message), sol.secretKey);
      expect(
        await requireOwnershipProof(client, BIZ, solAddress, { nonce: issued.challenge.nonce, signature: encode(sig) }),
      ).toEqual({ ok: true, verified: true });
    }
  });

  it('needs no proof for a format that cannot sign one', async () => {
    const { client } = fakeChallenges();
    expect(await requireOwnershipProof(client, BIZ, 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh', undefined)).toEqual({
      ok: true,
      verified: false,
    });
  });
});

describe('verifyOwnershipSignature', () => {
  it('never throws on junk', () => {
    expect(verifyOwnershipSignature(evm.address, 'm', '0xdeadbeef')).toBe(false);
    expect(verifyOwnershipSignature(solAddress, 'm', 'not-a-signature')).toBe(false);
    expect(verifyOwnershipSignature('whatever', 'm', 'x')).toBe(false);
  });
});
