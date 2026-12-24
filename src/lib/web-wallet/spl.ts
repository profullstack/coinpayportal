/**
 * SPL token transfers for the web wallet (USDC and USDT on Solana).
 *
 * The server prepares the instructions and the wallet signs them as they are,
 * so both sides need the same answer to "which token account belongs to this
 * owner": the prepare step to build the transfer, the wallet SDK to check the
 * transfer pays the recipient before signing (verify-prepared.ts).
 */
import { PublicKey } from '@solana/web3.js';
import type { SOLInstruction } from './prepare-tx';

export const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';

/** Token instruction tags: Transfer and TransferChecked. */
const TRANSFER = 3;
const TRANSFER_CHECKED = 12;

/** The associated token account `owner` holds `mint` in. */
export function associatedTokenAccount(owner: string, mint: string): string {
  return PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), new PublicKey(SPL_TOKEN_PROGRAM).toBuffer(), new PublicKey(mint).toBuffer()],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM),
  )[0].toBase58();
}

/** A decimal amount ("5", "4.25") in token base units, without floating point. */
export function toBaseUnits(amount: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(amount.trim());
  if (!m) throw new Error(`invalid amount: ${amount}`);
  const frac = (m[2] ?? '').slice(0, decimals).padEnd(decimals, '0');
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac || '0');
}

/**
 * Pay `amount` of `mint` from `from` to `to`: create the recipient's token
 * account when it is missing (idempotent, paid by the sender) and transfer
 * with the mint and decimals checked, so a wrong mint or decimals fails on
 * chain instead of moving the wrong amount.
 */
export function splTransferInstructions(from: string, to: string, mint: string, amount: string, decimals: number): SOLInstruction[] {
  const source = associatedTokenAccount(from, mint);
  const destination = associatedTokenAccount(to, mint);
  const data = Buffer.alloc(10);
  data.writeUInt8(TRANSFER_CHECKED, 0);
  data.writeBigUInt64LE(toBaseUnits(amount, decimals), 1);
  data.writeUInt8(decimals, 9);
  return [
    {
      programId: ASSOCIATED_TOKEN_PROGRAM,
      keys: [
        { pubkey: from, isSigner: true, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: to, isSigner: false, isWritable: false },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
        { pubkey: SPL_TOKEN_PROGRAM, isSigner: false, isWritable: false },
      ],
      data: Buffer.from([1]).toString('base64'), // CreateIdempotent
    },
    {
      programId: SPL_TOKEN_PROGRAM,
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: from, isSigner: true, isWritable: false },
      ],
      data: data.toString('base64'),
    },
  ];
}

/**
 * Whether one of `instructions` moves `mint` into `recipient`'s token account.
 * Only a token-program transfer counts: an account merely named somewhere in
 * the transaction pays nobody.
 */
export function splPaysRecipient(instructions: SOLInstruction[], recipient: string, mint: string): boolean {
  let want: string;
  try {
    want = associatedTokenAccount(recipient, mint);
  } catch {
    return false;
  }
  return instructions.some((ix) => {
    if (ix?.programId !== SPL_TOKEN_PROGRAM || typeof ix.data !== 'string') return false;
    const tag = Buffer.from(ix.data, 'base64')[0];
    const dest = tag === TRANSFER ? ix.keys?.[1] : tag === TRANSFER_CHECKED ? ix.keys?.[2] : undefined;
    return dest?.pubkey === want;
  });
}
