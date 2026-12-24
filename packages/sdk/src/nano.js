/**
 * Nano (XNO) primitives for the CoinPay SDK: addresses, SLIP-10 key
 * derivation, Ed25519-blake2b signing and state-block hashing.
 *
 * Nano differs from every other chain in this package in ways that matter:
 *
 *  1. Signatures are Ed25519 with **blake2b-512** in place of sha512. The
 *     stock `ed25519` export of @noble/curves is wrong for Nano (and changing
 *     its hash would break Solana), so this module builds its own signer from
 *     the curve's point arithmetic.
 *  2. Keys derive over SLIP-10 ed25519 on the fully hardened path
 *     `m/44'/165'/i'` (three levels, unlike Solana's four).
 *  3. Amounts are integers in raw: 1 XNO = 10^30 raw. They never pass through
 *     a JS number.
 *
 * Written against @noble/curves 1.9.x and @noble/hashes 1.8.x (the versions
 * this package pins). The app server's TypeScript implementation runs the 2.x
 * majors; both reproduce the nanocurrency-web 1.4.3 test vectors.
 */

import { eddsa } from '@noble/curves/abstract/edwards.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';

/** XNO has 30 decimal places. */
export const NANO_DECIMALS = 30;

/** Raw units per XNO. */
export const RAW_PER_XNO = 10n ** 30n;

/** SLIP-44 coin type for Nano. */
export const NANO_COIN_TYPE = 165;

