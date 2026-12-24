/**
 * Nano (XNO) primitives shared by the web-wallet, merchant payments and the
 * SDK-facing API: keys, addresses, state blocks, signing, proof-of-work and a
 * small node RPC client.
 *
 * Nano is unlike every other chain here in three ways that matter to callers:
 *
 *  1. Signatures are Ed25519 with **blake2b-512** in place of sha512. The stock
 *     `ed25519` from @noble/curves is wrong for Nano (and swapping its hash
 *     would break Solana), so this module builds its own signer.
 *  2. An incoming payment is only "receivable" until the receiving account
 *     publishes a receive block. Balance must count receivables, and an
 *     account must receive them before it can spend them.
 *  3. Every block carries a small proof-of-work. It is computed by a node or
 *     work server (`work_generate`), never in the browser.
 *
 * Address encoding/validation lives in `src/lib/x402/nano.ts` and is
 * re-exported here so there is one implementation.
 */

import { eddsa } from '@noble/curves/abstract/edwards.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import {
  RAW_PER_XNO,
  isValidNanoAddress,
  nanoAddressFromPublicKey,
  nanoPublicKeyFromAddress,
  normalizeNanoAddress,
  normalizeNanoBlockHash,
  parseNanoRaw,
} from '@/lib/x402/nano';

export {
  RAW_PER_XNO,
  isValidNanoAddress,
  nanoAddressFromPublicKey,
  nanoPublicKeyFromAddress,
  normalizeNanoAddress,
  normalizeNanoBlockHash,
  parseNanoRaw,
};

/** XNO has 30 decimal places (1 XNO = 10^30 raw). */
export const NANO_DECIMALS = 30;

/** SLIP-44 coin type for Nano; wallets derive `m/44'/165'/i'`. */
export const NANO_COIN_TYPE = 165;

/**
 * Representative for an account that has none yet. Representatives only vote;
 * they never hold funds. Set NANO_REPRESENTATIVE to an online principal rep;
 * without it an account represents itself, which is valid but casts no
 * useful vote weight.
 */
export function nanoRepresentativeFor(account: string): string {
  const configured = process.env.NANO_REPRESENTATIVE;
  if (configured && isValidNanoAddress(normalizeNanoAddress(configured))) return normalizeNanoAddress(configured);
  return normalizeNanoAddress(account);
}

/** Work thresholds (epoch v2): sends/changes are harder than receives/opens. */
export const WORK_THRESHOLD_SEND = 0xfffffff800000000n;
export const WORK_THRESHOLD_RECEIVE = 0xfffffe0000000000n;

const ZERO32 = '0'.repeat(64);

// ──────────────────────────────────────────────
// Bytes helpers
// ──────────────────────────────────────────────

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2) throw new Error('Invalid hex');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s.toUpperCase();
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function u128ToBytes(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 128n) throw new Error('Nano balance out of range');
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

// ──────────────────────────────────────────────
// Ed25519-blake2b
// ──────────────────────────────────────────────

function adjustScalarBytes(bytes: Uint8Array): Uint8Array {
  bytes[0] &= 248;
  bytes[31] &= 127;
  bytes[31] |= 64;
  return bytes;
}

const blake2b512 = Object.assign((msg: Uint8Array) => blake2b(msg, { dkLen: 64 }), {
  outputLen: 64,
  blockLen: 128,
  create: () => blake2b.create({ dkLen: 64 }),
});

/** Ed25519 with blake2b-512 — the curve Nano actually signs with. */
export const nanoEd25519 = eddsa(ed25519.Point, blake2b512 as any, {
  adjustScalarBytes,
  zip215: false,
});

/** Public key (32 bytes) for a 32-byte Nano private key. */
export function nanoPublicKey(privateKey: Uint8Array): Uint8Array {
  if (privateKey.length !== 32) throw new Error('Nano private key must be 32 bytes');
  return nanoEd25519.getPublicKey(privateKey);
}

export function nanoAddressFromPrivateKey(privateKey: Uint8Array): string {
  return nanoAddressFromPublicKey(nanoPublicKey(privateKey));
}

/** Sign a 32-byte block hash. Returns the 64-byte signature as uppercase hex. */
export function signNanoBlockHash(hashHex: string, privateKey: Uint8Array): string {
  const hash = hexToBytes(hashHex);
  if (hash.length !== 32) throw new Error('Nano block hash must be 32 bytes');
  return bytesToHex(nanoEd25519.sign(hash, privateKey));
}

