import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NanoProvider, getProvider, getRpcUrl, nanoAmountToRaw } from './providers';

const ADDRESS = 'nano_1pu7p5n3ghq1i1p4rhmek41f5add1uh34xpb94nkbxe8g4a6x1p69emk8y1d';
const RPC = 'https://nano-node.test/rpc';

const originalFetch = global.fetch;
const mockFetch = vi.fn();

function reply(json: unknown) {
  return { ok: true, status: 200, json: async () => json };
}

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('NanoProvider', () => {
  it('is what getProvider returns for NANO, on NANO_RPC_URL', () => {
    expect(getProvider('NANO', RPC)).toBeInstanceOf(NanoProvider);
    expect(getRpcUrl('NANO')).toBe(process.env.NANO_RPC_URL || 'https://rpc.nano.to');
  });

  it('getBalance returns confirmed balance + confirmed receivable, exactly', async () => {
    mockFetch.mockResolvedValueOnce(
      reply({
        balance: '9',
        confirmed_balance: '1000000000000000000000000000001', // 1 XNO + 1 raw
        confirmed_receivable: '2500000000000000000000000000000', // 2.5 XNO
        confirmed_frontier: 'A'.repeat(64),
        confirmed_height: '2',
      }),
    );

    const balance = await new NanoProvider(RPC).getBalance(ADDRESS);

    // 30 decimals survive: no float in the path.
    expect(balance).toBe('3.500000000000000000000000000001');
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(RPC);
    expect(JSON.parse(init.body as string)).toMatchObject({ action: 'account_info', account: ADDRESS, receivable: 'true' });
  });

  it('getTransaction reports a confirmed block as 1 confirmation', async () => {
    const hash = 'C'.repeat(64);
    mockFetch.mockResolvedValueOnce(
      reply({
        block_account: ADDRESS,
        amount: '1500000000000000000000000000000',
        confirmed: 'true',
        subtype: 'send',
        height: '7',
        local_timestamp: '1735000000',
        contents: { link_as_account: 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3' },
      }),
    );

    const tx = await new NanoProvider(RPC).getTransaction(hash.toLowerCase());

    expect(tx).toMatchObject({ hash, from: ADDRESS, value: '1.5', confirmations: 1, status: 'confirmed', blockNumber: 7 });
    expect(new NanoProvider(RPC).getRequiredConfirmations()).toBe(1);
  });

  it('getTransaction reports an unconfirmed block as pending', async () => {
    mockFetch.mockResolvedValueOnce(reply({ block_account: ADDRESS, amount: '1', confirmed: 'false', subtype: 'receive' }));
    const tx = await new NanoProvider(RPC).getTransaction('D'.repeat(64));
    expect(tx.confirmations).toBe(0);
    expect(tx.status).toBe('pending');
  });

  it('sendTransaction refuses a key that does not own the sending address', async () => {
    await expect(
      new NanoProvider(RPC).sendTransaction(ADDRESS, ADDRESS, '1', '11'.repeat(32)),
    ).rejects.toThrow('does not match');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('nanoAmountToRaw', () => {
  it('converts decimal strings exactly', () => {
    expect(nanoAmountToRaw('1')).toBe(10n ** 30n);
    expect(nanoAmountToRaw('0.000001')).toBe(10n ** 24n);
    expect(nanoAmountToRaw('123.456789012345678901234567890123')).toBe(123456789012345678901234567890123n);
  });

  it('accepts exponent form (String of a tiny number)', () => {
    expect(nanoAmountToRaw(String(1e-7))).toBe(10n ** 23n);
    expect(nanoAmountToRaw('2.5e-31')).toBe(0n); // below one raw truncates
    expect(nanoAmountToRaw('1.5e+3')).toBe(1500n * 10n ** 30n);
  });

  it('rejects garbage', () => {
    expect(() => nanoAmountToRaw('-1')).toThrow();
    expect(() => nanoAmountToRaw('abc')).toThrow();
  });
});
