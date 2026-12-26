/**
 * Akash (AKT): addresses, one-recipient transfers, and the REST reads the
 * wallet needs.
 *
 * A transfer is a Cosmos SDK bank MsgSend. Only that one message shape is ever
 * built, encoded by hand (protobuf, SIGN_MODE_DIRECT) from plain fields, so
 * the browser signs bytes it made itself and the server can rebuild the same
 * bytes to check what it is asked to broadcast. Checked byte for byte against
 * @cosmjs/proto-signing in index.test.ts.
 *
 * Amounts are BigInt uakt (1 AKT = 10^6 uakt). Anything finer than 6 decimals
 * is refused, never rounded: the network has no smaller unit.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bech32 } from '@scure/base';

export const AKASH_CHAIN_ID = 'akashnet-2';
export const AKT_DECIMALS = 6;
export const AKASH_EXPLORER_TX = 'https://www.mintscan.io/akash/tx/';
export const AKASH_COIN_TYPE = 118;
/** A bank send uses about 90k gas; the rest is headroom (a first-time recipient costs more). */
export const AKASH_GAS_LIMIT = 150_000n;
/** 0.025 uakt per gas, the network's usual minimum. */
export const AKASH_FEE_UAKT = 3_750n;
/** The most a client will ever sign as a fee, whatever the server says: 0.05 AKT. */
export const AKASH_MAX_FEE_UAKT = 50_000n;

export interface AkashUnsignedTx {
  type: 'akash';
  chain_id: string;
  account_number: string;
  sequence: string;
  from_address: string;
  to_address: string;
  amount_uakt: string;
  fee_uakt: string;
  gas_limit: string;
}

// ── Amounts ──

/** "1.5" AKT -> uakt, or null when it is not a positive amount of at most 6 decimals. */
export function parseAkt(value: string): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,6})0*)?$/.exec((value ?? '').trim());
  if (!m) return null;
  const uakt = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(AKT_DECIMALS, '0'));
  return uakt > 0n ? uakt : null;
}

export function uaktToAkt(uakt: bigint): string {
  const frac = (uakt % 1_000_000n).toString().padStart(AKT_DECIMALS, '0').replace(/0+$/, '');
  return `${uakt / 1_000_000n}${frac ? `.${frac}` : ''}`;
}

// ── Addresses ──

export function akashAddressFromPublicKey(publicKey: Uint8Array): string {
  if (publicKey.length !== 33) throw new Error('Akash public key must be 33 bytes, compressed');
  return bech32.encode('akash', bech32.toWords(ripemd160(sha256(publicKey))));
}

/** A valid akash1 account: checksum and length, not only the look of it. */
export function isValidAkashAddress(address: string): boolean {
  if (!/^akash1[02-9ac-hj-np-z]{38}$/.test(address ?? '')) return false;
  try {
    const d = bech32.decode(address as `${string}1${string}`);
    return d.prefix === 'akash' && bech32.fromWords(d.words).length === 20;
  } catch {
    return false;
  }
}

// ── Protobuf, just what a MsgSend needs ──

const utf8 = (s: string) => new TextEncoder().encode(s);
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
function varint(n: bigint): Uint8Array {
  const out: number[] = [];
  let v = n;
  while (v > 127n) {
    out.push(Number(v & 127n) | 128);
    v >>= 7n;
  }
  out.push(Number(v));
  return Uint8Array.from(out);
}
/** Length-delimited field. Empty values are left out, as proto3 does. */
const field = (no: number, v: Uint8Array | string): Uint8Array => {
  const b = typeof v === 'string' ? utf8(v) : v;
  return b.length ? concat(varint(BigInt((no << 3) | 2)), varint(BigInt(b.length)), b) : new Uint8Array();
};
const uint = (no: number, v: bigint): Uint8Array => (v === 0n ? new Uint8Array() : concat(varint(BigInt(no << 3)), varint(v)));
const coin = (uakt: bigint) => concat(field(1, 'uakt'), field(2, uakt.toString()));

/** One bank payout inside a transaction. */
export interface AkashSend {
  to: string;
  amountUakt: bigint;
}
/** Everything a signature covers except the sends themselves. */
interface AkashMeta {
  from: string;
  chainId: string;
  accountNumber: bigint;
  sequence: bigint;
  feeUakt: bigint;
  gasLimit: bigint;
}

