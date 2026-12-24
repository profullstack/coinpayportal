/**
 * Wallet Module for CoinPay SDK
 * 
 * Client-side wallet management with server-side address registration.
 * IMPORTANT: Mnemonic/seed phrases are NEVER sent to the server.
 * Only public keys and signed proofs are transmitted.
 */

import * as bip39 from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { deriveNanoKeyPair, nanoDerivationPath, signNanoPreparedBlocks } from './nano.js';

const DEFAULT_BASE_URL = 'https://coinpayportal.com/api';

/**
 * Supported blockchain chains
 */
export const WalletChain = {
  BTC: 'BTC',
  BCH: 'BCH',
  ETH: 'ETH',
  POL: 'POL',
  SOL: 'SOL',
  BNB: 'BNB',
  USDC_ETH: 'USDC_ETH',
  USDC_POL: 'USDC_POL',
  USDC_SOL: 'USDC_SOL',
  USDC_BASE: 'USDC_BASE',
  USDT_ETH: 'USDT_ETH',
  USDT_POL: 'USDT_POL',
  USDT_SOL: 'USDT_SOL',
  NANO: 'NANO',
};

/**
 * Default chains to derive on wallet creation.
 *
 * This is the original five-coin set, not "every native chain": BNB has been
 * supported for a long time and is not in it either. NANO stays out for the
 * same reason, and because every `wallet create` / `import` registers these
 * addresses with the server, so adding one would fail against any server
 * that does not know the chain yet. Pass `chains: [..., 'NANO']` to opt in.
 */
export const DEFAULT_CHAINS = ['BTC', 'ETH', 'SOL', 'POL', 'BCH'];

/**
 * BIP44 coin types for derivation paths
 */
const COIN_TYPES = {
  BTC: 0,
  BCH: 145,
  ETH: 60,
  POL: 60, // Uses ETH path
  BNB: 60, // Uses ETH path (BSC is EVM)
  SOL: 501,
  USDC_ETH: 60,
  USDC_POL: 60,
  USDC_SOL: 501,
  USDC_BASE: 60, // Base is EVM, uses ETH path — same address as USDC_ETH
  USDT_ETH: 60,
  USDT_POL: 60,
  USDT_SOL: 501,
  NANO: 165, // SLIP-10 ed25519, m/44'/165'/i' (see nano.js)
};

/**
 * Chains that use secp256k1 curve (vs ed25519 for Solana, ed25519-blake2b for Nano)
 */
const SECP256K1_CHAINS = ['BTC', 'BCH', 'ETH', 'POL', 'BNB', 'USDC_ETH', 'USDC_POL', 'USDC_BASE', 'USDT_ETH', 'USDT_POL'];

// ============================================================
// Address derivation helpers
// ============================================================

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/**
 * Base58 encode a byte array
 */
function base58Encode(bytes) {
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  // Leading zeros
  let result = '';
  for (const byte of bytes) {
    if (byte === 0) result += BASE58_ALPHABET[0];
    else break;
  }
  for (let i = digits.length - 1; i >= 0; i--) {
    result += BASE58_ALPHABET[digits[i]];
  }
  return result;
}

/**
 * Base58Check encode (used for BTC addresses)
 */
function base58CheckEncode(version, payload) {
  const data = new Uint8Array(1 + payload.length);
  data[0] = version;
  data.set(payload, 1);
  const checksum = sha256(sha256(data)).slice(0, 4);
  const full = new Uint8Array(data.length + 4);
  full.set(data);
  full.set(checksum, data.length);
  return base58Encode(full);
}

/**
 * Hash160: SHA256 then RIPEMD160
 */
function hash160(data) {
  return ripemd160(sha256(data));
}

/**
 * Derive BTC P2PKH address from compressed public key
 */
function deriveBTCAddress(compressedPubKey) {
  const h = hash160(compressedPubKey);
  return base58CheckEncode(0x00, h);
}

/**
 * Derive BCH CashAddr from compressed public key
 * Uses simplified CashAddr encoding (lowercase bech32-like with bitcoincash: prefix)
 */
function deriveBCHAddress(compressedPubKey) {
  const h = hash160(compressedPubKey);
  // CashAddr encoding
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  
  // Convert hash160 to 5-bit groups with version byte
  // Version byte: 0 = P2PKH, 160-bit hash → type=0, hash_size=0 → version_byte = 0
  const payload8 = new Uint8Array(1 + h.length);
  payload8[0] = 0; // version byte
  payload8.set(h, 1);
  
  // Convert 8-bit to 5-bit
  const payload5 = convertBits(payload8, 8, 5, true);
  
  // Polymod checksum
  const prefixData = expandPrefix('bitcoincash');
  const checksumInput = new Uint8Array(prefixData.length + payload5.length + 8);
  checksumInput.set(prefixData);
  checksumInput.set(payload5, prefixData.length);
  // Last 8 bytes are zeros for checksum calculation
  const polymod = cashAddrPolymod(checksumInput) ^ 1n;
  
  const checksum = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    checksum[i] = Number((polymod >> BigInt(5 * (7 - i))) & 0x1fn);
  }
  
  let encoded = 'bitcoincash:';
  for (const val of payload5) encoded += CHARSET[val];
  for (const val of checksum) encoded += CHARSET[val];
  
  return encoded;
}

function convertBits(data, fromBits, toBits, pad) {
  let acc = 0;
  let bits = 0;
  const result = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      result.push((acc >> bits) & maxv);
    }
  }
  if (pad && bits > 0) {
    result.push((acc << (toBits - bits)) & maxv);
  }
  return new Uint8Array(result);
}

