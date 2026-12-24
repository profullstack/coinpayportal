/**
 * Forward a Nano (XNO) payment address: merchant share, then platform fee.
 *
 * Done in raw (BigInt) rather than through the generic float split, so the
 * two legs add up to exactly what the address holds: no dust left behind and
 * no second send failing for one raw too many.
 *
 * The two sends are strictly sequential. Nano blocks chain on the account's
 * frontier, so a second send started before the first is published would fork
 * the account and one of the two would be lost.
 */

import {
  getNanoAccountState,
  hexToBytes,
  nanoAddressFromPrivateKey,
  receiveAllNano,
  sendNano,
  type NanoRpcCall,
  type NanoWorkSource,
} from '@/lib/nano';

const PPM = 1_000_000n;

export interface NanoSplitResult {
  merchantTxHash: string;
  platformTxHash: string;
  totalRaw: bigint;
  merchantRaw: bigint;
  feeRaw: bigint;
}

/**
 * Split `totalRaw` by `feePercentage` (0.01 = 1%). The fee rounds down to the
 * raw, so any remainder goes to the merchant.
 */
export function splitNanoRaw(totalRaw: bigint, feePercentage: number): { merchantRaw: bigint; feeRaw: bigint } {
  if (!Number.isFinite(feePercentage) || feePercentage < 0 || feePercentage >= 1) {
    throw new Error(`Invalid fee percentage: ${feePercentage}`);
  }
  const feePpm = BigInt(Math.round(feePercentage * 1_000_000));
  const feeRaw = (totalRaw * feePpm) / PPM;
  return { merchantRaw: totalRaw - feeRaw, feeRaw };
}

export async function forwardNanoSplit(
  privateKeyHex: string,
  merchantAddress: string,
  platformAddress: string,
  feePercentage: number,
  opts: { rpc?: NanoRpcCall; work?: NanoWorkSource } = {},
): Promise<NanoSplitResult> {
  const keyHex = privateKeyHex.startsWith('0x') ? privateKeyHex.slice(2) : privateKeyHex;
  const key = hexToBytes(keyHex);
  if (key.length !== 32) throw new Error('Nano private key must be 32 bytes');

  // Pocket everything first, so the balance read below is what can be spent.
  await receiveAllNano(key, opts);
  const state = await getNanoAccountState(nanoAddressFromPrivateKey(key), opts.rpc);
  const totalRaw = state.balanceRaw;
  if (totalRaw <= 0n) throw new Error('Nano payment address holds no spendable balance');

  const { merchantRaw, feeRaw } = splitNanoRaw(totalRaw, feePercentage);

  // Sequential on purpose: see the module comment.
  const merchantTxHash = await sendNano(key, merchantAddress, merchantRaw, opts);
  // A fee that rounds to zero raw (a dust-sized payment) has no block to
  // publish; Nano rejects a zero-amount send.
  const platformTxHash = feeRaw > 0n ? await sendNano(key, platformAddress, feeRaw, opts) : merchantTxHash;

  return { merchantTxHash, platformTxHash, totalRaw, merchantRaw, feeRaw };
}
