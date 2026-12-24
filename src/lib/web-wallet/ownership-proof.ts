/**
 * Wallet ownership proofs for other apps (/web-wallet/prove).
 *
 * An app sends the addresses it wants proven. The app never supplies the text that gets signed: it is built here,
 * from a fixed template that names the app, so a request can never be a sign-in challenge or a transaction.
 * Keys are derived and used in the browser. Only signatures leave it.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { deriveKeyForChain } from './keys';

export type ProofChain = 'bitcoin' | 'ethereum' | 'solana';
const COIN = { bitcoin: 'BTC', ethereum: 'ETH', solana: 'SOL' } as const;
/** Receive addresses checked per chain. Most wallets only ever use the first. */
const INDEXES = 5;
const MAX_ADDRESSES = 50;

export interface ProofRequest {
  clientId: string;
  /** What the proof is for inside the app, shown to the user and signed. */
  account: string;
  code: string;
  expires: number;
  addresses: { chain: ProofChain; address: string }[];
}
export interface OwnershipProof { chain: ProofChain; address: string; signature: string }

export const encodePayload = (value: unknown): string =>
  btoa(unescape(encodeURIComponent(JSON.stringify(value)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const decodePayload = (text: string): unknown =>
  JSON.parse(decodeURIComponent(escape(atob(text.replace(/-/g, '+').replace(/_/g, '/')))));

/** Strictly parse the request in the page's fragment. Anything unexpected is refused. */
export function parseProofRequest(fragment: string, now = Date.now()): ProofRequest {
  const bad = (why: string) => new Error(why);
  let r: Record<string, unknown>;
  try { r = decodePayload(fragment.replace(/^#/, '')) as Record<string, unknown>; } catch { throw bad('This request is not valid. Start again from the app.'); }
  const text = (v: unknown, re: RegExp) => typeof v === 'string' && re.test(v);
  if (!r || r.v !== 1 || !text(r.client_id, /^cp_[0-9a-f]{8,64}$/) || !text(r.account, /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/) || !text(r.code, /^[0-9a-f]{16,64}$/)) {
    throw bad('This request is not valid. Start again from the app.');
  }
  const expires = Number(r.expires);
  if (!Number.isSafeInteger(expires) || expires <= now) throw bad('This request has expired. Start again from the app.');
  if (expires > now + 2 * 3600e3) throw bad('This request is not valid. Start again from the app.');
  if (!Array.isArray(r.addresses) || r.addresses.length < 1 || r.addresses.length > MAX_ADDRESSES) throw bad('This request lists no addresses.');
  const addresses = r.addresses.map((a: Record<string, unknown>) => {
    if (!a || !Object.prototype.hasOwnProperty.call(COIN, String(a.chain)) || !text(a.address, /^[a-zA-Z0-9]{25,90}$/)) throw bad('This request lists an address that is not valid.');
    return { chain: a.chain as ProofChain, address: a.address as string };
  });
  return { clientId: r.client_id as string, account: r.account as string, code: r.code as string, expires, addresses };
}

/** The exact text that is signed. Relying apps rebuild it, so changing it breaks them. */
export function proofMessage(p: { app: string; account: string; chain: ProofChain; address: string; code: string; expires: number }): string {
  return [
    'CoinPay wallet ownership proof', '',
    `App: ${p.app}`, `Account: ${p.account}`, `Chain: ${p.chain}`, `Address: ${p.address}`, `Code: ${p.code}`,
    `Valid until: ${new Date(p.expires).toISOString()}`, '',
    'This proves you control the address. It moves no money and approves nothing.',
  ].join('\n');
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const concat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const fromHex = (h: string) => Uint8Array.from(h.replace(/^0x/, '').match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** r || s and the recovery bit for a digest that is already hashed. */
function recoverable(digest: Uint8Array, key: Uint8Array): { rs: Uint8Array; bit: number } {
  const s = secp256k1.sign(digest, key, { prehash: false, format: 'recovered' });
  return { bit: s[0], rs: s.slice(1) };
}

export function signProof(chain: ProofChain, message: string, privateKeyHex: string): string {
  const key = fromHex(privateKeyHex), m = utf8(message);
  if (chain === 'solana') return '0x' + toHex(ed25519.sign(m, key.slice(0, 32)));
  if (chain === 'ethereum') {
    const { rs, bit } = recoverable(keccak_256(concat(utf8(`\x19Ethereum Signed Message:\n${m.length}`), m)), key);
    return '0x' + toHex(concat(rs, Uint8Array.of(27 + bit)));
  }
  const size = m.length < 253 ? Uint8Array.of(m.length) : Uint8Array.of(253, m.length & 255, m.length >> 8);
  const { rs, bit } = recoverable(sha256(sha256(concat(Uint8Array.of(24), utf8('Bitcoin Signed Message:\n'), size, m))), key);
  return btoa(String.fromCharCode(31 + bit, ...rs)); // 31..34: a compressed key
}

const same = (chain: ProofChain, a: string, b: string) => chain === 'ethereum' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Sign for every requested address this wallet holds, and report the ones it does not. */
export async function proveAddresses(mnemonic: string, request: ProofRequest, app: string): Promise<{ proofs: OwnershipProof[]; missing: ProofRequest['addresses'] }> {
  const proofs: OwnershipProof[] = [], missing: ProofRequest['addresses'] = [], keys = new Map<string, { address: string; privateKey: string }>();
  for (const a of request.addresses) {
    let hit: { address: string; privateKey: string } | undefined;
    for (let i = 0; i < INDEXES && !hit; i++) {
      const id = `${a.chain}:${i}`;
      if (!keys.has(id)) { const k = await deriveKeyForChain(mnemonic, COIN[a.chain], i); keys.set(id, { address: k.address, privateKey: k.privateKey }); }
      const k = keys.get(id)!;
      if (same(a.chain, k.address, a.address)) hit = k;
    }
    if (!hit) { missing.push(a); continue; }
    proofs.push({ chain: a.chain, address: a.address, signature: signProof(a.chain, proofMessage({ app, ...request, chain: a.chain, address: a.address }), hit.privateKey) });
  }
  return { proofs, missing };
}
