/**
 * settleExactEvmV2 decides what code our gas relayer executes and pays for.
 * Security disclosure 2026-12-02, finding 2: it must refuse any contract that
 * is not canonical USDC for the chain before touching the relayer or an RPC,
 * and must not broadcast a transfer the token would revert.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetGasRelayer = vi.hoisted(() => vi.fn());
vi.mock('@/lib/wallets/evm-gas', () => ({ getGasRelayer: mockGetGasRelayer }));

const mockWithRelayerNonce = vi.hoisted(() => vi.fn());
vi.mock('@/lib/wallets/nonce-lane', () => ({ withRelayerNonce: mockWithRelayerNonce }));

const contractCalls = vi.hoisted(() => ({
  addresses: [] as string[],
  staticCall: vi.fn(),
  send: vi.fn(),
  authorizationState: vi.fn(),
}));
vi.mock('ethers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ethers')>();
  class FakeContract {
    transferWithAuthorization: any;
    authorizationState = contractCalls.authorizationState;
    constructor(address: string) {
      contractCalls.addresses.push(address);
      const send = (...args: unknown[]) => contractCalls.send(...args);
      (send as any).staticCall = contractCalls.staticCall;
      this.transferWithAuthorization = send;
    }
  }
  class FakeProvider {
    getFeeData = async () => ({ maxFeePerGas: 1n, gasPrice: 1n });
  }
  return { ...actual, ethers: { ...actual.ethers, Contract: FakeContract, JsonRpcProvider: FakeProvider } };
});

import { settleExactEvmV2, SettleV2Error } from './settle-v2';

const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const authorization = {
  from: '0x' + '11'.repeat(20),
  to: '0x' + '22'.repeat(20),
  value: '1000000',
  validAfter: '0',
  validBefore: '9999999999',
  nonce: '0x' + '33'.repeat(32),
};
const signature = '0x' + '44'.repeat(32) + '55'.repeat(32) + '1b';

beforeEach(() => {
  vi.clearAllMocks();
  contractCalls.addresses.length = 0;
  mockGetGasRelayer.mockResolvedValue({ address: '0xrelayer', balance: 10n ** 18n, wallet: {} });
  contractCalls.authorizationState.mockResolvedValue(false);
  contractCalls.staticCall.mockResolvedValue(undefined);
  mockWithRelayerNonce.mockImplementation(async (_k: string, _p: unknown, _a: string, fn: (n: number) => unknown) => fn(7));
  contractCalls.send.mockResolvedValue({ hash: '0xtx', wait: async () => ({ status: 1 }) });
});

describe('settleExactEvmV2', () => {
  it('refuses a non-USDC contract before loading the relayer or calling any contract', async () => {
    const err = await settleExactEvmV2({ network: 'eip155:8453', asset: '0x' + 'ab'.repeat(20), authorization, signature }).catch((e) => e);

    expect(err).toBeInstanceOf(SettleV2Error);
    expect(err.broadcast).toBe(false);
    expect(err.message).toMatch(/not a supported x402 v2 settlement asset/i);
    expect(mockGetGasRelayer).not.toHaveBeenCalled();
    expect(contractCalls.addresses).toHaveLength(0);
    expect(contractCalls.send).not.toHaveBeenCalled();
  });

  it('refuses canonical USDC of another chain', async () => {
    const err = await settleExactEvmV2({ network: 'eip155:137', asset: USDC_BASE, authorization, signature }).catch((e) => e);
    expect(err).toBeInstanceOf(SettleV2Error);
    expect(mockGetGasRelayer).not.toHaveBeenCalled();
  });

  it('does not broadcast a transfer the simulation says would revert', async () => {
    contractCalls.staticCall.mockRejectedValue(new Error('FiatTokenV2: invalid signature'));
    const err = await settleExactEvmV2({ network: 'eip155:8453', asset: USDC_BASE, authorization, signature }).catch((e) => e);

    expect(err).toBeInstanceOf(SettleV2Error);
    expect(err.broadcast).toBe(false);
    expect(contractCalls.send).not.toHaveBeenCalled();
  });

  it('settles canonical USDC through the relayer, calling only that contract', async () => {
    const result = await settleExactEvmV2({ network: 'eip155:8453', asset: USDC_BASE.toLowerCase(), authorization, signature });
    expect(result.txHash).toBe('0xtx');
    expect(contractCalls.addresses).toEqual([USDC_BASE]);
    expect(contractCalls.send).toHaveBeenCalledTimes(1);
  });

  it('marks a failure after sending as possibly broadcast', async () => {
    contractCalls.send.mockResolvedValue({ hash: '0xtx', wait: async () => { throw new Error('timeout'); } });
    const err = await settleExactEvmV2({ network: 'eip155:8453', asset: USDC_BASE, authorization, signature }).catch((e) => e);
    expect(err).toBeInstanceOf(SettleV2Error);
    expect(err.broadcast).toBe(true);
  });
});