/** Build the body and authInfo bytes for one or more bank sends from `from`. */
function buildParts(from: string, sends: AkashSend[], meta: AkashMeta, publicKey: Uint8Array): { body: Uint8Array; authInfo: Uint8Array } {
  const messages = sends.map((snd) => {
    const msg = concat(field(1, from), field(2, snd.to), field(3, coin(snd.amountUakt)));
    return field(1, concat(field(1, '/cosmos.bank.v1beta1.MsgSend'), field(2, msg)));
  });
  const body = concat(...messages);
  const pub = concat(field(1, '/cosmos.crypto.secp256k1.PubKey'), field(2, field(1, publicKey)));
  // ModeInfo { single { mode: SIGN_MODE_DIRECT (1) } }
  const signer = concat(field(1, pub), field(2, field(1, uint(1, 1n))), uint(3, meta.sequence));
  const authInfo = concat(field(1, signer), field(2, concat(field(1, coin(meta.feeUakt)), uint(2, meta.gasLimit))));
  return { body, authInfo };
}
const digestOf = (meta: AkashMeta, p: { body: Uint8Array; authInfo: Uint8Array }) =>
  sha256(concat(field(1, p.body), field(2, p.authInfo), field(3, meta.chainId), uint(4, meta.accountNumber)));

const metaOf = (tx: AkashUnsignedTx): AkashMeta => ({
  from: tx.from_address,
  chainId: tx.chain_id,
  accountNumber: BigInt(tx.account_number),
  sequence: BigInt(tx.sequence),
  feeUakt: BigInt(tx.fee_uakt),
  gasLimit: BigInt(tx.gas_limit),
});
const txParts = (tx: AkashUnsignedTx, publicKey: Uint8Array) =>
  buildParts(tx.from_address, [{ to: tx.to_address, amountUakt: BigInt(tx.amount_uakt) }], metaOf(tx), publicKey);
const digest = (tx: AkashUnsignedTx, p: { body: Uint8Array; authInfo: Uint8Array }) => digestOf(metaOf(tx), p);

/**
 * Sign `sends` from one key in a single transaction. Used server-side to
 * forward a payment (merchant + platform fee) atomically: both payouts settle
 * together or neither does. Returns the raw transaction, base64.
 */
export function signAkashSends(privateKey: Uint8Array, sends: AkashSend[], meta: AkashMeta): string {
  if (!sends.length) throw new Error('an Akash transaction needs at least one send');
  const publicKey = secp256k1.getPublicKey(privateKey, true);
  if (akashAddressFromPublicKey(publicKey) !== meta.from) throw new Error('This key does not own the sending address');
  const p = buildParts(meta.from, sends, meta, publicKey);
  const sig = secp256k1.sign(digestOf(meta, p), privateKey, { prehash: false, lowS: true });
  const raw = sig instanceof Uint8Array ? sig : (sig as unknown as { toCompactRawBytes(): Uint8Array }).toCompactRawBytes();
  return Buffer.from(concat(field(1, p.body), field(2, p.authInfo), field(3, raw))).toString('base64');
}
export type { AkashMeta };

const NUM = /^\d{1,20}$/;
/** Why a prepared transfer must not be signed or sent, or null when it is exactly what was asked for. */
export function akashTxProblem(tx: AkashUnsignedTx, want: { from: string; to: string; amountUakt: bigint }): string | null {
  if (!tx || tx.type !== 'akash') return 'not an Akash transfer';
  if (tx.chain_id !== AKASH_CHAIN_ID) return `wrong network ${tx.chain_id}`;
  for (const v of [tx.account_number, tx.sequence, tx.amount_uakt, tx.fee_uakt, tx.gas_limit]) if (!NUM.test(String(v))) return 'malformed number';
  if (tx.from_address !== want.from || !isValidAkashAddress(tx.from_address)) return 'sends from another address';
  if (tx.to_address !== want.to || !isValidAkashAddress(tx.to_address)) return 'pays another address';
  if (BigInt(tx.amount_uakt) !== want.amountUakt || want.amountUakt <= 0n) return 'sends another amount';
  if (BigInt(tx.fee_uakt) > AKASH_MAX_FEE_UAKT) return 'the fee is too high';
  return null;
}

