/**
 * Forward an Akash (AKT) payment address: merchant share and platform fee in
 * ONE transaction with two bank sends. Cosmos lets several MsgSend ride in a
 * single signed transaction, so unlike Nano there is no sequential-send risk:
 * both payouts land in the same block or neither does, and the one network fee
 * is paid once.
 *
 * All amounts are BigInt uakt (1 AKT = 10^6 uakt). The fee rounds down to the
 * uakt, so any remainder goes to the merchant.
 */
import { hexToBytes } from '@noble/hashes/utils.js';
import {
  AKASH_CHAIN_ID,
  AKASH_FEE_UAKT,
  AKASH_GAS_LIMIT,
  akashAddressFromPublicKey,
  broadcastAkashTx,
  getAkashAccount,
  getAkashBalance,
  signAkashSends,
  type AkashSend,
} from '@/lib/akash';
import { secp256k1 } from '@noble/curves/secp256k1';

const PPM = 1_000_000n;

export interface AkashSplitResult {
  txHash: string;
  totalUakt: bigint;
  merchantUakt: bigint;
  feeUakt: bigint;
  networkFeeUakt: bigint;
}

/** Split `spendableUakt` by `feePercentage` (0.01 = 1%); the fee rounds down. */
export function splitAkashUakt(spendableUakt: bigint, feePercentage: number): { merchantUakt: bigint; feeUakt: bigint } {
  if (!Number.isFinite(feePercentage) || feePercentage < 0 || feePercentage >= 1) {
    throw new Error(`Invalid fee percentage: ${feePercentage}`);
  }
  const feePpm = BigInt(Math.round(feePercentage * 1_000_000));
  const feeUakt = (spendableUakt * feePpm) / PPM;
  return { merchantUakt: spendableUakt - feeUakt, feeUakt };
}

export async function forwardAkashSplit(
  privateKeyHex: string,
  merchantAddress: string,
  platformAddress: string,
  feePercentage: number,
): Promise<AkashSplitResult> {
  const key = hexToBytes(privateKeyHex.replace(/^0x/, ''));
  if (key.length !== 32) throw new Error('Akash private key must be 32 bytes');
  const from = akashAddressFromPublicKey(secp256k1.getPublicKey(key, true));

  const [balance, account] = await Promise.all([getAkashBalance(from), getAkashAccount(from)]);
  if (!account) throw new Error('Akash payment address has never been funded');
  const networkFeeUakt = AKASH_FEE_UAKT;
  const spendable = balance - networkFeeUakt;
  if (spendable <= 0n) throw new Error('Akash payment address holds less than the network fee');

  const { merchantUakt, feeUakt } = splitAkashUakt(spendable, feePercentage);
  // A fee that rounds to zero (a dust payment) becomes a single send; Akash
  // rejects a zero-amount coin.
  const sends: AkashSend[] = [{ to: merchantAddress, amountUakt: merchantUakt }];
  if (feeUakt > 0n) sends.push({ to: platformAddress, amountUakt: feeUakt });

  const signed = signAkashSends(key, sends, {
    from,
    chainId: AKASH_CHAIN_ID,
    accountNumber: BigInt(account.accountNumber),
    sequence: BigInt(account.sequence),
    feeUakt: networkFeeUakt,
    gasLimit: AKASH_GAS_LIMIT,
  });
  const txHash = await broadcastAkashTx(signed);
  return { txHash, totalUakt: balance, merchantUakt, feeUakt, networkFeeUakt };
}