const ZERO32 = '0'.repeat(64);
const ALPHABET = '13456789abcdefghijkmnopqrstuwxyz';
const ADDRESS_RE = /^(nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/;
const BLOCK_HASH_RE = /^[0-9A-F]{64}$/;

// ──────────────────────────────────────────────
// Byte helpers
// ──────────────────────────────────────────────

/** Hex (either case) -> bytes. Throws on odd length or non-hex. */
export function nanoHexToBytes(hex) {
  if (typeof hex !== 'string') throw new Error('Invalid hex');
  const clean = hex.trim();
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2) throw new Error('Invalid hex');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Bytes -> uppercase hex (Nano's conventional form for hashes and signatures). */
export function nanoBytesToHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s.toUpperCase();
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function bytesToBigInt(bytes) {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}

function bigIntToBytes(value, length) {
  const out = new Uint8Array(length);
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

function u128ToBytes(value) {
  if (value < 0n || value >= 1n << 128n) throw new Error('Nano balance out of range');
  return bigIntToBytes(value, 16);
}

// ──────────────────────────────────────────────
// Addresses
// ──────────────────────────────────────────────

function decodeBase32(chars) {
  let value = 0n;
  for (const c of chars) {
    const index = ALPHABET.indexOf(c);
    if (index < 0) throw new Error(`Invalid Nano address character: ${c}`);
    value = (value << 5n) | BigInt(index);
  }
  return value;
}

function encodeBase32(value, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out = ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

/** The 5-byte address checksum: blake2b-40 of the key, byte-reversed. */
function addressChecksum(publicKey) {
  return bytesToBigInt(blake2b(publicKey, { dkLen: 5 }).reverse());
}

/** Canonical form: `nano_` prefix, lowercase (`xrb_` is the legacy prefix). */
export function normalizeNanoAddress(address) {
  const value = String(address ?? '').trim().toLowerCase();
  return value.startsWith('xrb_') ? `nano_${value.slice(4)}` : value;
}

/**
 * Decode a `nano_` / `xrb_` address to its 32-byte public key, or null when it
 * is malformed or its checksum does not match.
 */
export function nanoPublicKeyFromAddress(address) {
  if (typeof address !== 'string') return null;
  const value = normalizeNanoAddress(address);
  if (!ADDRESS_RE.test(value)) return null;
  const body = value.slice(value.indexOf('_') + 1);
  const keyBits = decodeBase32(body.slice(0, 52)); // 4 padding bits + 256-bit key
  if (keyBits >> 256n !== 0n) return null;
  const publicKey = bigIntToBytes(keyBits, 32);
  if (decodeBase32(body.slice(52)) !== addressChecksum(publicKey)) return null;
  return publicKey;
}

/** Encode a 32-byte public key as a `nano_` address. */
export function nanoAddressFromPublicKey(publicKey) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== 32) {
    throw new Error('Nano public key must be 32 bytes');
  }
  return `nano_${encodeBase32(bytesToBigInt(publicKey), 52)}${encodeBase32(addressChecksum(publicKey), 8)}`;
}

/** True for a well-formed `nano_` / `xrb_` address with a valid checksum. */
export function isValidNanoAddress(address) {
  return nanoPublicKeyFromAddress(address) !== null;
}

/** Canonical block hash (64 uppercase hex), or null if malformed. */
export function normalizeNanoBlockHash(hash) {
  if (typeof hash !== 'string') return null;
  const value = hash.trim().toUpperCase();
  return BLOCK_HASH_RE.test(value) ? value : null;
}

/** Parse a raw amount (non-negative integer string), or null. */
export function parseNanoRaw(amount) {
  if (typeof amount === 'bigint') return amount >= 0n ? amount : null;
  const value = String(amount ?? '').trim();
  return /^\d+$/.test(value) ? BigInt(value) : null;
}

// ──────────────────────────────────────────────
// Ed25519-blake2b
// ──────────────────────────────────────────────

function adjustScalarBytes(bytes) {
  bytes[0] &= 248;
  bytes[31] &= 127;
  bytes[31] |= 64;
  return bytes;
}

const blake2b512 = Object.assign((msg) => blake2b(msg, { dkLen: 64 }), {
  outputLen: 64,
  blockLen: 128,
  create: () => blake2b.create({ dkLen: 64 }),
});

/** Ed25519 over blake2b-512: the scheme Nano signs with. */
export const nanoEd25519 = eddsa(ed25519.Point, blake2b512, { adjustScalarBytes });

/** Public key (32 bytes) for a 32-byte Nano private key. */
export function nanoPublicKey(privateKey) {
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) {
    throw new Error('Nano private key must be 32 bytes');
  }
  return nanoEd25519.getPublicKey(privateKey);
}

export function nanoAddressFromPrivateKey(privateKey) {
  return nanoAddressFromPublicKey(nanoPublicKey(privateKey));
}

/** Sign a 32-byte block hash (hex). Returns the 64-byte signature as uppercase hex. */
export function signNanoBlockHash(hashHex, privateKey) {
  const hash = nanoHexToBytes(hashHex);
  if (hash.length !== 32) throw new Error('Nano block hash must be 32 bytes');
  return nanoBytesToHex(nanoEd25519.sign(hash, privateKey));
}

/** Verify a block-hash signature against a Nano account. */
export function verifyNanoSignature(hashHex, signatureHex, account) {
  const pub = nanoPublicKeyFromAddress(account);
  if (!pub) return false;
  try {
    return nanoEd25519.verify(nanoHexToBytes(signatureHex), nanoHexToBytes(hashHex), pub);
  } catch {
    return false;
  }
}

// ──────────────────────────────────────────────
// Key derivation: BIP39 seed -> SLIP-10 ed25519 m/44'/165'/i'
// ──────────────────────────────────────────────

/** SLIP-10 ed25519 derivation over a fully hardened path. */
export function slip10Ed25519(seed, path) {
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

export function nanoDerivationPath(index = 0) {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) throw new Error('Invalid Nano account index');
  return `m/44'/${NANO_COIN_TYPE}'/${index}'`;
}

/**
 * Derive Nano account `index` from a BIP39 seed (the 64 bytes from
 * mnemonicToSeed).
 * @returns {{privateKey: Uint8Array, publicKey: Uint8Array, address: string, path: string}}
 */
export function deriveNanoKeyPair(seed, index = 0) {
  const path = nanoDerivationPath(index);
  const privateKey = slip10Ed25519(seed, path);
  const publicKey = nanoPublicKey(privateKey);
  return { privateKey, publicKey, address: nanoAddressFromPublicKey(publicKey), path };
}

// ──────────────────────────────────────────────
// State blocks
// ──────────────────────────────────────────────

function accountKeyBytes(address, what) {
  const pub = nanoPublicKeyFromAddress(address);
  if (!pub) throw new Error(`Invalid Nano ${what} address`);
  return pub;
}

/**
 * blake2b-256 over the state-block preamble and fields. Returns 64 uppercase
 * hex chars.
 * @param {{account: string, previous: string, representative: string, balance: string, link: string}} block
 */
export function hashNanoStateBlock(block) {
  const preamble = new Uint8Array(32);
  preamble[31] = 6;
  const previous = nanoHexToBytes(block.previous || ZERO32);
  const link = nanoHexToBytes(String(block.link ?? ''));
  if (previous.length !== 32 || link.length !== 32) throw new Error('previous and link must be 32 bytes');
  const balance = parseNanoRaw(block.balance);
  if (balance === null) throw new Error('Invalid Nano balance');
  return nanoBytesToHex(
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

/** Sign a state block with its account's key. Returns a copy with `signature`. */
export function signNanoBlock(block, privateKey) {
  const expected = nanoAddressFromPrivateKey(privateKey);
  if (normalizeNanoAddress(block.account) !== expected) {
    throw new Error('Private key does not belong to the block account');
  }
  return { ...block, signature: signNanoBlockHash(hashNanoStateBlock(block), privateKey) };
}

function isZeroHash(h) {
  return !h || /^0+$/.test(String(h));
}

/**
 * Check and sign the blocks a CoinPay server prepared for a Nano send.
 *
 * The server's prepare-tx answers `{ type: 'nano', blocks: [{ subtype, block,
 * hash }] }`: zero or more receive/open blocks pocketing receivable funds,
 * then the send. The server is not trusted with what gets signed. Before
 * signing anything this:
 *
 *  - recomputes every block's hash locally and refuses on any mismatch (the
 *    signature is over the hash, so a hash the SDK did not compute itself
 *    could stand for any block);
 *  - requires every block's `account` to be this wallet's own address;
 *  - requires the blocks to chain: block[i].previous === hash of block[i-1];
 *  - requires an open block to be first with a zero `previous`, receive/open
 *    blocks not to lower the balance and sends not to raise it (where the
 *    prior balance is known: from the block before, or `previousBalanceRaw`);
 *  - when `destination` / `amountRaw` are given, requires every send to pay
 *    exactly that destination and, where measurable, exactly that amount.
 *
 * Returns the blocks with `signature` set (and the verified `hash`). Proof of
 * work is not added: the server or node attaches it before publishing.
 *
 * @param {{type?: string, blocks: Array<{subtype: string, block: object, hash: string}>}} prepared
 * @param {Uint8Array} privateKey - The wallet's Nano private key
 * @param {{destination?: string, amountRaw?: bigint|string, previousBalanceRaw?: bigint|string}} [expect]
 * @returns {Array<{subtype: string, hash: string, block: object}>}
 */
export function signNanoPreparedBlocks(prepared, privateKey, expect = {}) {
  if (!prepared || typeof prepared !== 'object') throw new Error('Nano: prepared transaction is missing');
  if (prepared.type !== undefined && prepared.type !== 'nano') {
    throw new Error(`Nano: prepared transaction is of type "${prepared.type}", not "nano"`);
  }
  const list = prepared.blocks;
  if (!Array.isArray(list) || list.length === 0) throw new Error('Nano: prepared transaction has no blocks');

  const own = nanoAddressFromPrivateKey(privateKey);
  const destKey = expect.destination != null ? nanoPublicKeyFromAddress(expect.destination) : null;
  if (expect.destination != null && !destKey) throw new Error('Nano: invalid expected destination');
  const destHex = destKey ? nanoBytesToHex(destKey) : null;
  const wantAmount = expect.amountRaw != null ? parseNanoRaw(expect.amountRaw) : null;
  if (expect.amountRaw != null && (wantAmount === null || wantAmount <= 0n)) {
    throw new Error('Nano: invalid expected amount');
  }
  let priorBalance = expect.previousBalanceRaw != null ? parseNanoRaw(expect.previousBalanceRaw) : null;
  if (expect.previousBalanceRaw != null && priorBalance === null) throw new Error('Nano: invalid previous balance');

  const out = [];
  let prevHash = null;
  let sends = 0;
  list.forEach((entry, i) => {
    const where = `Nano block ${i}`;
    if (!entry || typeof entry !== 'object' || !entry.block || typeof entry.block !== 'object') {
      throw new Error(`${where}: malformed entry`);
    }
    const { subtype, block } = entry;
    if (!['send', 'receive', 'open', 'change'].includes(subtype)) {
      throw new Error(`${where}: unknown subtype "${subtype}"`);
    }
    if (block.type !== undefined && block.type !== 'state') throw new Error(`${where}: not a state block`);
    if (normalizeNanoAddress(block.account) !== own) {
      throw new Error(`${where}: account ${block.account} is not this wallet (${own})`);
    }

    const localHash = hashNanoStateBlock(block);
    const claimed = normalizeNanoBlockHash(entry.hash);
    if (claimed !== localHash) {
      throw new Error(`${where}: server hash ${entry.hash} does not match the block (computed ${localHash})`);
    }

    const previous = String(block.previous || ZERO32).toUpperCase();
    if (i > 0 && previous !== prevHash) {
      throw new Error(`${where}: previous ${previous} does not chain to block ${i - 1} (${prevHash})`);
    }
    if (subtype === 'open') {
      if (i !== 0 || !isZeroHash(previous)) throw new Error(`${where}: an open block must be first with a zero previous`);
      priorBalance = 0n;
    } else if (isZeroHash(previous)) {
      throw new Error(`${where}: only an open block may have a zero previous`);
    }

    const balance = parseNanoRaw(block.balance);
    if (priorBalance !== null) {
      if ((subtype === 'receive' || subtype === 'open') && balance <= priorBalance) {
        throw new Error(`${where}: ${subtype} does not increase the balance`);
      }
      if (subtype === 'send' && balance >= priorBalance) throw new Error(`${where}: send does not decrease the balance`);
      if (subtype === 'change' && balance !== priorBalance) throw new Error(`${where}: change block alters the balance`);
    }

    if (subtype === 'send') {
      sends++;
      const link = String(block.link).toUpperCase();
      if (destHex && link !== destHex) throw new Error(`${where}: send pays ${link}, not the expected destination`);
      if (wantAmount !== null) {
        if (priorBalance === null) {
          throw new Error(`${where}: cannot check the send amount without the prior balance (pass previousBalanceRaw)`);
        }
        if (priorBalance - balance !== wantAmount) {
          throw new Error(`${where}: send moves ${priorBalance - balance} raw, expected ${wantAmount}`);
        }
      }
    }

    out.push({
      subtype,
      hash: localHash,
      block: { ...block, signature: signNanoBlockHash(localHash, privateKey) },
    });
    prevHash = localHash;
    priorBalance = balance;
  });

  if ((destHex || wantAmount !== null) && sends !== 1) {
    throw new Error(`Nano: expected exactly one send block, found ${sends}`);
  }
  return out;
}

// ──────────────────────────────────────────────
// Amounts
// ──────────────────────────────────────────────

/** "1.5" XNO -> raw (BigInt). Rejects more than 30 decimals. */
export function xnoToRaw(xno) {
  const s = String(xno).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid XNO amount: ${xno}`);
  const [whole, frac = ''] = s.split('.');
  if (frac.length > NANO_DECIMALS) throw new Error('XNO has at most 30 decimals');
  return BigInt(whole) * RAW_PER_XNO + BigInt(frac.padEnd(NANO_DECIMALS, '0') || '0');
}

/** raw -> decimal XNO string without trailing zeros. */
export function rawToXno(raw) {
  const v = typeof raw === 'bigint' ? raw : BigInt(raw);
  const whole = v / RAW_PER_XNO;
  const frac = (v % RAW_PER_XNO).toString().padStart(NANO_DECIMALS, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}
