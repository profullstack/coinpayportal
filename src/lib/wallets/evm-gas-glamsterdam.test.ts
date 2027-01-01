/**
 * Gas limits after Ethereum's Glamsterdam upgrade (EIP-8037 / EIP-2780,
 * targeted for 2027-01-26). A first permit from a payment address writes two
 * new storage slots (~269,000 gas) and a transferFrom to a holder with no
 * balance one (~170,000); the old fixed 100,000 / 120,000 would be mined,
 * charged and reverted. Polygon and Base keep their limits.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const hex = (bytes: number) =>
    Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
  return {
    chainId: 1n,
    permitLimits: [] as bigint[],
    transferLimits: [] as bigint[],
    permitEstimate: null as null | (() => Promise<bigint>),
    transferEstimate: null as null | (() => Promise<bigint>),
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
  class FakeContract {
    permit: any;
    transferFrom: any;
    constructor(public target: string) {
      const permit = async (...args: any[]) => {
        mocks.permitLimits.push(args[7]?.gasLimit);
        return { hash: '0xpermit', wait: async () => ({ status: 1, gasUsed: 1n, gasPrice: 1n }) };
      };
      (permit as any).estimateGas = () =>
        mocks.permitEstimate ? mocks.permitEstimate() : Promise.reject(new Error('no estimate'));
      const transferFrom = async (_f: string, _t: string, _a: bigint, opts: { gasLimit: bigint }) => {
        mocks.transferLimits.push(opts.gasLimit);
        return { hash: `0xleg${mocks.transferLimits.length}`, wait: async () => ({ status: 1, gasUsed: 1n, gasPrice: 1n }) };
      };
      (transferFrom as any).estimateGas = () =>
        mocks.transferEstimate ? mocks.transferEstimate() : Promise.reject(new Error('no estimate'));
      this.permit = permit;
      this.transferFrom = transferFrom;
    }
    connect() { return this; }
    async getAddress() { return this.target; }
    async name() { return 'USD Coin'; }
    async version() { return '2'; }
    async DOMAIN_SEPARATOR() {
      return real.TypedDataEncoder.hashDomain({
        name: 'USD Coin', version: '2', chainId: mocks.chainId, verifyingContract: real.getAddress(mocks.token),
      });
    }
    async nonces() { return 0n; }
  }
  const ethers = { ...real, Contract: FakeContract };
  return { ...actual, ethers, Contract: FakeContract };
});

import {
  forwardTokenViaRelayer,
  legGasLimit,
  newAccountTransferGas,
  RelayerUnderfundedError,
  tokenGasLimits,
  MAX_TOKEN_GAS_LIMIT,
} from './evm-gas';
import { relayerWarnBelowWei, sweepCostWei } from './relayer-health';
import { resetNonceLanes } from './nonce-lane';
import { transferWithAuthorizationGasLimit } from '@/lib/x402/settle-v2';

const GWEI = 1_000_000_000n;
const providerWith = (balance: bigint) =>
  ({
    getNetwork: async () => ({ chainId: mocks.chainId }),
    getBalance: async () => balance,
    getFeeData: async () => ({ maxFeePerGas: GWEI, gasPrice: GWEI }),
    getTransactionCount: async () => 0,
  }) as any;
const recipient = [{ address: '0x' + '22'.repeat(20), amount: 5_000_000n }];
const forward = (balance: bigint) =>
  forwardTokenViaRelayer({
    cryptocurrency: (mocks.chainId === 1n ? 'USDC_ETH' : 'USDC_POL') as any,
    provider: providerWith(balance),
    ownerPrivateKey: mocks.ownerKey,
    tokenAddress: mocks.token,
    recipients: recipient,
  });

beforeEach(() => {
  mocks.chainId = 1n;
  mocks.permitLimits.length = 0;
  mocks.transferLimits.length = 0;
  mocks.permitEstimate = null;
  mocks.transferEstimate = null;
  resetNonceLanes();
});

describe('tokenGasLimits', () => {
  it('raises permit and transfer on Ethereum and its testnets', () => {
    for (const id of [1n, 11_155_111n, 560_048n]) {
      expect(tokenGasLimits(id)).toEqual({ permit: 320_000n, transfer: 200_000n });
    }
    expect(newAccountTransferGas(1n)).toBe(204_600n);
  });

  it('keeps Polygon and Base where they were', () => {
    expect(tokenGasLimits(137n)).toEqual({ permit: 100_000n, transfer: 120_000n });
    expect(tokenGasLimits(8453)).toEqual({ permit: 100_000n, transfer: 120_000n });
    expect(newAccountTransferGas(8453n)).toBe(21_000n);
  });
});

describe('legGasLimit', () => {
  it('falls back to the fixed limit when the estimate fails', async () => {
    expect(await legGasLimit(() => Promise.reject(new Error('rpc')), 200_000n)).toBe(200_000n);
  });
  it('never goes below the fixed limit', async () => {
    expect(await legGasLimit(async () => 50_000n, 200_000n)).toBe(200_000n);
  });
  it('adds 25% to an estimate above it, up to the cap', async () => {
    expect(await legGasLimit(async () => 240_000n, 120_000n)).toBe(300_000n);
    expect(await legGasLimit(async () => 5_000_000n, 120_000n)).toBe(MAX_TOKEN_GAS_LIMIT);
  });
});

describe('forwardTokenViaRelayer on Ethereum', () => {
  it('checks the float against 520,000 gas for one recipient', async () => {
    const err = await forward(519_999n * GWEI).catch((e) => e);
    expect(err).toBeInstanceOf(RelayerUnderfundedError);
    expect((err as RelayerUnderfundedError).neededWei).toBe(520_000n * GWEI);
    expect(mocks.permitLimits).toHaveLength(0);
  });

  it('sends the permit and transferFrom with the new limits', async () => {
    await forward(10n ** 18n);
    expect(mocks.permitLimits).toEqual([320_000n]);
    expect(mocks.transferLimits).toEqual([200_000n]);
  });

  it('follows an estimate above the fixed limit', async () => {
    mocks.permitEstimate = async () => 300_000n;
    mocks.transferEstimate = async () => 180_000n;
    await forward(10n ** 18n);
    expect(mocks.permitLimits).toEqual([375_000n]);
    expect(mocks.transferLimits).toEqual([225_000n]);
  });
});

describe('forwardTokenViaRelayer on Polygon', () => {
  it('keeps 100,000 + 120,000', async () => {
    mocks.chainId = 137n;
    const err = await forward(219_999n * GWEI).catch((e) => e);
    expect((err as RelayerUnderfundedError).neededWei).toBe(220_000n * GWEI);
    await forward(10n ** 18n);
    expect(mocks.permitLimits).toEqual([100_000n]);
    expect(mocks.transferLimits).toEqual([120_000n]);
  });
});

describe('relayer float warning', () => {
  it('prices an Ethereum sweep at 720,000 gas, Polygon at 340,000', () => {
    expect(sweepCostWei(GWEI, 1n)).toBe(720_000n * GWEI);
    expect(sweepCostWei(GWEI, 137n)).toBe(340_000n * GWEI);
    const fee = { gasPrice: 2n * GWEI, maxFeePerGas: 2n * GWEI };
    expect(relayerWarnBelowWei(fee, 1n)).toBe(720_000n * 3n * GWEI * 10n);
  });
});

describe('x402 transferWithAuthorization', () => {
  it('gets room for two new slots on Ethereum only', () => {
    expect(transferWithAuthorizationGasLimit(1)).toBe(320_000n);
    expect(transferWithAuthorizationGasLimit(8453)).toBe(150_000n);
    expect(transferWithAuthorizationGasLimit(137)).toBe(150_000n);
  });
});