/** Sign a prepared transfer. Returns the raw transaction, base64. The key must own `from_address`. */
export function signAkashTx(tx: AkashUnsignedTx, privateKey: Uint8Array): string {
  const publicKey = secp256k1.getPublicKey(privateKey, true);
  if (akashAddressFromPublicKey(publicKey) !== tx.from_address) throw new Error('This key does not own the sending address');
  const p = txParts(tx, publicKey);
  const sig = secp256k1.sign(digest(tx, p), privateKey, { prehash: false, lowS: true });
  const raw = sig instanceof Uint8Array ? sig : (sig as unknown as { toCompactRawBytes(): Uint8Array }).toCompactRawBytes();
  return Buffer.from(concat(field(1, p.body), field(2, p.authInfo), field(3, raw))).toString('base64');
}

/**
 * Whether signed bytes are exactly this prepared transfer, signed by its
 * sender. The transaction is rebuilt from the prepared fields and compared
 * whole, so nothing extra (a second message, a memo, another fee) can ride in.
 */
export function akashSignedTxMatches(signedBase64: string, tx: AkashUnsignedTx): boolean {
  let raw: Buffer;
  try {
    raw = Buffer.from(signedBase64, 'base64');
  } catch {
    return false;
  }
  // The key is the 33 bytes after its type name; the signature is the last 64.
  const at = raw.indexOf('/cosmos.crypto.secp256k1.PubKey');
  if (at < 0 || raw.length > 2_000) return false;
  const start = at + '/cosmos.crypto.secp256k1.PubKey'.length + 4;
  const publicKey = new Uint8Array(raw.subarray(start, start + 33));
  const sig = new Uint8Array(raw.subarray(raw.length - 64));
  try {
    if (akashAddressFromPublicKey(publicKey) !== tx.from_address) return false;
    const p = txParts(tx, publicKey);
    if (!raw.equals(Buffer.from(concat(field(1, p.body), field(2, p.authInfo), field(3, sig))))) return false;
    return secp256k1.verify(sig, digest(tx, p), publicKey, { prehash: false, lowS: true });
  } catch {
    return false;
  }
}

// ── Network ──