function expandPrefix(prefix) {
  const result = new Uint8Array(prefix.length + 1);
  for (let i = 0; i < prefix.length; i++) {
    result[i] = prefix.charCodeAt(i) & 0x1f;
  }
  result[prefix.length] = 0;
  return result;
}

function cashAddrPolymod(values) {
  const GENERATORS = [
    0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n
  ];
  let c = 1n;
  for (const d of values) {
    const c0 = c >> 35n;
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
    for (let i = 0; i < 5; i++) {
      if ((c0 >> BigInt(i)) & 1n) {
        c ^= GENERATORS[i];
      }
    }
  }
  return c;
}

/**
 * Derive ETH/EVM address from compressed public key bytes
 */
function deriveETHAddress(compressedPubKey) {
  // Decompress: get uncompressed point (65 bytes: 04 || x || y)
  const point = secp256k1.Point.fromBytes(compressedPubKey);
  const uncompressed = point.toBytes(false); // 65 bytes with 04 prefix
  // Keccak256 of the 64 bytes (without 04 prefix)
  const hash = keccak_256(uncompressed.slice(1));
  // Last 20 bytes — EIP-55 checksummed
  const addr = bytesToHex(hash.slice(12));
  const addrHash = bytesToHex(keccak_256(new TextEncoder().encode(addr)));
  let checksummed = '';
  for (let i = 0; i < addr.length; i++) {
    checksummed += parseInt(addrHash[i], 16) >= 8 ? addr[i].toUpperCase() : addr[i];
  }
  return '0x' + checksummed;
}

/**
 * SLIP-0010 ed25519 key derivation from seed
 * Solana uses ed25519, derived via SLIP-0010 (not BIP32 secp256k1)
 */
function deriveEd25519Key(seed, path) {
  // SLIP-0010 master key derivation
  const I = hmac(sha512, new TextEncoder().encode('ed25519 seed'), seed);
  let key = I.slice(0, 32);
  let chainCode = I.slice(32);
  
  // Parse path
  const segments = path.replace('m/', '').split('/');
  for (const seg of segments) {
    const hardened = seg.endsWith("'");
    const index = parseInt(seg.replace("'", ''), 10);
    if (!hardened) throw new Error('SLIP-0010 ed25519 only supports hardened derivation');
    
    const indexBuf = new Uint8Array(4);
    const val = (index | 0x80000000) >>> 0;
    indexBuf[0] = (val >> 24) & 0xff;
    indexBuf[1] = (val >> 16) & 0xff;
    indexBuf[2] = (val >> 8) & 0xff;
    indexBuf[3] = val & 0xff;
    
    const data = new Uint8Array(1 + 32 + 4);
    data[0] = 0x00;
    data.set(key, 1);
    data.set(indexBuf, 33);
    
    const derived = hmac(sha512, chainCode, data);
    key = derived.slice(0, 32);
    chainCode = derived.slice(32);
  }
  
  return key;
}

/**
 * Derive SOL address from seed using SLIP-0010 ed25519
 */
function deriveSOLAddress(seed, index = 0) {
  const path = `m/44'/501'/${index}'/0'`;
  const privateKey = deriveEd25519Key(seed, path);
  const publicKey = ed25519.getPublicKey(privateKey);
  return { address: base58Encode(publicKey), publicKey, privateKey, path };
}

/**
 * Derive the blockchain address for a given chain from seed/public key
 * @param {Uint8Array} seed - Master seed
 * @param {string} chain - Chain code
 * @param {number} index - Derivation index
 * @returns {string} The derived address
 */
export function deriveAddress(seed, chain, index = 0) {
  // Nano: ed25519-blake2b over SLIP-10 m/44'/165'/i'
  if (chain === 'NANO') {
    return deriveNanoKeyPair(seed, index).address;
  }

  // Solana-based chains
  if (chain === 'SOL' || chain === 'USDC_SOL' || chain === 'USDT_SOL') {
    return deriveSOLAddress(seed, index).address;
  }
  
  // secp256k1-based chains
  const { publicKey } = deriveKeyPair(seed, chain, index);
  
  switch (chain) {
    case 'BTC':
      return deriveBTCAddress(publicKey);
    case 'BCH':
      return deriveBCHAddress(publicKey);
    case 'ETH':
    case 'POL':
    case 'BNB':
    case 'USDC_ETH':
    case 'USDC_POL':
    case 'USDC_BASE':
    case 'USDT_ETH':
    case 'USDT_POL':
      return deriveETHAddress(publicKey);
    default:
      throw new Error(`Unsupported chain for address derivation: ${chain}`);
  }
}

/**
 * Generate a new mnemonic phrase
 * @param {number} [words=12] - Number of words (12 or 24)
 * @returns {string} BIP39 mnemonic phrase
 */
export function generateMnemonic(words = 12) {
  if (words !== 12 && words !== 24) {
    throw new Error('Invalid word count. Must be 12 or 24.');
  }
  const strength = words === 12 ? 128 : 256;
  return bip39.generateMnemonic(wordlist, strength);
}

/**
 * Validate a mnemonic phrase
 * @param {string} mnemonic - BIP39 mnemonic phrase
 * @returns {boolean} Whether the mnemonic is valid
 */
export function validateMnemonic(mnemonic) {
  if (!mnemonic || typeof mnemonic !== 'string') {
    return false;
  }
  return bip39.validateMnemonic(mnemonic.trim(), wordlist);
}