export function verifyNanoSignature(hashHex: string, signatureHex: string, account: string): boolean {
  const pub = nanoPublicKeyFromAddress(normalizeNanoAddress(account));
  if (!pub) return false;
  try {
    return nanoEd25519.verify(hexToBytes(signatureHex), hexToBytes(hashHex), pub);
  } catch {
    return false;
  }
}

// ──────────────────────────────────────────────
// Key derivation (BIP39 seed -> SLIP-10 m/44'/165'/i')
// ──────────────────────────────────────────────

/** SLIP-10 ed25519 derivation over a fully hardened path. */
export function slip10Ed25519(seed: Uint8Array, path: string): Uint8Array {
  let I = hmac(sha512, new TextEncoder().encode('ed25519 seed'), seed);
  let key = I.slice(0, 32);
  let chainCode = I.slice(32);
  for (const segment of path.split('/').slice(1)) {
    if (!segment.endsWith("'")) throw new Error('Ed25519 only supports hardened derivation');
    const idx = Number.parseInt(segment.slice(0, -1), 10);
    if (!Number.isInteger(idx) || idx < 0 || idx >= 0x80000000) throw new Error(`Bad path segment ${segment}`);
    const data = new Uint8Array(37);
    data.set(key, 1);
    new DataView(data.buffer).setUint32(33, idx + 0x80000000, false);
    I = hmac(sha512, chainCode, data);
    key = I.slice(0, 32);
    chainCode = I.slice(32);
  }
  return key;
}

export function nanoDerivationPath(index: number): string {
  return `m/44'/${NANO_COIN_TYPE}'/${index}'`;
}

export interface NanoKeyPair {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  address: string;
  path: string;
}

/** Derive account `index` from a BIP39 seed (64 bytes from mnemonicToSeed). */
export function deriveNanoKeyPair(seed: Uint8Array, index: number): NanoKeyPair {
  const path = nanoDerivationPath(index);
  const privateKey = slip10Ed25519(seed, path);
  const publicKey = nanoPublicKey(privateKey);
  return { privateKey, publicKey, address: nanoAddressFromPublicKey(publicKey), path };
}

// ──────────────────────────────────────────────
// State blocks
// ──────────────────────────────────────────────

export interface NanoStateBlock {
  type: 'state';
  account: string;
  previous: string; // 64 hex, zeros for an open block
  representative: string;
  balance: string; // raw, decimal string — the balance AFTER this block
  link: string; // 64 hex: destination pubkey (send) or source block hash (receive)
  signature?: string;
  work?: string;
}

function accountKeyBytes(address: string, what: string): Uint8Array {
  const pub = nanoPublicKeyFromAddress(normalizeNanoAddress(address));
  if (!pub) throw new Error(`Invalid Nano ${what} address`);
  return pub;
}

/** blake2b-256 over the state block preamble and fields. */
export function hashNanoStateBlock(block: Omit<NanoStateBlock, 'signature' | 'work' | 'type'>): string {
  const preamble = new Uint8Array(32);
  preamble[31] = 6;
  const previous = hexToBytes(block.previous || ZERO32);
  const link = hexToBytes(block.link);
  if (previous.length !== 32 || link.length !== 32) throw new Error('previous and link must be 32 bytes');
  const balance = parseNanoRaw(block.balance);
  if (balance === null) throw new Error('Invalid Nano balance');
  return bytesToHex(
    blake2b(
      concat(
        preamble,
        accountKeyBytes(block.account, 'account'),
        previous,
        accountKeyBytes(block.representative, 'representative'),
        u128ToBytes(balance),
        link,
      ),
      { dkLen: 32 },
    ),
  );
}

/** The value proof-of-work is computed over: `previous`, or the account key for an open block. */
export function nanoWorkRoot(block: Pick<NanoStateBlock, 'account' | 'previous'>): string {
  const isOpen = !block.previous || /^0+$/.test(block.previous);
  return isOpen ? bytesToHex(accountKeyBytes(block.account, 'account')) : block.previous.toUpperCase();
}

/** Difficulty of `work` (16 hex) against `root` (64 hex). */
export function nanoWorkValue(workHex: string, rootHex: string): bigint {
  const work = hexToBytes(workHex.padStart(16, '0'));
  const nonceLE = work.slice().reverse();
  const out = blake2b(concat(nonceLE, hexToBytes(rootHex)), { dkLen: 8 });
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(out[i]);
  return v;
}

