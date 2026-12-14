/**
 * forwardTokenViaRelayer once funds may have moved: a failure after the first
 * transferFrom must surface as RelayerBroadcastError (with the confirmed legs)
 * so the caller never falls back and re-sends every leg. Every relayer
 * broadcast must also take its nonce from the shared per-relayer lane.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const hex = (bytes: number) =>
    Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
  return {
    transferFromCalls: [] as Array<{ to: string; amount: bigint; nonce?: number }>,
    permitNonces: [] as Array<number | undefined>,
    failOnLeg: 2,
    // Generated per run: a 20/32-byte hex literal reads as a credential to scanners.
    token: '0x' + hex(20),
    ownerKey: hex(32),
  };
});

vi.mock('./system-wallet', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./system-wallet')>();
  const { randomBytes } = await import('crypto');
  const key = randomBytes(32).toString('hex');
  return {
    ...actual,
    deriveGasRelayerWallet: vi.fn(() => ({
      address: '0x1111111111111111111111111111111111111111',
      privateKey: key,
    })),
  };
});

vi.mock('ethers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ethers')>();
  const real = actual.ethers;
  const TOKEN = real.getAddress(mocks.token);
  const domainHash = real.TypedDataEncoder.hashDomain({
    name: 'USD Coin',
    version: '2',
    chainId: 137n,
    verifyingContract: TOKEN,
  });
  class FakeContract {
    constructor(public target: string) {}
    connect() {
      return this;
    }
    async getAddress() {
      return this.target;
    }
    async name() {
      return 'USD Coin';
    }
    async version() {
      return '2';
    }
    async DOMAIN_SEPARATOR() {
      return domainHash;
    }
    async nonces() {
      return 0n;
    }
    async permit(...args: any[]) {
      mocks.permitNonces.push(args[7]?.nonce);
      return { hash: '0xpermit', wait: async () => ({ status: 1, gasUsed: 1n, gasPrice: 1n }) };
    }
    async transferFrom(_from: string, to: string, amount: bigint, opts: { nonce?: number }) {
      mocks.transferFromCalls.push({ to, amount, nonce: opts?.nonce });
      const leg = mocks.transferFromCalls.length;
      if (leg === mocks.failOnLeg) throw new Error('could not coalesce error (timeout)');
      return { hash: `0xleg${leg}`, wait: async () => ({ status: 1, gasUsed: 1n, gasPrice: 1n }) };
    }
  }
  const ethers = { ...real, Contract: FakeContract };
  return { ...actual, ethers, Contract: FakeContract };
});

import { forwardTokenViaRelayer, RelayerBroadcastError } from './evm-gas';
import { resetNonceLanes } from './nonce-lane';

const provider = {
  getNetwork: async () => ({ chainId: 137n }),
  getBalance: async () => 10n ** 20n,
  getFeeData: async () => ({ maxFeePerGas: 1n, gasPrice: 1n }),
  getTransactionCount: async () => 7,
} as any;

const owner = mocks.ownerKey;
const recipients = [
  { address: '0x' + '22'.repeat(20), amount: 95_000_000n },
  { address: '0x' + '33'.repeat(20), amount: 5_000_000n },
];

beforeEach(() => {
  mocks.transferFromCalls.length = 0;
  mocks.permitNonces.length = 0;
  mocks.failOnLeg = 2;
  resetNonceLanes();
});

describe('forwardTokenViaRelayer partial failure', () => {
  it('reports the confirmed legs instead of a plain error once leg 1 has gone out', async () => {
    const err = await forwardTokenViaRelayer({
      cryptocurrency: 'USDC_POL' as any,
      provider,
      ownerPrivateKey: owner,
      tokenAddress: mocks.token,
      recipients,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(RelayerBroadcastError);
    expect((err as RelayerBroadcastError).txHashes).toEqual(['0xleg1']);
    expect(mocks.transferFromCalls).toHaveLength(2);
  });

  it('takes every relayer nonce from the lane, in sequence', async () => {
    mocks.failOnLeg = 0;
    const result = await forwardTokenViaRelayer({
      cryptocurrency: 'USDC_POL' as any,
      provider,
      ownerPrivateKey: owner,
      tokenAddress: mocks.token,
      recipients,
    });

    expect(result?.txHashes).toEqual(['0xleg1', '0xleg2']);
    expect(mocks.permitNonces).toEqual([7]);
    expect(mocks.transferFromCalls.map((c) => c.nonce)).toEqual([8, 9]);
  });
});
