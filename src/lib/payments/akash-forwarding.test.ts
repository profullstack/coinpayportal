import { describe, expect, it } from 'vitest';
import { splitAkashUakt } from './akash-forwarding';
import { signAkashSends, akashAddressFromPublicKey, AKASH_CHAIN_ID, AKASH_FEE_UAKT, AKASH_GAS_LIMIT } from '@/lib/akash';
import { deriveKeyForChain } from '@/lib/web-wallet/keys';
import { secp256k1 } from '@noble/curves/secp256k1';
import { hexToBytes } from '@noble/hashes/utils.js';

const PHRASE = 'abandon '.repeat(11) + 'about';
const MERCHANT = 'akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63';

describe('Akash fee split', () => {
  it('fee rounds down to the uakt; the remainder goes to the merchant', () => {
    expect(splitAkashUakt(1_000_000n, 0.01)).toEqual({ merchantUakt: 990_000n, feeUakt: 10_000n });
    // 333 * 1% = 3.33 -> 3 to platform, 330 to merchant
    expect(splitAkashUakt(333n, 0.01)).toEqual({ merchantUakt: 330n, feeUakt: 3n });
    expect(splitAkashUakt(1n, 0.01)).toEqual({ merchantUakt: 1n, feeUakt: 0n });
    expect(splitAkashUakt(1_000n, 0)).toEqual({ merchantUakt: 1_000n, feeUakt: 0n });
    for (const bad of [1, -0.1, NaN]) expect(() => splitAkashUakt(100n, bad)).toThrow();
  });
  it('merchant + fee always equal the spendable total', () => {
    for (const [total, pct] of [[1_234_567n, 0.025], [9n, 0.05], [10_000_000n, 0.01]] as [bigint, number][]) {
      const { merchantUakt, feeUakt } = splitAkashUakt(total, pct);
      expect(merchantUakt + feeUakt).toBe(total);
    }
  });
});

describe('Akash multi-send signing', () => {
  it('signs a two-payout transaction the key owns, and refuses one it does not', async () => {
    const k = await deriveKeyForChain(PHRASE, 'AKT', 0);
    const key = hexToBytes(k.privateKey);
    const from = akashAddressFromPublicKey(secp256k1.getPublicKey(key, true));
    expect(from).toBe(k.address);
    const meta = { from, chainId: AKASH_CHAIN_ID, accountNumber: 5n, sequence: 2n, feeUakt: AKASH_FEE_UAKT, gasLimit: AKASH_GAS_LIMIT };
    const sends = [{ to: MERCHANT, amountUakt: 990_000n }, { to: from, amountUakt: 10_000n }];
    const signed = signAkashSends(key, sends, meta);
    expect(typeof signed).toBe('string');
    expect(Buffer.from(signed, 'base64').length).toBeGreaterThan(100);
    // Two MsgSend in the body.
    expect(Buffer.from(signed, 'base64').toString('latin1').split('/cosmos.bank.v1beta1.MsgSend').length - 1).toBe(2);
    const other = hexToBytes((await deriveKeyForChain(PHRASE, 'AKT', 1)).privateKey);
    expect(() => signAkashSends(other, sends, meta)).toThrow(/does not own/);
    expect(() => signAkashSends(key, [], meta)).toThrow(/at least one/);
  });
});