export function isValidNanoWork(workHex: string, rootHex: string, threshold: bigint): boolean {
  try {
    return nanoWorkValue(workHex, rootHex) >= threshold;
  } catch {
    return false;
  }
}

export interface BuildSendParams {
  account: string;
  previous: string;
  representative: string;
  currentBalanceRaw: bigint;
  destination: string;
  amountRaw: bigint;
}

/** Unsigned send block. Throws on overspend. */
export function buildNanoSendBlock(p: BuildSendParams): NanoStateBlock {
  if (p.amountRaw <= 0n) throw new Error('Send amount must be positive');
  if (p.amountRaw > p.currentBalanceRaw) throw new Error('Insufficient Nano balance');
  if (!p.previous || /^0+$/.test(p.previous)) throw new Error('An unopened account cannot send');
  return {
    type: 'state',
    account: normalizeNanoAddress(p.account),
    previous: p.previous.toUpperCase(),
    representative: normalizeNanoAddress(p.representative),
    balance: (p.currentBalanceRaw - p.amountRaw).toString(),
    link: bytesToHex(accountKeyBytes(p.destination, 'destination')),
  };
}

export interface BuildReceiveParams {
  account: string;
  previous: string | null; // null / zeros for an open block
  representative: string;
  currentBalanceRaw: bigint;
  sourceHash: string;
  amountRaw: bigint;
}

/** Unsigned receive (or open) block pocketing one receivable send. */
export function buildNanoReceiveBlock(p: BuildReceiveParams): NanoStateBlock {
  const source = normalizeNanoBlockHash(p.sourceHash);
  if (!source) throw new Error('Invalid source block hash');
  if (p.amountRaw <= 0n) throw new Error('Receive amount must be positive');
  return {
    type: 'state',
    account: normalizeNanoAddress(p.account),
    previous: (p.previous || ZERO32).toUpperCase(),
    representative: normalizeNanoAddress(p.representative),
    balance: (p.currentBalanceRaw + p.amountRaw).toString(),
    link: source,
  };
}

export function signNanoBlock(block: NanoStateBlock, privateKey: Uint8Array): NanoStateBlock {
  const expected = nanoAddressFromPrivateKey(privateKey);
  if (normalizeNanoAddress(block.account) !== expected) {
    throw new Error('Private key does not belong to the block account');
  }
  return { ...block, signature: signNanoBlockHash(hashNanoStateBlock(block), privateKey) };
}

// ──────────────────────────────────────────────
// Amounts
// ──────────────────────────────────────────────