/**
 * Derive seed from mnemonic
 * @param {string} mnemonic - BIP39 mnemonic phrase
 * @returns {Uint8Array} Seed bytes
 */
function mnemonicToSeed(mnemonic) {
  return bip39.mnemonicToSeedSync(mnemonic.trim());
}

/**
 * Get derivation path for a chain
 * @param {string} chain - Chain code
 * @param {number} [index=0] - Address index
 * @returns {string} BIP44 derivation path
 */
export function getDerivationPath(chain, index = 0) {
  const coinType = COIN_TYPES[chain];
  if (coinType === undefined) {
    throw new Error(`Unsupported chain: ${chain}`);
  }
  
  // Nano: SLIP-10 ed25519, three hardened levels
  if (chain === 'NANO') {
    return nanoDerivationPath(index);
  }

  // BIP44 path: m / purpose' / coin_type' / account' / change / address_index
  if (chain === 'SOL' || chain.startsWith('USDC_SOL') || chain.startsWith('USDT_SOL')) {
    // Solana uses different derivation
    return `m/44'/${coinType}'/${index}'/0'`;
  }
  
  return `m/44'/${coinType}'/0'/0/${index}`;
}

/**
 * Derive key pair from seed for a specific chain
 * @private
 */
function deriveKeyPair(seed, chain, index = 0) {
  const path = getDerivationPath(chain, index);
  const hdKey = HDKey.fromMasterSeed(seed);
  const derived = hdKey.derive(path);
  
  if (!derived.privateKey) {
    throw new Error('Failed to derive private key');
  }
  
  return {
    privateKey: derived.privateKey,
    publicKey: derived.publicKey,
    path,
  };
}

/**
 * Get public key hex from seed for secp256k1 chains
 * @private
 */
function getSecp256k1PublicKey(seed) {
  // Use ETH derivation for the master secp256k1 key
  const hdKey = HDKey.fromMasterSeed(seed);
  const derived = hdKey.derive("m/44'/60'/0'/0/0");
  return bytesToHex(derived.publicKey);
}

/**
 * Sign a proof-of-ownership / auth-challenge message with a secp256k1 key,
 * the way the CoinPay server verifies it.
 *
 * The server (src/lib/web-wallet/auth.ts::verifySecp256k1Signature) runs
 * noble-curves v2, whose `verify(sig, message, pub)` sha256-hashes the message
 * first (prehash defaults to true). This SDK pins noble-curves v1, whose
 * `sign(x, key)` treats `x` as an already-hashed digest. So the SDK must hash
 * explicitly: sign(sha256(message), { prehash: false }) is byte-for-byte what
 * the server checks, on either major version.
 *
 * History: 0.x signed sha256(message) and was right while the server ran v1
 * (raw verify); a later "fix" switched to raw bytes; the server then moved to
 * v2 and every `wallet create`, `wallet import` and wallet sign-in from the
 * SDK/CLI failed with 400 INVALID_SIGNATURE (2026-10).
 */
export function signProofMessage(message, privateKey) {
  const digest = sha256(new TextEncoder().encode(message));
  const signature = secp256k1.sign(digest, privateKey, { prehash: false });
  // v1.x returns a Signature object, v2.x a compact Uint8Array.
  if (signature instanceof Uint8Array) {
    return bytesToHex(signature);
  }
  if (typeof signature.toCompactHex === 'function') {
    return signature.toCompactHex();
  }
  return bytesToHex(signature.toCompactRawBytes());
}

const signMessage = signProofMessage;

// ================================================================
// Arbitrary tx / message signing
// ----------------------------------------------------------------
// These primitives let callers (like b1dz.com's DEX engine) sign
// EVM contract calls and Solana transactions that CoinPay's built-in
// `send` flow doesn't cover (e.g., Uniswap swaps, Jupiter routes).
//
// The API intentionally stops at the cryptographic primitive:
//   - EVM:    caller builds the unsigned tx with their own library
//             (viem / ethers / ethers-v5), hashes it per EIP-1559 or
//             EIP-155, hands us the 32-byte digest, gets back a
//             recoverable signature
//   - Solana: caller builds the unsigned Transaction / VersionedMessage,
//             hands us the raw message bytes, gets back an ed25519
//             signature they can attach to the tx
//
// This keeps the crypto surface minimal and correct. We don't try to
// re-implement RLP, EIP-712, or Solana's transaction encoder inside
// CoinPay — those live in the caller's toolchain.
// ================================================================

/** Chains that sign via secp256k1 (32-byte digest → recoverable sig). */
function isSecp256k1Chain(chain) {
  return SECP256K1_CHAINS.includes(chain);
}

/** Chains that sign via ed25519 (arbitrary message bytes → 64-byte sig). */
function isEd25519Chain(chain) {
  return chain === 'SOL' || chain === 'USDC_SOL' || chain === 'USDT_SOL';
}

function normalizeHexInput(hex, label = 'hex') {
  if (typeof hex !== 'string') throw new Error(`${label} must be a string`);
  const stripped = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (stripped.length === 0) throw new Error(`${label} is empty`);
  if (stripped.length % 2 !== 0) throw new Error(`${label} has odd length`);
  if (!/^[0-9a-fA-F]+$/.test(stripped)) throw new Error(`${label} contains non-hex chars`);
  return hexToBytes(stripped);
}

