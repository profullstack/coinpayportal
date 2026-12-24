import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
const sendNano = vi.fn();
const receiveAllNano = vi.fn();
const getNanoAccountState = vi.fn();

vi.mock('@/lib/nano', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/nano')>();
  return {
    ...actual,
    sendNano: (...args: unknown[]) => sendNano(...args),
    receiveAllNano: (...args: unknown[]) => receiveAllNano(...args),
    getNanoAccountState: (...args: unknown[]) => getNanoAccountState(...args),
  };
});

import { forwardNanoSplit, splitNanoRaw } from './nano-forwarding';

const KEY = '22'.repeat(32);
const MERCHANT = 'nano_1pu7p5n3ghq1i1p4rhmek41f5add1uh34xpb94nkbxe8g4a6x1p69emk8y1d';
const PLATFORM = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
const XNO = 10n ** 30n;

describe('splitNanoRaw', () => {
  it('splits exactly, fee rounded down, remainder to the merchant', () => {
    const total = 10n * XNO + 7n;
    const { merchantRaw, feeRaw } = splitNanoRaw(total, 0.01);
    expect(feeRaw).toBe(XNO / 10n); // 1% of 10 XNO (the 7 raw fee share rounds away)
    expect(merchantRaw + feeRaw).toBe(total);
  });

  it('handles the 0.5% paid tier', () => {
    const { merchantRaw, feeRaw } = splitNanoRaw(200n * XNO, 0.005);
    expect(feeRaw).toBe(XNO);
    expect(merchantRaw).toBe(199n * XNO);
  });

  it('rejects a nonsense fee rate', () => {
    expect(() => splitNanoRaw(XNO, 1.5)).toThrow();
    expect(() => splitNanoRaw(XNO, Number.NaN)).toThrow();
  });
});

describe('forwardNanoSplit', () => {
  beforeEach(() => {
    calls.length = 0;
    sendNano.mockReset();
    receiveAllNano.mockReset();
    getNanoAccountState.mockReset();
  });

  it('pockets receivables, then sends merchant and platform one after the other', async () => {
    const total = 5n * XNO + 3n;
    receiveAllNano.mockImplementation(async () => {
      calls.push('receive');
      return ['R'.repeat(64)];
    });
    getNanoAccountState.mockResolvedValue({ opened: true, balanceRaw: total, receivableRaw: 0n });
    let inFlight = 0;
    sendNano.mockImplementation(async (_key: Uint8Array, dest: string, amount: bigint) => {
      inFlight++;
      // A second send starting before the first resolves would fork the account.
      expect(inFlight).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      calls.push(`send:${dest === MERCHANT ? 'merchant' : 'platform'}:${amount}`);
      return dest === MERCHANT ? 'M'.repeat(64) : 'P'.repeat(64);
    });

    const result = await forwardNanoSplit(KEY, MERCHANT, PLATFORM, 0.01);

    const fee = total / 100n;
    expect(calls).toEqual(['receive', `send:merchant:${total - fee}`, `send:platform:${fee}`]);
    expect(result.merchantRaw + result.feeRaw).toBe(total);
    expect(result.merchantTxHash).toBe('M'.repeat(64));
    expect(result.platformTxHash).toBe('P'.repeat(64));
  });

  it('skips the platform leg when the fee rounds to zero raw', async () => {
    receiveAllNano.mockResolvedValue([]);
    getNanoAccountState.mockResolvedValue({ opened: true, balanceRaw: 50n, receivableRaw: 0n });
    sendNano.mockResolvedValue('M'.repeat(64));

    const result = await forwardNanoSplit(KEY, MERCHANT, PLATFORM, 0.01);

    expect(sendNano).toHaveBeenCalledTimes(1);
    expect(result.feeRaw).toBe(0n);
    expect(result.platformTxHash).toBe(result.merchantTxHash);
  });

  it('refuses an empty address without sending', async () => {
    receiveAllNano.mockResolvedValue([]);
    getNanoAccountState.mockResolvedValue({ opened: false, balanceRaw: 0n, receivableRaw: 0n });
    await expect(forwardNanoSplit(KEY, MERCHANT, PLATFORM, 0.01)).rejects.toThrow('no spendable balance');
    expect(sendNano).not.toHaveBeenCalled();
  });
});