/** "1.5" XNO -> raw. Rejects more than 30 decimals. */
export function xnoToRaw(xno: string | number): bigint {
  const s = typeof xno === 'number' ? xno.toFixed(NANO_DECIMALS).replace(/0+$/, '').replace(/\.$/, '') : xno.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid XNO amount: ${xno}`);
  const [whole, frac = ''] = s.split('.');
  if (frac.length > NANO_DECIMALS) throw new Error('XNO has at most 30 decimals');
  return BigInt(whole) * RAW_PER_XNO + BigInt(frac.padEnd(NANO_DECIMALS, '0') || '0');
}

/** raw -> decimal XNO string without trailing zeros. */
export function rawToXno(raw: bigint | string): string {
  const v = typeof raw === 'bigint' ? raw : BigInt(raw);
  const whole = v / RAW_PER_XNO;
  const frac = (v % RAW_PER_XNO).toString().padStart(NANO_DECIMALS, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** raw -> JS number of XNO (display only; loses precision past ~15 digits). */
export function rawToXnoNumber(raw: bigint | string): number {
  return Number(rawToXno(raw));
}

// ──────────────────────────────────────────────
// Node RPC
// ──────────────────────────────────────────────

export type NanoRpcCall = (body: Record<string, unknown>) => Promise<any>;

export function nanoRpcUrl(): string | null {
  return process.env.NANO_RPC_URL || null;
}

/**
 * JSON-RPC client for the node in `NANO_RPC_URL` (or `url`). Work generation
 * goes to `NANO_WORK_URL` when set (a dedicated work server or a node with
 * work enabled), else to the same node.
 */
export function createNanoRpc(url: string | null = nanoRpcUrl()): NanoRpcCall {
  return async (body) => {
    const target =
      body.action === 'work_generate' ? process.env.NANO_WORK_URL || url : url;
    if (!target) throw new Error('Nano RPC not configured (NANO_RPC_URL)');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (process.env.NANO_RPC_KEY) headers.Authorization = process.env.NANO_RPC_KEY;
    const res = await fetch(target, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(process.env.NANO_RPC_TIMEOUT_MS) || 15000),
    });
    if (!res.ok) throw new Error(`Nano node returned HTTP ${res.status}`);
    const json = await res.json();
    if (json && typeof json === 'object' && json.error && body.action !== 'account_info') {
      throw new Error(`Nano node: ${json.error}`);
    }
    return json;
  };
}

export interface NanoAccountState {
  opened: boolean;
  frontier: string | null;
  representative: string | null;
  balanceRaw: bigint;
  receivableRaw: bigint;
  blockCount: number;
}

export async function getNanoAccountState(address: string, rpc: NanoRpcCall = createNanoRpc()): Promise<NanoAccountState> {
  const account = normalizeNanoAddress(address);
  const info = await rpc({ action: 'account_info', account, representative: 'true', receivable: 'true', include_confirmed: 'true' });
  if (info?.error) {
    if (/not found/i.test(String(info.error))) {
      const recv = await getNanoReceivable(account, rpc);
      return {
        opened: false,
        frontier: null,
        representative: null,
        balanceRaw: 0n,
        receivableRaw: recv.reduce((n, r) => n + r.amountRaw, 0n),
        blockCount: 0,
      };
    }
    throw new Error(`Nano node: ${info.error}`);
  }
  // Prefer confirmed figures: an unconfirmed frontier can still be rolled back.
  const balance = parseNanoRaw(info.confirmed_balance ?? info.balance) ?? 0n;
  const receivable = parseNanoRaw(info.confirmed_receivable ?? info.receivable ?? info.pending) ?? 0n;
  return {
    opened: true,
    frontier: String(info.confirmed_frontier ?? info.frontier).toUpperCase(),
    representative: info.representative ? normalizeNanoAddress(info.representative) : null,
    balanceRaw: balance,
    receivableRaw: receivable,
    blockCount: Number(info.confirmed_height ?? info.block_count ?? 0),
  };
}

export interface NanoReceivable {
  hash: string;
  amountRaw: bigint;
  source: string | null;
}

export async function getNanoReceivable(address: string, rpc: NanoRpcCall = createNanoRpc(), count = 50): Promise<NanoReceivable[]> {
  const res = await rpc({
    action: 'receivable',
    account: normalizeNanoAddress(address),
    count: String(count),
    source: 'true',
    include_only_confirmed: 'true',
    sorting: 'true',
  });
  const blocks = res?.blocks;
  if (!blocks || typeof blocks !== 'object' || Array.isArray(blocks)) return [];
  return Object.entries(blocks).map(([hash, v]: [string, any]) => ({
    hash: hash.toUpperCase(),
    amountRaw: parseNanoRaw(typeof v === 'object' ? v.amount : v) ?? 0n,
    source: typeof v === 'object' && v.source ? String(v.source) : null,
  }));
}

/**
 * Ask the node / work server for work on `root`, then check it locally.
 *
 * Work is ~2^23 hashes at the receive threshold and ~2^29 at the send
 * threshold: far too slow for JS on a request path, and most public nodes
 * refuse `work_generate`. Deploys set NANO_WORK_URL to a work server.
 */
export async function generateNanoWork(root: string, threshold: bigint, rpc: NanoRpcCall = createNanoRpc()): Promise<string> {
  const res = await rpc({ action: 'work_generate', hash: root, difficulty: threshold.toString(16) });
  const work = String(res?.work ?? '');
  if (!/^[0-9a-fA-F]{16}$/.test(work) || !isValidNanoWork(work, root, threshold)) {
    throw new Error('Nano work server returned invalid work');
  }
  return work.toLowerCase();
}

/** Produces valid work for `root` at `threshold` (default: the node's work_generate). */
export type NanoWorkSource = (root: string, threshold: bigint) => Promise<string>;

/** Publish a signed block. Returns its hash. */
export async function publishNanoBlock(
  block: NanoStateBlock,
  subtype: 'send' | 'receive' | 'open' | 'change',
  rpc: NanoRpcCall = createNanoRpc(),
): Promise<string> {
  if (!block.signature || !block.work) throw new Error('Block must be signed and have work');
  const res = await rpc({ action: 'process', json_block: 'true', subtype, block });
  const hash = normalizeNanoBlockHash(res?.hash);
  if (!hash) throw new Error(`Nano node did not accept the block: ${res?.error ?? 'no hash'}`);
  return hash;
}

export interface NanoHistoryEntry {
  hash: string;
  type: 'send' | 'receive';
  account: string; // counterparty
  amountRaw: bigint;
  timestamp: number | null; // seconds
  height: number;
  confirmed: boolean;
}

export async function getNanoHistory(address: string, rpc: NanoRpcCall = createNanoRpc(), count = 50): Promise<NanoHistoryEntry[]> {
  const res = await rpc({ action: 'account_history', account: normalizeNanoAddress(address), count: String(count) });
  const list = Array.isArray(res?.history) ? res.history : [];
  return list
    .filter((h: any) => h.type === 'send' || h.type === 'receive')
    .map((h: any) => ({
      hash: String(h.hash).toUpperCase(),
      type: h.type,
      account: String(h.account ?? ''),
      amountRaw: parseNanoRaw(h.amount) ?? 0n,
      timestamp: h.local_timestamp ? Number(h.local_timestamp) : null,
      height: Number(h.height ?? 0),
      confirmed: h.confirmed === undefined ? true : h.confirmed === 'true' || h.confirmed === true,
    }));
}

// ──────────────────────────────────────────────
// Server-side account operations (custodial system wallets only)
// ──────────────────────────────────────────────

/**
 * Pocket every confirmed receivable for an account we hold the key of.
 * Returns the hashes of the receive blocks published. Used by merchant-payment
 * forwarding before it sends: on Nano, received-but-unpocketed funds cannot be
 * spent.
 */
export async function receiveAllNano(
  privateKey: Uint8Array,
  opts: { rpc?: NanoRpcCall; representative?: string; max?: number; work?: NanoWorkSource } = {},
): Promise<string[]> {
  const rpc = opts.rpc ?? createNanoRpc();
  const work = opts.work ?? ((root, threshold) => generateNanoWork(root, threshold, rpc));
  const account = nanoAddressFromPrivateKey(privateKey);
  const pending = await getNanoReceivable(account, rpc, opts.max ?? 50);
  const published: string[] = [];
  let state = await getNanoAccountState(account, rpc);
  for (const r of pending) {
    if (r.amountRaw <= 0n) continue;
    const representative = state.representative || opts.representative || nanoRepresentativeFor(account);
    const block = buildNanoReceiveBlock({
      account,
      previous: state.opened ? state.frontier : null,
      representative,
      currentBalanceRaw: state.balanceRaw,
      sourceHash: r.hash,
      amountRaw: r.amountRaw,
    });
    const signed = { ...signNanoBlock(block, privateKey), work: await work(nanoWorkRoot(block), WORK_THRESHOLD_RECEIVE) };
    const hash = await publishNanoBlock(signed, state.opened ? 'receive' : 'open', rpc);
    published.push(hash);
    state = {
      ...state,
      opened: true,
      frontier: hash,
      representative,
      balanceRaw: state.balanceRaw + r.amountRaw,
      receivableRaw: state.receivableRaw - r.amountRaw,
    };
  }
  return published;
}

/**
 * Send `amountRaw` from an account we hold the key of. Receives pending funds
 * first. The frontier is read immediately before signing; Nano blocks chain on
 * `previous`, so two concurrent sends from one account fork and one is lost —
 * callers must serialise sends per account.
 */
export async function sendNano(
  privateKey: Uint8Array,
  destination: string,
  amountRaw: bigint,
  opts: { rpc?: NanoRpcCall; work?: NanoWorkSource } = {},
): Promise<string> {
  const rpc = opts.rpc ?? createNanoRpc();
  const work = opts.work ?? ((root, threshold) => generateNanoWork(root, threshold, rpc));
  if (!isValidNanoAddress(normalizeNanoAddress(destination))) throw new Error('Invalid Nano destination');
  await receiveAllNano(privateKey, { rpc, work });
  const account = nanoAddressFromPrivateKey(privateKey);
  const state = await getNanoAccountState(account, rpc);
  if (!state.opened || !state.frontier) throw new Error('Nano account has no funds');
  const block = buildNanoSendBlock({
    account,
    previous: state.frontier,
    representative: state.representative || nanoRepresentativeFor(account),
    currentBalanceRaw: state.balanceRaw,
    destination,
    amountRaw,
  });
  return publishNanoBlock(
    { ...signNanoBlock(block, privateKey), work: await work(nanoWorkRoot(block), WORK_THRESHOLD_SEND) },
    'send',
    rpc,
  );
}