/**
 * Sign a 32-byte digest with a secp256k1 chain's derived key.
 * Returns a 65-byte recoverable signature formatted as `r(32) || s(32) || v(1)`
 * where v is the low recovery id (0 or 1). This is the layout every
 * EVM client (viem, ethers v6) expects for post-typed-transaction
 * (EIP-1559 / EIP-2930) signatures.
 *
 * For legacy / EIP-155 transactions the caller is responsible for
 * converting v to `chainId * 2 + 35 + recId` after receiving the sig.
 * For EIP-191 (personal_sign) the caller adds 27.
 *
 * @param {Uint8Array} seed - Master seed
 * @param {string} chain - BIP44 chain code (ETH, POL, BNB, ...)
 * @param {Uint8Array} digest - Exactly 32 bytes
 * @returns {string} `0x`-prefixed 65-byte hex signature
 */
export function signDigestSecp256k1(seed, chain, digest) {
  if (!isSecp256k1Chain(chain)) {
    throw new Error(`chain ${chain} does not use secp256k1`);
  }
  if (!(digest instanceof Uint8Array) || digest.length !== 32) {
    throw new Error('digest must be a 32-byte Uint8Array');
  }
  const { privateKey } = deriveKeyPair(seed, chain, 0);

  // noble-curves has two incompatible signing APIs across major versions:
  //   v1.x: sign(hash, key) → Signature object with .r, .s, .recovery
  //   v2.x: sign(hash, key, { format: 'recovered' }) → 65-byte Uint8Array
  //         [recovery, r(32), s(32)]
  // Detect at runtime so this works with whichever version is pinned.
  // Requesting 'recovered' on v1 is harmless — v1 ignores the option
  // and still returns a Signature object.
  const raw = secp256k1.sign(digest, privateKey, { format: 'recovered' });
  let r, s, recovery;
  if (raw instanceof Uint8Array && raw.length === 65) {
    recovery = raw[0] & 0x01;
    r = raw.subarray(1, 33);
    s = raw.subarray(33, 65);
  } else if (raw && typeof raw === 'object' && 'r' in raw && 's' in raw) {
    if (typeof raw.recovery !== 'number') {
      throw new Error('signature missing recovery id');
    }
    recovery = raw.recovery & 0x01;
    r = bigIntToBytes32(raw.r);
    s = bigIntToBytes32(raw.s);
  } else {
    throw new Error(`unexpected signature shape (type=${raw?.constructor?.name})`);
  }

  const evmSig = new Uint8Array(65);
  evmSig.set(r, 0);
  evmSig.set(s, 32);
  evmSig[64] = recovery;
  return '0x' + bytesToHex(evmSig);
}