const restUrl = () => (process.env.AKASH_REST_URL || 'https://rest-akash.ecostake.com').replace(/\/$/, '');
async function rest(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${restUrl()}${path}`, { ...init, headers: { accept: 'application/json', ...init.headers }, signal: AbortSignal.timeout(12_000), cache: 'no-store' });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Spendable uakt. An account that never received anything holds 0. */
export async function getAkashBalance(address: string): Promise<bigint> {
  const { status, body } = await rest(`/cosmos/bank/v1beta1/spendable_balances/${address}/by_denom?denom=uakt`);
  const amount = body?.balance?.amount;
  if (status !== 200 || !NUM.test(String(amount))) throw new Error(`Akash balance unavailable (${status})`);
  return BigInt(amount);
}

/** The account's number and next sequence, or null when the network has not seen it yet. */
export async function getAkashAccount(address: string): Promise<{ accountNumber: string; sequence: string } | null> {
  const { status, body } = await rest(`/cosmos/auth/v1beta1/account_info/${address}`);
  if (status === 404 || body?.code === 5) return null;
  if (status !== 200 || !body?.info) throw new Error(`Akash account unavailable (${status})`);
  return { accountNumber: String(body.info.account_number ?? '0'), sequence: String(body.info.sequence ?? '0') };
}

export class AkashPrepareError extends Error {
  constructor(message: string, public code: string) {
    super(message);
  }
}

/** Build a transfer for the client to sign. */
export async function prepareAkashTx(from: string, to: string, amount: string): Promise<AkashUnsignedTx> {
  const uakt = parseAkt(amount);
  if (uakt === null) throw new AkashPrepareError('Enter an amount of AKT with at most 6 decimals', 'INVALID_AMOUNT');
  const [balance, account] = await Promise.all([getAkashBalance(from), getAkashAccount(from)]);
  if (!account || balance < uakt + AKASH_FEE_UAKT) {
    const most = balance > AKASH_FEE_UAKT ? balance - AKASH_FEE_UAKT : 0n;
    throw new AkashPrepareError(`Insufficient balance: at most ${uaktToAkt(most)} AKT can be sent after the ${uaktToAkt(AKASH_FEE_UAKT)} AKT network fee`, 'INSUFFICIENT_BALANCE');
  }
  return {
    type: 'akash',
    chain_id: AKASH_CHAIN_ID,
    account_number: account.accountNumber,
    sequence: account.sequence,
    from_address: from,
    to_address: to,
    amount_uakt: uakt.toString(),
    fee_uakt: AKASH_FEE_UAKT.toString(),
    gas_limit: AKASH_GAS_LIMIT.toString(),
  };
}

/** Hand signed bytes to the network. Returns the hash; throws the network's own reason. */
export async function broadcastAkashTx(signedBase64: string): Promise<string> {
  const { status, body } = await rest('/cosmos/tx/v1beta1/txs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tx_bytes: signedBase64, mode: 'BROADCAST_MODE_SYNC' }) });
  const r = body?.tx_response;
  if (!r?.txhash || Number(r.code) !== 0) throw new Error(`Akash refused the transfer: ${String(r?.raw_log ?? body?.message ?? status).slice(0, 200)}`);
  return String(r.txhash);
}

export interface AkashTransfer {
  txHash: string;
  from: string;
  to: string;
  amountUakt: bigint;
  feeUakt: bigint;
  height: number;
  timestamp: string;
  failed: boolean;
}

/** The plain AKT sends in one transaction that touch `address`, added up. */
export function readAkashTransfer(tx: any, r: any, address: string): AkashTransfer | null {
  const sends = ((tx?.body?.messages ?? []) as any[]).filter((m) => m?.['@type'] === '/cosmos.bank.v1beta1.MsgSend' && (m.from_address === address || m.to_address === address));
  let total = 0n;
  for (const m of sends) for (const c of m.amount ?? []) if (c?.denom === 'uakt' && NUM.test(c.amount)) total += BigInt(c.amount);
  if (!sends.length || total === 0n || !r?.txhash) return null;
  const fee = (tx?.auth_info?.fee?.amount ?? []).find((c: any) => c?.denom === 'uakt')?.amount;
  return { txHash: String(r.txhash), from: sends[0].from_address, to: sends[0].to_address, amountUakt: total, feeUakt: NUM.test(String(fee)) ? BigInt(fee) : 0n, height: Number(r.height) || 0, timestamp: String(r.timestamp ?? ''), failed: Number(r.code) !== 0 };
}

/** Recent plain transfers in and out of an address, newest first. */
export async function getAkashHistory(address: string, limit = 25): Promise<AkashTransfer[]> {
  if (!isValidAkashAddress(address)) return [];
  const seen = new Map<string, AkashTransfer>();
  for (const event of ['transfer.recipient', 'transfer.sender']) {
    const { status, body } = await rest(`/cosmos/tx/v1beta1/txs?query=${encodeURIComponent(`${event}='${address}'`)}&order_by=ORDER_BY_DESC&limit=${limit}`);
    if (status !== 200) throw new Error(`Akash history unavailable (${status})`);
    (body?.tx_responses ?? []).forEach((r: any, i: number) => {
      const t = readAkashTransfer(body.txs?.[i], r, address);
      if (t && !t.failed) seen.set(t.txHash, t);
    });
  }
  return [...seen.values()].sort((a, b) => b.height - a.height);
}

/** Whether a broadcast transfer is in a block, and whether it worked. Null when not seen yet. */
export async function getAkashTxStatus(hash: string): Promise<{ height: number; timestamp: string; failed: boolean } | null> {
  if (!/^[0-9A-Fa-f]{64}$/.test(hash)) return null;
  const { status, body } = await rest(`/cosmos/tx/v1beta1/txs/${hash}`);
  const r = body?.tx_response;
  return status === 200 && r?.height ? { height: Number(r.height), timestamp: String(r.timestamp ?? ''), failed: Number(r.code) !== 0 } : null;
}