/** Big-endian 32-byte encoding of a bigint. */
function bigIntToBytes32(n) {
  const out = new Uint8Array(32);
  let x = BigInt(n);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/**
 * Sign an EIP-191 "personal_sign" message. Wraps the message with the
 * `\x19Ethereum Signed Message:\n<length>` prefix, keccak256-hashes,
 * then signs the digest. Returns a 65-byte sig with v bumped to 27/28
 * per EIP-191 convention (compatible with Solidity's ecrecover).
 *
 * @param {Uint8Array} seed
 * @param {string} chain
 * @param {string|Uint8Array} message - UTF-8 string or raw bytes
 * @returns {string}
 */
export function signEip191Message(seed, chain, message) {
  if (!isSecp256k1Chain(chain)) {
    throw new Error(`chain ${chain} does not use secp256k1`);
  }
  const bytes = typeof message === 'string'
    ? new TextEncoder().encode(message)
    : message;
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${bytes.length}`);
  const payload = new Uint8Array(prefix.length + bytes.length);
  payload.set(prefix, 0);
  payload.set(bytes, prefix.length);
  const digest = keccak_256(payload);
  const sig = hexToBytes(signDigestSecp256k1(seed, chain, digest).slice(2));
  sig[64] = sig[64] + 27; // EIP-191 uses 27/28 for v
  return '0x' + bytesToHex(sig);
}

/**
 * Sign arbitrary Solana transaction message bytes with the derived
 * ed25519 key. Returns a 64-byte signature that the caller attaches
 * to the `VersionedTransaction.signatures` array.
 *
 * @param {Uint8Array} seed
 * @param {Uint8Array} messageBytes - The serialized Solana tx message
 * @param {number} [index=0] - Derivation index
 * @returns {string} 64-byte hex signature
 */
export function signSolanaMessage(seed, messageBytes, index = 0) {
  if (!(messageBytes instanceof Uint8Array)) {
    throw new Error('messageBytes must be a Uint8Array');
  }
  const { privateKey } = deriveSOLAddress(seed, index);
  const signature = ed25519.sign(messageBytes, privateKey);
  return '0x' + bytesToHex(signature);
}

/**
 * Derive address placeholder - actual address derivation happens on client
 * This returns the public key that the server can use to verify ownership
 * @private
 */
function deriveAddressInfo(seed, chain, index = 0) {
  const address = deriveAddress(seed, chain, index);
  const path = getDerivationPath(chain, index);
  
  // For SOL chains, the public key is derived differently (ed25519)
  let publicKeyHex;
  if (chain === 'NANO') {
    publicKeyHex = bytesToHex(deriveNanoKeyPair(seed, index).publicKey);
  } else if (chain === 'SOL' || chain === 'USDC_SOL' || chain === 'USDT_SOL') {
    const solInfo = deriveSOLAddress(seed, index);
    publicKeyHex = bytesToHex(solInfo.publicKey);
  } else {
    const { publicKey } = deriveKeyPair(seed, chain, index);
    publicKeyHex = bytesToHex(publicKey);
  }
  
  return {
    chain,
    address,
    publicKey: publicKeyHex,
    derivation_path: path,
    derivation_index: index,
  };
}

/**
 * WalletClient - Manages wallet operations
 * 
 * The wallet client handles:
 * - Local key derivation (seed never leaves client)
 * - Server registration of public keys/addresses
 * - Authenticated API calls using signature-based auth
 */
export class WalletClient {
  #mnemonic;
  #seed;
  #walletId;
  #authToken;
  #baseUrl;
  #timeout;
  #publicKeySecp256k1;
  
  /**
   * Create a wallet client
   * @private - Use WalletClient.create() or WalletClient.fromSeed() instead
   */
  constructor(options = {}) {
    this.#baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
    this.#timeout = options.timeout || 30000;
    this.#mnemonic = options.mnemonic || null;
    this.#seed = options.seed || null;
    this.#walletId = options.walletId || null;
    this.#authToken = options.authToken || null;
    this.#publicKeySecp256k1 = options.publicKeySecp256k1 || null;
  }
  
  /**
   * Create a new wallet with a fresh mnemonic
   * @param {Object} options - Creation options
   * @param {number} [options.words=12] - Number of words (12 or 24)
   * @param {string[]} [options.chains] - Chains to derive initial addresses for
   * @param {string} [options.baseUrl] - API base URL
   * @param {number} [options.timeout] - Request timeout
   * @returns {Promise<WalletClient>} Wallet client with fresh mnemonic
   */
  static async create(options = {}) {
    const words = options.words || 12;
    const chains = options.chains || DEFAULT_CHAINS;
    
    const mnemonic = generateMnemonic(words);
    const seed = mnemonicToSeed(mnemonic);
    const publicKeySecp256k1 = getSecp256k1PublicKey(seed);
    
    const client = new WalletClient({
      baseUrl: options.baseUrl,
      timeout: options.timeout,
      mnemonic,
      seed,
      publicKeySecp256k1,
    });
    
    // Register wallet with server
    const initialAddresses = chains.map(chain => {
      const info = deriveAddressInfo(seed, chain, 0);
      // For registration, we need to provide a placeholder address
      // The actual address would be derived client-side with full implementation
      return {
        chain: info.chain,
        address: info.address,
        derivation_path: info.derivation_path,
      };
    });
    
    // V-04: /create accepted a public key and a list of on-chain addresses
    // from anyone, with no proof that either was theirs, while /import required
    // a signature for the same write. `wallet_addresses` is globally unique on
    // (address, chain), so an unproved registration permanently denies an
    // address to whoever actually owns it.
    const proofMessage = `CoinPay Wallet Create: ${Date.now()}`;
    const { privateKey: proofKey } = deriveKeyPair(seed, 'ETH', 0);
    const proofSignature = signMessage(proofMessage, proofKey);

    const result = await client.#request('/web-wallet/create', {
      method: 'POST',
      body: JSON.stringify({
        public_key_secp256k1: publicKeySecp256k1,
        initial_addresses: initialAddresses,
        proof_of_ownership: {
          message: proofMessage,
          signature: proofSignature,
        },
      }),
    });
    
    client.#walletId = result.data?.wallet_id || result.wallet_id;
    
    return client;
  }
  
  /**
   * Import an existing wallet from a mnemonic
   * @param {string} mnemonic - BIP39 mnemonic phrase
   * @param {Object} options - Import options
   * @param {string[]} [options.chains] - Chains to derive addresses for
   * @param {string} [options.baseUrl] - API base URL
   * @param {number} [options.timeout] - Request timeout
   * @returns {Promise<WalletClient>} Wallet client with imported mnemonic
   */
  static async fromSeed(mnemonic, options = {}) {
    if (!validateMnemonic(mnemonic)) {
      throw new Error('Invalid mnemonic phrase');
    }
    
    const chains = options.chains || DEFAULT_CHAINS;
    const seed = mnemonicToSeed(mnemonic);
    const publicKeySecp256k1 = getSecp256k1PublicKey(seed);
    
    const client = new WalletClient({
      baseUrl: options.baseUrl,
      timeout: options.timeout,
      mnemonic: mnemonic.trim(),
      seed,
      publicKeySecp256k1,
    });
    
    // Create proof of ownership
    const proofMessage = `CoinPay Wallet Import: ${Date.now()}`;
    const { privateKey } = deriveKeyPair(seed, 'ETH', 0);
    const signature = signMessage(proofMessage, privateKey);
    
    // Derive addresses for registration
    const addresses = chains.map(chain => {
      const info = deriveAddressInfo(seed, chain, 0);
      return {
        chain: info.chain,
        address: info.address,
        derivation_path: info.derivation_path,
      };
    });
    
    // Register/import wallet with server
    const result = await client.#request('/web-wallet/import', {
      method: 'POST',
      body: JSON.stringify({
        public_key_secp256k1: publicKeySecp256k1,
        addresses,
        proof_of_ownership: {
          message: proofMessage,
          signature,
        },
      }),
    });
    
    client.#walletId = result.data?.wallet_id || result.wallet_id;
    
    return client;
  }
  
  /**
   * Make an API request
   * @private
   */
  async #request(endpoint, options = {}) {
    const url = `${this.#baseUrl}${endpoint}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.#timeout);
    
    const headers = {
      'Content-Type': 'application/json',
      ...options.headers,
    };
    
    // Add auth token if we have one
    if (this.#authToken) {
      headers['Authorization'] = `Bearer ${this.#authToken}`;
    }
    
    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers,
      });
      
      const data = await response.json();
      
      if (!response.ok) {
        // Web-wallet routes answer { error: { code, message } }; older ones a string.
        const apiError = data && typeof data.error === 'object' && data.error ? data.error : null;
        const error = new Error(
          (apiError ? apiError.message || apiError.code : data.error) || `HTTP ${response.status}`
        );
        error.status = response.status;
        error.code = apiError?.code ?? data.code;
        error.response = data;
        throw error;
      }
      
      return data;
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error(`Request timeout after ${this.#timeout}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  
  /**
   * Authenticate with the server to get a JWT token
   * @returns {Promise<void>}
   */
  async authenticate() {
    if (!this.#walletId || !this.#seed) {
      throw new Error('Wallet not initialized. Use create() or fromSeed() first.');
    }
    
    // Get challenge
    // The server serves challenges on GET ?wallet_id= (a POST is a 405 with
    // an empty body, which surfaced as "Unexpected end of JSON input").
    const challengeRes = await this.#request(
      `/web-wallet/auth/challenge?wallet_id=${encodeURIComponent(this.#walletId)}`
    );
    const challenge = challengeRes.data?.challenge || challengeRes.challenge;
    const challengeId = challengeRes.data?.challenge_id || challengeRes.challenge_id;
    
    // Sign challenge
    const { privateKey } = deriveKeyPair(this.#seed, 'ETH', 0);
    const signature = signMessage(challenge, privateKey);
    
    // Verify and get token
    const result = await this.#request('/web-wallet/auth/verify', {
      method: 'POST',
      body: JSON.stringify({
        wallet_id: this.#walletId,
        challenge_id: challengeId,
        signature,
      }),
    });
    
    this.#authToken = result.data?.auth_token || result.auth_token;
  }
  
  /**
   * Get the mnemonic phrase (for backup)
   * @returns {string|null} Mnemonic phrase
   */
  getMnemonic() {
    return this.#mnemonic;
  }
  
  /**
   * Get the wallet ID
   * @returns {string|null} Wallet ID
   */
  getWalletId() {
    return this.#walletId;
  }
  
  /**
   * Get wallet info
   * @returns {Promise<Object>} Wallet information
   */
  async getInfo() {
    if (!this.#walletId) {
      throw new Error('Wallet not initialized');
    }
    
    return this.#request(`/web-wallet/${this.#walletId}`);
  }
  
  /**
   * Get all addresses for this wallet
   * @param {Object} [options] - Query options
   * @param {string} [options.chain] - Filter by chain
   * @param {boolean} [options.activeOnly=true] - Only return active addresses
   * @returns {Promise<Object>} Address list
   */
  async getAddresses(options = {}) {
    if (!this.#walletId) {
      throw new Error('Wallet not initialized');
    }
    
    const params = new URLSearchParams();
    if (options.chain) params.set('chain', options.chain);
    if (options.activeOnly !== false) params.set('active_only', 'true');
    
    const query = params.toString();
    const endpoint = `/web-wallet/${this.#walletId}/addresses${query ? `?${query}` : ''}`;
    
    return this.#request(endpoint);
  }
  
  /**
   * Derive a new address for a chain
   * @param {string} chain - Blockchain chain code
   * @param {number} [index=0] - Derivation index
   * @returns {Promise<Object>} Derived address info
   */
  async deriveAddress(chain, index = 0) {
    if (!this.#walletId || !this.#seed) {
      throw new Error('Wallet not initialized');
    }
    
    const info = deriveAddressInfo(this.#seed, chain, index);
    
    const result = await this.#request(`/web-wallet/${this.#walletId}/derive`, {
      method: 'POST',
      body: JSON.stringify({
        chain: info.chain,
        address: info.address,
        derivation_index: info.derivation_index,
        derivation_path: info.derivation_path,
      }),
    });
    
    return result;
  }
  
  /**
   * Derive addresses for any missing chains
   * @param {string[]} [targetChains] - Chains to check (default: all supported)
   * @returns {Promise<Object[]>} Newly derived addresses
   */
  async deriveMissingChains(targetChains) {
    const chains = targetChains || Object.keys(WalletChain);
    const { addresses } = await this.getAddresses({ activeOnly: true });
    
    const existingChains = new Set(addresses.map(a => a.chain));
    const missingChains = chains.filter(c => !existingChains.has(c));
    
    const results = [];
    for (const chain of missingChains) {
      try {
        const result = await this.deriveAddress(chain, 0);
        results.push(result);
      } catch (error) {
        console.warn(`Failed to derive ${chain}: ${error.message}`);
      }
    }
    
    return results;
  }
  
  /**
   * Get all balances for this wallet
   * @param {Object} [options] - Query options
   * @param {string} [options.chain] - Filter by chain
   * @param {boolean} [options.refresh=false] - Force refresh from blockchain
   * @returns {Promise<Object>} Balances
   */
  async getBalances(options = {}) {
    if (!this.#walletId) {
      throw new Error('Wallet not initialized');
    }
    
    const params = new URLSearchParams();
    if (options.chain) params.set('chain', options.chain);
    if (options.refresh) params.set('refresh', 'true');
    
    const query = params.toString();
    const endpoint = `/web-wallet/${this.#walletId}/balances${query ? `?${query}` : ''}`;
    
    return this.#request(endpoint);
  }
  
  /**
   * Get balance for a specific chain
   * @param {string} chain - Chain code
   * @returns {Promise<Object>} Balance for the chain
   */
  async getBalance(chain) {
    return this.getBalances({ chain });
  }
  
  /**
   * Send a transaction
   * @param {Object} options - Send options
   * @param {string} options.chain - Target chain
   * @param {string} options.to - Recipient address
   * @param {string} options.amount - Amount to send
   * @param {string} [options.priority='medium'] - Fee priority (low/medium/high)
   * @returns {Promise<Object>} Transaction result
   */
  async send(options) {
    if (!this.#walletId || !this.#seed) {
      throw new Error('Wallet not initialized');
    }
    
    const { chain, to, amount, priority = 'medium' } = options;
    
    if (!chain || !to || !amount) {
      throw new Error('chain, to, and amount are required');
    }
    
    // Get our address for this chain
    const { addresses } = await this.getAddresses({ chain });
    if (!addresses || addresses.length === 0) {
      throw new Error(`No address found for chain ${chain}`);
    }
    
    const fromAddress = addresses[0].address;
    
    // Step 1: Prepare the transaction
    const prepareResult = await this.#request(`/web-wallet/${this.#walletId}/prepare-tx`, {
      method: 'POST',
      body: JSON.stringify({
        from_address: fromAddress,
        to_address: to,
        chain,
        amount,
        priority,
      }),
    });
    
    // Step 2: Sign the transaction locally.
    //
    // NOT IMPLEMENTED, and it now says so instead of pretending.
    //
    // This used to call `signMessage(unsignedTx, privateKey)` — a generic
    // message signature over the JSON of the unsigned transaction — and post
    // the result as `signed_tx`. That is not a signed transaction on any chain:
    // a real one is the RLP-encoded (EVM), PSBT-finalised (BTC) or
    // wire-serialised (Solana) transaction carrying the signature in the right
    // field. What was produced could never be broadcast, so this method failed
    // for every integrator who called it — silently, by producing plausible
    // output that only failed later at the node.
    //
    // Failing here rather than guessing is deliberate. Serialising each chain
    // correctly needs the exact shape of `prepareResult.unsigned_tx` (defined by
    // the server, not this package) and verification against a live node.
    // Shipping an unverified serialiser would reintroduce the same class of bug
    // with more code behind it.
    //
    // The primitives to do this yourself are exported and do work:
    // `signDigest()` for EVM digests and `signMessage()` for EIP-191. Build the
    // transaction with viem / ethers / @solana/web3.js, sign the digest here,
    // and post the serialised result to the broadcast endpoint.
    void prepareResult;
    throw new Error(
      'WalletClient.send() is not implemented: chain-specific transaction ' +
      'serialisation is not available in this package. Build and serialise the ' +
      'transaction with a chain library, sign the digest with signDigest(), and ' +
      'POST it to /web-wallet/:id/broadcast. See docs/sdk for an example.'
    );
  }
  
  // ==========================================================
  // Arbitrary-transaction signing (PR: arbitrary-tx-signing)
  //
  // These methods expose raw cryptographic signing so callers can
  // use CoinPay as a wallet provider for flows CoinPay itself
  // doesn't implement (Uniswap swaps, Jupiter routes, EIP-712
  // typed data, etc.). The caller builds the unsigned tx with
  // their own library (viem / ethers / @solana/web3.js), passes
  // the digest or message bytes to CoinPay, and receives the
  // signature back. CoinPay never learns the tx semantics — it
  // just produces cryptographic output.
  //
  // SECURITY: these methods are intentionally unprivileged from
  // CoinPay's perspective. If you expose them to untrusted
  // callers you're handing over signing authority for the wallet.
  // The CLI `wallet sign-digest` / `sign-message` commands
  // require the GPG-encrypted wallet to be unlocked, same as
  // `wallet send`.
  // ==========================================================

  /**
   * Sign a 32-byte digest with the wallet's secp256k1 key for the
   * given EVM chain. Returns a 65-byte recoverable signature laid
   * out as `r(32) || s(32) || v(1)`, where v is the raw recovery
   * bit (0 or 1). Suitable for EIP-1559 / EIP-2930 typed txs.
   *
   * For legacy EIP-155 signatures the caller converts v to
   * `chainId * 2 + 35 + v`. For EIP-191 personal_sign, use
   * `signMessage()` below instead.
   *
   * @param {{chain: string, digest: string|Uint8Array}} params
   * @returns {string} 0x-prefixed 65-byte signature hex
   */
  signDigest({ chain, digest }) {
    if (!this.#seed) throw new Error('Wallet not initialized');
    const digestBytes = typeof digest === 'string'
      ? normalizeHexInput(digest, 'digest')
      : digest;
    return signDigestSecp256k1(this.#seed, chain, digestBytes);
  }

  /**
   * Sign an EIP-191 "personal_sign" message with the wallet's
   * secp256k1 key. Handles the `\x19Ethereum Signed Message:\n`
   * prefix internally.
   *
   * @param {{chain: string, message: string|Uint8Array}} params
   * @returns {string} 0x-prefixed 65-byte signature hex
   */
  signMessage({ chain, message }) {
    if (!this.#seed) throw new Error('Wallet not initialized');
    return signEip191Message(this.#seed, chain, message);
  }

  /**
   * Sign raw Solana transaction message bytes with the derived
   * ed25519 key. Returns a 64-byte signature the caller attaches
   * to their `VersionedTransaction.signatures` array.
   *
   * @param {{message: string|Uint8Array, index?: number}} params
   *   `message` is either hex-encoded bytes or a raw Uint8Array.
   * @returns {string} 0x-prefixed 64-byte signature hex
   */
  signSolanaMessage({ message, index = 0 }) {
    if (!this.#seed) throw new Error('Wallet not initialized');
    const bytes = typeof message === 'string'
      ? normalizeHexInput(message, 'message')
      : message;
    return signSolanaMessage(this.#seed, bytes, index);
  }

  /**
   * Sign the blocks a CoinPay server prepared for a Nano (XNO) send.
   *
   * Pass the `unsigned_tx` from `/web-wallet/:id/prepare-tx` (shape
   * `{ type: 'nano', blocks: [{ subtype, block, hash }] }`), or the whole
   * prepare-tx response. Every block hash is recomputed locally and the call
   * refuses on a mismatch, on a block for another account, or on blocks that
   * do not chain. Pass `to` / `amountRaw` (and `previousBalanceRaw` when the
   * send is the first block) to also pin what the send pays. Nothing is
   * published: post the signed blocks to the broadcast endpoint.
   *
   * @param {{prepared: object, index?: number, to?: string, amountRaw?: bigint|string, previousBalanceRaw?: bigint|string}} params
   * @returns {Array<{subtype: string, hash: string, block: object}>} blocks with `signature` set
   */
  signNanoBlocks({ prepared, index = 0, to, amountRaw, previousBalanceRaw }) {
    if (!this.#seed) throw new Error('Wallet not initialized');
    let unsigned = prepared;
    if (unsigned && unsigned.data && typeof unsigned.data === 'object') unsigned = unsigned.data;
    if (unsigned && unsigned.unsigned_tx) unsigned = unsigned.unsigned_tx;
    if (typeof unsigned === 'string') unsigned = JSON.parse(unsigned);
    const { privateKey } = deriveNanoKeyPair(this.#seed, index);
    return signNanoPreparedBlocks(unsigned, privateKey, {
      destination: to,
      amountRaw,
      previousBalanceRaw,
    });
  }

  /**
   * Get transaction history
   * @param {Object} [options] - Query options
   * @param {string} [options.chain] - Filter by chain
   * @param {string} [options.direction] - Filter by direction (incoming/outgoing)
   * @param {number} [options.limit=50] - Number of results
   * @param {number} [options.offset=0] - Pagination offset
   * @returns {Promise<Object>} Transaction history
   */
  async getHistory(options = {}) {
    if (!this.#walletId) {
      throw new Error('Wallet not initialized');
    }
    
    const params = new URLSearchParams();
    if (options.chain) params.set('chain', options.chain);
    if (options.direction) params.set('direction', options.direction);
    if (options.limit) params.set('limit', String(options.limit));
    if (options.offset) params.set('offset', String(options.offset));
    
    const query = params.toString();
    const endpoint = `/web-wallet/${this.#walletId}/transactions${query ? `?${query}` : ''}`;
    
    return this.#request(endpoint);
  }
  
  /**
   * Estimate transaction fee
   * @param {string} chain - Target chain
   * @param {string} [to] - Recipient address (optional, for more accurate estimate)
   * @param {string} [amount] - Amount (optional, for more accurate estimate)
   * @returns {Promise<Object>} Fee estimates
   */
  async estimateFee(chain, to, amount) {
    if (!this.#walletId) {
      throw new Error('Wallet not initialized');
    }
    
    const body = { chain };
    if (to) body.to_address = to;
    if (amount) body.amount = amount;
    
    return this.#request(`/web-wallet/${this.#walletId}/estimate-fee`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }
  
  /**
   * Encrypt and backup the seed phrase
   * @param {string} password - Encryption password
   * @returns {Promise<string>} Encrypted seed (base64)
   */
  async backupSeed(password) {
    if (!this.#mnemonic) {
      throw new Error('No mnemonic available');
    }
    
    if (!password || password.length < 8) {
      throw new Error('Password must be at least 8 characters');
    }
    
    // Simple encryption using Web Crypto API
    const encoder = new TextEncoder();
    const data = encoder.encode(this.#mnemonic);
    
    // Derive key from password
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      encoder.encode(password),
      'PBKDF2',
      false,
      ['deriveBits', 'deriveKey']
    );
    
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt,
        iterations: 100000,
        hash: 'SHA-256',
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      data
    );
    
    // Combine salt + iv + encrypted data
    const combined = new Uint8Array(salt.length + iv.length + encrypted.byteLength);
    combined.set(salt, 0);
    combined.set(iv, salt.length);
    combined.set(new Uint8Array(encrypted), salt.length + iv.length);
    
    // Return as base64
    return btoa(String.fromCharCode(...combined));
  }
}

/**
 * Restore a seed from encrypted backup
 * @param {string} encryptedBackup - Base64 encrypted backup
 * @param {string} password - Decryption password
 * @returns {Promise<string>} Decrypted mnemonic
 */
export async function restoreFromBackup(encryptedBackup, password) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  
  // Decode base64
  const combined = Uint8Array.from(atob(encryptedBackup), c => c.charCodeAt(0));
  
  // Extract salt, iv, and encrypted data
  const salt = combined.slice(0, 16);
  const iv = combined.slice(16, 28);
  const encrypted = combined.slice(28);
  
  // Derive key from password
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits', 'deriveKey']
  );
  
  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    encrypted
  );
  
  return decoder.decode(decrypted);
}

export default WalletClient;
