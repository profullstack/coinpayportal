/**
 * System Wallet Service for Payment Address Generation
 *
 * This service manages the SYSTEM's HD wallet for generating unique payment addresses.
 * The system (CoinPay) owns these wallets, NOT the merchants.
 *
 * Payment Flow:
 * 1. Customer initiates payment
 * 2. System generates a unique address from its HD wallet
 * 3. Customer pays to the system's address
 * 4. After confirmation:
 *    - System takes 0.5% commission to system wallet
 *    - System forwards 99.5% to merchant's wallet
 *
 * This ensures:
 * - CoinPay can collect commission on every transaction
 * - Each payment has a unique trackable address
 * - Merchants never receive direct payments (all go through system)
 */

import { akashAddressFromPublicKey } from '../akash';
import { getCardanoSerializationLib } from '@/lib/server/optional-deps';
import { HDKey } from '@scure/bip32';
import { generateMnemonic as bip39GenerateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import * as bitcoin from 'bitcoinjs-lib';
import { ethers } from 'ethers';
import { createHmac } from 'crypto';
import { deriveTronWallet } from '../tron/address';
import { bytesToHex as nanoBytesToHex, deriveNanoKeyPair } from '../nano';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getFeePercentage, FEE_PERCENTAGE_FREE, FEE_PERCENTAGE_PAID } from '../payments/fees';
import {
  getDerivationFamily as getDerivationFamilyImpl,
  getMaxFamilyIndex as getMaxFamilyIndexImpl,
  acquireFamilyIndex,
  bumpFamilyIndex,
} from './derivation-family';
import { assertMnemonicNotRetired, getSystemKeyGeneration } from './key-generation';
import {
  OperatorKeysLockedError,
  openPaymentAddressKey,
  readSystemMnemonicVar,
  GAS_RELAYER_EVM_VAR,
  GAS_RELAYER_TRON_VAR,
  FEE_PAYER_SOL_VAR,
  refreshOperatorState,
  sealPaymentAddressKey,
} from './operator-keys';
import { claimPoolAddress } from './address-pool';

/**
 * Supported blockchains
 */
export type SystemBlockchain =
  | 'BTC' | 'BCH' | 'ETH' | 'POL' | 'SOL'
  | 'DOGE' | 'XRP' | 'ADA' | 'BNB' | 'NANO' | 'AKT'
  | 'USDT' | 'USDT_ETH' | 'USDT_POL' | 'USDT_SOL' | 'USDT_TRON'
  | 'USDC' | 'USDC_ETH' | 'USDC_POL' | 'USDC_SOL' | 'USDC_BASE';

/**
 * Commission rates by tier
 * - Free tier (starter): 1% platform fee
 * - Paid tier (professional): 0.5% platform fee
 */
export const COMMISSION_RATE_FREE = FEE_PERCENTAGE_FREE;   // 1% for free tier
export const COMMISSION_RATE_PAID = FEE_PERCENTAGE_PAID;   // 0.5% for paid tier

/**
 * Default commission rate (legacy - uses paid tier for backward compatibility)
 * @deprecated Use getCommissionRate(isPaidTier) instead
 */
export const COMMISSION_RATE = COMMISSION_RATE_PAID;

/**
 * Get commission rate based on subscription tier
 * @param isPaidTier - Whether merchant has a paid subscription
 * @returns Commission rate (0.01 for free, 0.005 for paid)
 */
export function getCommissionRate(isPaidTier: boolean): number {
  return getFeePercentage(isPaidTier);
}

/**
 * Derivation family — a key that groups cryptocurrencies which share the
 * same HD seed AND derivation path, and therefore the same address space.
 *
 * Critical for index allocation: every EVM chain (ETH, POL, BNB, USDT_*,
 * USDC_*) derives from `m/44'/60'/0'/0/i` against the ETH mnemonic, so `i`
 * produces the SAME 0x… address regardless of which chain the merchant
 * picked. If `system_wallet_indexes` were keyed per-cryptocurrency, the
 * USDC_POL counter could sit at 0 while the ETH counter is at 50, and
 * the next USDC_POL payment would try to insert an address that already
 * exists from a prior ETH payment → unique_address violation → the
 * "all derived addresses already exist" failure observed in production.
 *
 * Same applies to the SOL family (SOL/USDT_SOL/USDC_SOL share
 * m/44'/501'/i'/0'). BTC/BCH/DOGE/XRP/ADA each have their own coin type
 * so they don't collide with anything else.
 *
 * Implementation lives in ./derivation-family so the unit tests can run
 * without dragging the heavy ethers/bitcoinjs import graph.
 */
export const getDerivationFamily = getDerivationFamilyImpl as (c: SystemBlockchain) => string;

/**
 * System wallet configuration
 */
export interface SystemWalletConfig {
  cryptocurrency: SystemBlockchain;
  mnemonic: string; // Encrypted mnemonic for the system wallet
  commission_wallet: string; // Address where commission is sent
  next_index: number; // Next available derivation index
}

/**
 * Derived payment address with private key
 */
export interface SystemDerivedAddress {
  address: string;
  privateKey: string; // Encrypted private key for forwarding
  index: number;
  derivationPath: string;
  cryptocurrency: SystemBlockchain;
}

/**
 * Payment address record
 */
export interface PaymentAddressInfo {
  payment_id: string;
  address: string;
  cryptocurrency: SystemBlockchain;
  derivation_index: number;
  encrypted_private_key: string;
  merchant_wallet: string; // Where to forward funds
  commission_wallet: string; // Where to send commission
  amount_expected: number;
  commission_amount: number;
  merchant_amount: number;
}

/**
 * The system mnemonic for a coin. Once the operator keys are sealed
 * (operator-keys.ts) this comes from the operator unlock and throws
 * OperatorKeysLockedError while locked; before that, from the environment.
 */
function getSystemMnemonic(cryptocurrency: SystemBlockchain): string {
  let envKey = `SYSTEM_MNEMONIC_${cryptocurrency}`;
  let mnemonic = readSystemMnemonicVar(envKey);

  // Chain-specific USDC falls back to the parent chain's mnemonic
  if (!mnemonic && cryptocurrency === 'USDC_ETH') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH');
  }
  if (!mnemonic && cryptocurrency === 'USDC_POL') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_POL') || readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH');
  }
  if (!mnemonic && cryptocurrency === 'USDC_SOL') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_SOL');
  }
  if (!mnemonic && cryptocurrency === 'USDC_BASE') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_BASE') || readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH');
  }
  if (!mnemonic && cryptocurrency === 'USDT_ETH') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH');
  }
  if (!mnemonic && cryptocurrency === 'USDT_POL') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_POL') || readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH');
  }
  if (!mnemonic && cryptocurrency === 'USDT_SOL') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_SOL');
  }
  // TRON derives on its own coin type (195), so reusing the ETH seed yields
  // unrelated keys; a dedicated SYSTEM_MNEMONIC_TRON wins when set.
  if (!mnemonic && cryptocurrency === 'USDT_TRON') {
    mnemonic = readSystemMnemonicVar('SYSTEM_MNEMONIC_TRON') || readSystemMnemonicVar('SYSTEM_MNEMONIC_ETH');
  }

  // POL, BNB, USDT, USDC (generic) use the same derivation as ETH, so fall back to ETH mnemonic
  if (!mnemonic && (cryptocurrency === 'POL' || cryptocurrency === 'BNB' || cryptocurrency === 'USDT' || cryptocurrency === 'USDC')) {
    envKey = 'SYSTEM_MNEMONIC_ETH';
    mnemonic = readSystemMnemonicVar(envKey);
  }

  // Akash derives on its own Cosmos coin type (118) from a BIP39 seed, so the
  // ETH system seed yields distinct AKT keys. Reuse it (like the EVM chains
  // above) unless a dedicated SYSTEM_MNEMONIC_AKT is set.
  if (!mnemonic && cryptocurrency === 'AKT') {
    envKey = 'SYSTEM_MNEMONIC_ETH';
    mnemonic = readSystemMnemonicVar(envKey);
  }

  if (!mnemonic) {
    throw new Error(
      `System mnemonic not configured for ${cryptocurrency}. ` +
        `Set SYSTEM_MNEMONIC_${cryptocurrency} environment variable.`
    );
  }

  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new Error(`Invalid system mnemonic for ${cryptocurrency}`);
  }

  // Fail closed on a leaked generation (e.g. a restored env backup).
  assertMnemonicNotRetired(mnemonic, cryptocurrency);

  return mnemonic;
}

/**
 * Get the system's platform fee wallet address (where commission is sent)
 * POL, BNB, USDT, USDC use the same address as ETH (EVM compatible)
 */
export function getCommissionWallet(cryptocurrency: SystemBlockchain): string {
  let envKey = `PLATFORM_FEE_WALLET_${cryptocurrency}`;
  let wallet = process.env[envKey];

  // Chain-specific USDC falls back to the parent chain's fee wallet
  if (!wallet && cryptocurrency === 'USDC_ETH') {
    wallet = process.env['PLATFORM_FEE_WALLET_ETH'];
  }
  if (!wallet && cryptocurrency === 'USDC_POL') {
    wallet = process.env['PLATFORM_FEE_WALLET_POL'] || process.env['PLATFORM_FEE_WALLET_ETH'];
  }
  if (!wallet && cryptocurrency === 'USDC_SOL') {
    wallet = process.env['PLATFORM_FEE_WALLET_SOL'];
  }
  if (!wallet && cryptocurrency === 'USDC_BASE') {
    wallet = process.env['PLATFORM_FEE_WALLET_BASE'] || process.env['PLATFORM_FEE_WALLET_ETH'];
  }
  if (!wallet && cryptocurrency === 'USDT_ETH') {
    wallet = process.env['PLATFORM_FEE_WALLET_ETH'];
  }
  if (!wallet && cryptocurrency === 'USDT_POL') {
    wallet = process.env['PLATFORM_FEE_WALLET_POL'] || process.env['PLATFORM_FEE_WALLET_ETH'];
  }
  if (!wallet && cryptocurrency === 'USDT_SOL') {
    wallet = process.env['PLATFORM_FEE_WALLET_SOL'];
  }
  if (!wallet && cryptocurrency === 'USDT_TRON') {
    wallet = process.env['PLATFORM_FEE_WALLET_TRON'];
  }

  // POL, BNB, USDT, USDC (generic) use the same address as ETH (EVM compatible)
  if (!wallet && (cryptocurrency === 'POL' || cryptocurrency === 'BNB' || cryptocurrency === 'USDT' || cryptocurrency === 'USDC')) {
    envKey = 'PLATFORM_FEE_WALLET_ETH';
    wallet = process.env[envKey];
  }

  if (!wallet) {
    throw new Error(
      `Platform fee wallet not configured for ${cryptocurrency}. ` +
        `Set ${envKey} environment variable.`
    );
  }

  return wallet;
}

/**
 * Derive a Bitcoin address and private key from mnemonic
 */
function deriveBitcoinWallet(
  mnemonic: string,
  index: number
): { address: string; privateKey: string } {
  const seed = mnemonicToSeedSync(mnemonic);
  const hdKey = HDKey.fromMasterSeed(seed);
  const path = `m/44'/0'/0'/0/${index}`;
  const child = hdKey.derive(path);

  if (!child.privateKey || !child.publicKey) {
    throw new Error('Failed to derive Bitcoin keys');
  }

  const { address } = bitcoin.payments.p2pkh({
    pubkey: Buffer.from(child.publicKey),
    network: bitcoin.networks.bitcoin,
  });

  if (!address) {
    throw new Error('Failed to generate Bitcoin address');
  }

  return {
    address,
    privateKey: Buffer.from(child.privateKey).toString('hex'),
  };
}

/**
 * CashAddr charset for Bitcoin Cash addresses
 */
const CASHADDR_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/**
 * Convert between bit sizes (used for CashAddr encoding)
 */
function convertBits(data: Uint8Array, fromBits: number, toBits: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const result: number[] = [];
  const maxv = (1 << toBits) - 1;

  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      result.push((acc >> bits) & maxv);
    }
  }

  if (pad) {
    if (bits > 0) {
      result.push((acc << (toBits - bits)) & maxv);
    }
  }

  return result;
}

/**
 * CashAddr polymod checksum calculation
 */
function cashAddrPolymod(values: number[]): bigint {
  const GENERATORS: bigint[] = [
    0x98f2bc8e61n,
    0x79b76d99e2n,
    0xf33e5fb3c4n,
    0xae2eabe2a8n,
    0x1e4f43e470n,
  ];

  let chk = 1n;
  for (const value of values) {
    const top = chk >> 35n;
    chk = ((chk & 0x07ffffffffn) << 5n) ^ BigInt(value);
    for (let i = 0; i < 5; i++) {
      if ((top >> BigInt(i)) & 1n) {
        chk ^= GENERATORS[i];
      }
    }
  }
  return chk;
}

/**
 * Convert a P2PKH hash160 to CashAddr format
 */
function hashToCashAddress(hash160: Buffer): string {
  // Version byte: 0x00 for P2PKH
  const versionByte = 0x00;

  // Create payload: version byte + hash160
  const payload = Buffer.concat([Buffer.from([versionByte]), hash160]);

  // Convert to 5-bit groups for base32 encoding
  const data = convertBits(payload, 8, 5, true);

  // Calculate checksum
  const prefix = 'bitcoincash';
  const prefixData: number[] = [];
  for (let i = 0; i < prefix.length; i++) {
    prefixData.push(prefix.charCodeAt(i) & 0x1f);
  }
  prefixData.push(0); // separator

  const checksumInput = [...prefixData, ...data, 0, 0, 0, 0, 0, 0, 0, 0];
  const checksum = cashAddrPolymod(checksumInput) ^ 1n;

  // Extract 8 5-bit checksum values
  const checksumData: number[] = [];
  for (let i = 0; i < 8; i++) {
    checksumData.push(Number((checksum >> BigInt(5 * (7 - i))) & 0x1fn));
  }

  // Encode to CashAddr
  let result = prefix + ':';
  for (const d of [...data, ...checksumData]) {
    result += CASHADDR_CHARSET[d];
  }

  return result;
}

/**
 * Derive a Bitcoin Cash address and private key from mnemonic
 * BCH uses coin type 145 (BIP44) and CashAddr format
 */
function deriveBitcoinCashWallet(
  mnemonic: string,
  index: number
): { address: string; privateKey: string } {
  const seed = mnemonicToSeedSync(mnemonic);
  const hdKey = HDKey.fromMasterSeed(seed);
  // BCH uses coin type 145 per BIP44
  const path = `m/44'/145'/0'/0/${index}`;
  const child = hdKey.derive(path);

  if (!child.privateKey || !child.publicKey) {
    throw new Error('Failed to derive Bitcoin Cash keys');
  }

  // Get the hash160 from P2PKH payment
  const { hash } = bitcoin.payments.p2pkh({
    pubkey: Buffer.from(child.publicKey),
    network: bitcoin.networks.bitcoin,
  });

  if (!hash) {
    throw new Error('Failed to generate Bitcoin Cash address hash');
  }

  // Convert to CashAddr format
  const address = hashToCashAddress(hash);

  return {
    address,
    privateKey: Buffer.from(child.privateKey).toString('hex'),
  };
}

/**
 * Derive an Ethereum/Polygon address and private key from mnemonic
 */
function deriveEthereumWallet(
  mnemonic: string,
  index: number
): { address: string; privateKey: string } {
  const seed = mnemonicToSeedSync(mnemonic);
  const hdKey = HDKey.fromMasterSeed(seed);
  const path = `m/44'/60'/0'/0/${index}`;
  const child = hdKey.derive(path);

  if (!child.privateKey) {
    throw new Error('Failed to derive Ethereum keys');
  }

  const privateKeyHex = '0x' + Buffer.from(child.privateKey).toString('hex');
  const wallet = new ethers.Wallet(privateKeyHex);

  return {
    address: wallet.address,
    privateKey: Buffer.from(child.privateKey).toString('hex'),
  };
}

/**
 * Base58 alphabet for Solana addresses
 */
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/**
 * Encode bytes to base58
 */
function base58Encode(bytes: Uint8Array): string {
  const digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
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
  let result = '';
  // Leading zeros
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) {
    result += BASE58_ALPHABET[0];
  }
  // Convert digits to string
  for (let i = digits.length - 1; i >= 0; i--) {
    result += BASE58_ALPHABET[digits[i]];
  }
  return result;
}

/**
 * SLIP-0010 Ed25519 key derivation
 * Derives Ed25519 keys using HMAC-SHA512 as per SLIP-0010 spec
 */
function deriveEd25519Key(seed: Buffer, path: string): { key: Buffer; chainCode: Buffer } {
  // Master key derivation
  const hmac = createHmac('sha512', 'ed25519 seed');
  hmac.update(seed);
  const I = hmac.digest();
  let key = I.subarray(0, 32);
  let chainCode = I.subarray(32);

  // Parse path
  const segments = path.split('/').slice(1); // Remove 'm'
  
  for (const segment of segments) {
    const hardened = segment.endsWith("'");
    const indexStr = hardened ? segment.slice(0, -1) : segment;
    const index = parseInt(indexStr, 10);
    
    if (hardened) {
      // Hardened derivation
      const data = Buffer.alloc(37);
      data[0] = 0;
      key.copy(data, 1);
      data.writeUInt32BE(index + 0x80000000, 33);
      
      const hmacChild = createHmac('sha512', chainCode);
      hmacChild.update(data);
      const childI = hmacChild.digest();
      key = childI.subarray(0, 32);
      chainCode = childI.subarray(32);
    } else {
      throw new Error('Ed25519 only supports hardened derivation');
    }
  }

  return { key, chainCode };
}

/**
 * Simple Ed25519 public key derivation using Node.js crypto
 * Note: This is a simplified implementation for address generation
 */
async function getEd25519PublicKey(privateKey: Buffer): Promise<Buffer> {
  // Use Node.js crypto for Ed25519
  const { createPrivateKey, createPublicKey } = await import('crypto');
  
  // Create a proper Ed25519 private key
  const privateKeyObj = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'), // ASN.1 prefix for Ed25519 private key
      privateKey
    ]),
    format: 'der',
    type: 'pkcs8'
  });
  
  // Derive public key
  const publicKeyObj = createPublicKey(privateKeyObj);
  const publicKeyDer = publicKeyObj.export({ format: 'der', type: 'spki' });
  
  // Extract raw public key (last 32 bytes of DER encoding)
  return Buffer.from(publicKeyDer.subarray(-32));
}

/**
 * Derive a Solana address and private key from mnemonic
 * Uses SLIP-0010 Ed25519 derivation (no external dependencies with ws issues)
 */
async function deriveSolanaWallet(
  mnemonic: string,
  index: number
): Promise<{ address: string; privateKey: string }> {
  const seedUint8 = mnemonicToSeedSync(mnemonic);
  const seed = Buffer.from(seedUint8);
  const path = `m/44'/501'/${index}'/0'`;
  const { key } = deriveEd25519Key(seed, path);

  // Get public key using Node.js crypto
  const publicKey = await getEd25519PublicKey(key);

  return {
    address: base58Encode(publicKey),
    privateKey: key.toString('hex'),
  };
}

/**
 * Derive a Dogecoin address and private key from mnemonic
 * DOGE uses coin type 3 (BIP44)
 */
function deriveDogecoinWallet(
  mnemonic: string,
  index: number
): { address: string; privateKey: string } {
  const seed = mnemonicToSeedSync(mnemonic);
  const hdKey = HDKey.fromMasterSeed(seed);
  // DOGE uses coin type 3 per BIP44
  const path = `m/44'/3'/0'/0/${index}`;
  const child = hdKey.derive(path);

  if (!child.privateKey || !child.publicKey) {
    throw new Error('Failed to derive Dogecoin keys');
  }

  // DOGE uses P2PKH with version byte 0x1e (30)
  const pubkeyHash = bitcoin.crypto.hash160(Buffer.from(child.publicKey));
  const versionByte = Buffer.from([0x1e]); // DOGE mainnet P2PKH
  const payload = Buffer.concat([versionByte, pubkeyHash]);
  
  // Double SHA256 for checksum
  const checksum = bitcoin.crypto.hash256(payload).subarray(0, 4);
  const addressBytes = Buffer.concat([payload, checksum]);
  
  const address = base58Encode(addressBytes);

  return {
    address,
    privateKey: Buffer.from(child.privateKey).toString('hex'),
  };
}

/**
 * XRP Base58 alphabet (different from standard)
 */
const XRP_ALPHABET = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';

/**
 * Base58 encode with custom alphabet (for XRP)
 */
function base58EncodeWithAlphabet(bytes: Uint8Array, alphabet: string): string {
  const digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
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
  let result = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) {
    result += alphabet[0];
  }
  for (let i = digits.length - 1; i >= 0; i--) {
    result += alphabet[digits[i]];
  }
  return result;
}

/**
 * Derive an XRP address and private key from mnemonic
 * XRP uses coin type 144 (BIP44)
 */
function deriveXRPWallet(
  mnemonic: string,
  index: number
): { address: string; privateKey: string } {
  const seed = mnemonicToSeedSync(mnemonic);
  const hdKey = HDKey.fromMasterSeed(seed);
  // XRP uses coin type 144 per BIP44
  const path = `m/44'/144'/0'/0/${index}`;
  const child = hdKey.derive(path);

  if (!child.privateKey || !child.publicKey) {
    throw new Error('Failed to derive XRP keys');
  }

  // XRP uses RIPEMD160(SHA256(pubkey)) with version byte 0x00
  const pubkeyHash = bitcoin.crypto.hash160(Buffer.from(child.publicKey));
  const versionByte = Buffer.from([0x00]); // XRP mainnet
  const payload = Buffer.concat([versionByte, pubkeyHash]);
  
  // XRP uses a different checksum: first 4 bytes of SHA256(SHA256(payload))
  const checksum = bitcoin.crypto.hash256(payload).subarray(0, 4);
  const addressBytes = Buffer.concat([payload, checksum]);
  
  // XRP uses base58 with a different alphabet
  const address = base58EncodeWithAlphabet(addressBytes, XRP_ALPHABET);

  return {
    address,
    privateKey: Buffer.from(child.privateKey).toString('hex'),
  };
}

/**
 * Derive a Cardano address and private key from mnemonic (simplified)
 * ADA uses coin type 1815 (BIP44)
 * Note: Full Cardano address derivation is complex (uses Ed25519-BIP32)
 * This generates a simplified enterprise address for receiving
 */
async function deriveCardanoWallet(
  mnemonic: string,
  index: number
): Promise<{ address: string; privateKey: string }> {
  const seedUint8 = mnemonicToSeedSync(mnemonic);
  const seed = Buffer.from(seedUint8);
  // Cardano uses coin type 1815
  const path = `m/44'/1815'/${index}'/0'`;
  const { key } = deriveEd25519Key(seed, path);

  // L5-02: this used to return `addr1_${pubkeyHex.slice(0,40)}...` — a
  // placeholder, ellipsis and all, that is not a Cardano address in any sense.
  // Production has been handing these out since February 2026; five were issued
  // and none was ever paid, because no wallet will accept a malformed address.
  //
  // It was never a "simplified" address, it was an unusable one, and this is
  // the *custodial* wallet — the address a customer is told to pay.
  //
  // The forwarding side was fine all along: `CardanoProvider.sendTransaction`
  // builds and submits real transactions with cardano-serialization-lib, which
  // is already a dependency. Only generation was a stub, so the rail was broken
  // at exactly one end.
  //
  // An enterprise address (payment credential, no staking part) is the right
  // shape for a receive-and-forward address: it needs no stake registration and
  // the spend path derives the key hash from `to_bytes().slice(1, 29)`, which is
  // precisely the payment key hash an enterprise address carries.
  const CardanoWasm = await getCardanoSerializationLib();

  const privateKeyObj = CardanoWasm.PrivateKey.from_normal_bytes(key);
  const publicKeyObj = privateKeyObj.to_public();

  const address = CardanoWasm.EnterpriseAddress.new(
    CardanoWasm.NetworkInfo.mainnet().network_id(),
    CardanoWasm.Credential.from_keyhash(publicKeyObj.hash())
  )
    .to_address()
    .to_bech32();

  return {
    address,
    privateKey: key.toString('hex'),
  };
}

/**
 * Derive a unique payment address from the system's HD wallet
 */
/**
 * BIP44 account 1 is reserved for the gas relayer.
 *
 * Payment addresses live at `m/44'/60'/0'/0/{index}` with the index handed out
 * by the family counter, so the relayer must not sit anywhere in that account —
 * a counter that ever reached the relayer's index would hand a customer the
 * wallet holding the platform's gas float. Account 1 is a space the counter
 * can never enter.
 */
export const GAS_RELAYER_DERIVATION_PATH = "m/44'/60'/1'/0/0";

/**
 * Derive the EVM gas relayer for a chain.
 *
 * From SYSTEM_MNEMONIC_GAS_RELAYER_EVM when the operator vault has one (see
 * rotateGasRelayerMnemonic), else the chain's payment mnemonic, BIP44 account 1. This is the wallet that
 * pays gas on behalf of derived addresses that hold only tokens.
 */
export function deriveGasRelayerWallet(
  cryptocurrency: SystemBlockchain,
): { address: string; privateKey: string } {
  // A relayer key of its own (sealed in the operator vault) wins over the
  // payment mnemonic, so a leaked payment seed no longer reaches the gas float.
  const mnemonic = readSystemMnemonicVar(GAS_RELAYER_EVM_VAR) || getSystemMnemonic(cryptocurrency);
  const seed = mnemonicToSeedSync(mnemonic);
  const hdKey = HDKey.fromMasterSeed(seed);
  const child = hdKey.derive(GAS_RELAYER_DERIVATION_PATH);

  if (!child.privateKey) {
    throw new Error(`Failed to derive gas relayer for ${cryptocurrency}`);
  }

  const privateKeyHex = Buffer.from(child.privateKey).toString('hex');
  return {
    address: new ethers.Wallet(`0x${privateKeyHex}`).address,
    privateKey: privateKeyHex,
  };
}

/** USDT on TRON settles only once the platform's TRON fee wallet is configured. */
export function isUsdtTronEnabled(): boolean {
  return Boolean(process.env.PLATFORM_FEE_WALLET_USDT_TRON || process.env.PLATFORM_FEE_WALLET_TRON);
}

/**
 * The TRON gas relayer: account 1 of the TRON derivation, so it can never be
 * handed out as a payment address (those live on account 0). It pays the
 * energy for every USDT (TRC-20) sweep and must hold TRX.
 */
export const TRON_RELAYER_DERIVATION_PATH = "m/44'/195'/1'/0/0";

export function deriveTronRelayerWallet(): { address: string; privateKey: string } {
  // A key of its own (SYSTEM_MNEMONIC_GAS_RELAYER_TRON, sealed in the operator
  // vault since generation 3) wins over the payment seed.
  const mnemonic = readSystemMnemonicVar(GAS_RELAYER_TRON_VAR) || getSystemMnemonic('USDT_TRON');
  const { address, privateKey } = deriveTronWallet(mnemonic, 0, 1);
  return { address, privateKey };
}

/**
 * The Solana fee payer: pays the network fee and the rent for a recipient's
 * token account when a USDC/USDT deposit on Solana is forwarded or an escrow
 * settles. Those deposit addresses only ever receive the token, so they hold
 * no SOL of their own. Payment addresses derive on m/44'/501'/i'/0'; the fee
 * payer sits on change branch 1 of account 0, which that counter never
 * reaches. It must hold SOL.
 */
export const SOLANA_FEE_PAYER_DERIVATION_PATH = "m/44'/501'/0'/1'";

export async function deriveSolanaFeePayer(): Promise<{ address: string; privateKey: string }> {
  // A key of its own (SYSTEM_MNEMONIC_FEE_PAYER_SOL, sealed in the operator
  // vault since generation 3) wins over the SOL payment seed.
  const mnemonic = readSystemMnemonicVar(FEE_PAYER_SOL_VAR) || getSystemMnemonic('SOL');
  return solanaFeePayerFrom(mnemonic);
}

async function solanaFeePayerFrom(mnemonic: string): Promise<{ address: string; privateKey: string }> {
  const seed = Buffer.from(mnemonicToSeedSync(mnemonic));
  const { key } = deriveEd25519Key(seed, SOLANA_FEE_PAYER_DERIVATION_PATH);
  const publicKey = await getEd25519PublicKey(key);
  return { address: base58Encode(publicKey), privateKey: key.toString('hex') };
}

export interface LegacyFloatKey {
  kind: 'evm_relayer' | 'tron_relayer' | 'sol_fee_payer';
  address: string;
  /** hex: secp256k1 key (EVM/TRON) or the 32-byte ed25519 seed (Solana). */
  privateKey: string;
}

/**
 * The gas floats of a previous generation, from its mnemonics (see
 * legacyMnemonics() in operator-keys.ts): the EVM relayer (account 1 of each
 * distinct EVM payment seed), the TRON relayer and the Solana fee payer, as
 * they derived from the payment seeds before they had keys of their own.
 * Only for draining them.
 */
export async function deriveLegacyFloatKeys(legacy: ReadonlyMap<string, string>): Promise<LegacyFloatKey[]> {
  const out: LegacyFloatKey[] = [];
  const seen = new Set<string>();
  const push = (k: LegacyFloatKey) => {
    if (seen.has(k.kind + k.address)) return;
    seen.add(k.kind + k.address);
    out.push(k);
  };
  const get = (n: string) => legacy.get(n) || undefined;
  // Always the payment-seed derivations: float keys of their own are carried
  // over by a rotation, so what a payment seed derived is the older float.
  for (const n of ['SYSTEM_MNEMONIC_ETH', 'SYSTEM_MNEMONIC_POL', 'SYSTEM_MNEMONIC_BASE', 'SYSTEM_MNEMONIC_BNB']) {
    const m = get(n);
    if (!m) continue;
    const child = HDKey.fromMasterSeed(mnemonicToSeedSync(m)).derive(GAS_RELAYER_DERIVATION_PATH);
    if (!child.privateKey) continue;
    const hex = Buffer.from(child.privateKey).toString('hex');
    push({ kind: 'evm_relayer', address: new ethers.Wallet(`0x${hex}`).address, privateKey: hex });
  }
  const tron = get('SYSTEM_MNEMONIC_TRON') || get('SYSTEM_MNEMONIC_ETH');
  if (tron) {
    const { address, privateKey } = deriveTronWallet(tron, 0, 1);
    push({ kind: 'tron_relayer', address, privateKey });
  }
  const sol = get('SYSTEM_MNEMONIC_SOL');
  if (sol) push({ kind: 'sol_fee_payer', ...(await solanaFeePayerFrom(sol)) });
  return out;
}

export async function deriveSystemPaymentAddress(
  cryptocurrency: SystemBlockchain,
  index: number
): Promise<SystemDerivedAddress> {
  const mnemonic = getSystemMnemonic(cryptocurrency);
  let wallet: { address: string; privateKey: string };
  let derivationPath: string;

  switch (cryptocurrency) {
    case 'BTC':
      wallet = deriveBitcoinWallet(mnemonic, index);
      derivationPath = `m/44'/0'/0'/0/${index}`;
      break;
    case 'BCH':
      wallet = deriveBitcoinCashWallet(mnemonic, index);
      derivationPath = `m/44'/145'/0'/0/${index}`;
      break;
    case 'ETH':
    case 'POL':
    case 'BNB':
    case 'USDT':
    case 'USDT_ETH':
    case 'USDT_POL':
    case 'USDC':
    case 'USDC_ETH':
    case 'USDC_POL':
    case 'USDC_BASE':
      wallet = deriveEthereumWallet(mnemonic, index);
      derivationPath = `m/44'/60'/0'/0/${index}`;
      break;
    case 'SOL':
    case 'USDT_SOL':
    case 'USDC_SOL':
      wallet = await deriveSolanaWallet(mnemonic, index);
      derivationPath = `m/44'/501'/${index}'/0'`;
      break;
    case 'DOGE':
      wallet = deriveDogecoinWallet(mnemonic, index);
      derivationPath = `m/44'/3'/0'/0/${index}`;
      break;
    case 'XRP':
      wallet = deriveXRPWallet(mnemonic, index);
      derivationPath = `m/44'/144'/0'/0/${index}`;
      break;
    case 'ADA':
      wallet = await deriveCardanoWallet(mnemonic, index);
      derivationPath = `m/44'/1815'/${index}'/0'`;
      break;
    case 'USDT_TRON': {
      const tron = deriveTronWallet(mnemonic, index);
      wallet = { address: tron.address, privateKey: tron.privateKey };
      derivationPath = tron.derivationPath;
      break;
    }
    case 'NANO': {
      // SLIP-10 ed25519 m/44'/165'/i' (the Nano wallet standard). Private key
      // is stored as 64 hex chars like the other chains.
      const nano = deriveNanoKeyPair(mnemonicToSeedSync(mnemonic), index);
      wallet = { address: nano.address, privateKey: nanoBytesToHex(nano.privateKey).toLowerCase() };
      derivationPath = nano.path;
      break;
    }
    case 'AKT': {
      // Cosmos secp256k1 m/44'/118'/0'/0/i, bech32 'akash'. Private key 64 hex.
      derivationPath = `m/44'/118'/0'/0/${index}`;
      const child = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic)).derive(derivationPath);
      if (!child.privateKey || !child.publicKey) throw new Error('Failed to derive AKT system key');
      // @scure/bip32 publicKey is the 33-byte compressed secp256k1 point.
      wallet = {
        address: akashAddressFromPublicKey(child.publicKey),
        privateKey: Buffer.from(child.privateKey).toString('hex'),
      };
      break;
    }
    default:
      throw new Error(`Unsupported cryptocurrency: ${cryptocurrency}`);
  }

  return {
    address: wallet.address,
    privateKey: wallet.privateKey,
    index,
    derivationPath,
    cryptocurrency,
  };
}

export interface MintedSystemAddress {
  address: string;
  index: number;
  derivationPath: string;
  keyGeneration: number;
  /** What goes in payment_addresses.encrypted_private_key. */
  storedKey: string;
  fromPool: boolean;
}

/**
 * One fresh deposit address with its stored key, for payments and escrows.
 *
 *  - operator keys not sealed yet: derive from the env mnemonic, key under
 *    ENCRYPTION_KEY (unchanged behaviour);
 *  - sealed and unlocked: derive now, key sealed to the operator vault;
 *  - sealed and locked: claim a pre-derived address from the pool.
 */
export async function mintSystemAddress(
  supabase: SupabaseClient,
  cryptocurrency: SystemBlockchain
): Promise<MintedSystemAddress> {
  const { sealed, unlocked } = await refreshOperatorState();
  if (sealed && !unlocked) {
    const pooled = await claimPoolAddress(supabase, cryptocurrency);
    if (!pooled) {
      throw new OperatorKeysLockedError(`${cryptocurrency} payments are temporarily unavailable; please choose another coin`);
    }
    return {
      address: pooled.address,
      index: pooled.derivation_index,
      derivationPath: pooled.derivation_path,
      keyGeneration: pooled.key_generation,
      storedKey: pooled.sealed_private_key,
      fromPool: true,
    };
  }
  const index = await acquireFamilyIndex(supabase, cryptocurrency);
  const derived = await deriveSystemPaymentAddress(cryptocurrency, index);
  return {
    address: derived.address,
    index,
    derivationPath: derived.derivationPath,
    keyGeneration: getSystemKeyGeneration(),
    storedKey: await sealPaymentAddressKey(derived.address, derived.privateKey),
    fromPool: false,
  };
}

// Re-export the implementation from ./derivation-family for any old call
// sites that imported `getMaxFamilyIndex` from this file.
const getMaxFamilyIndex = getMaxFamilyIndexImpl;

/**
 * Generate a unique payment address for a new payment
 * This is the main function called when creating a payment
 *
 * @param supabase - Supabase client
 * @param paymentId - Payment ID
 * @param businessId - Business ID
 * @param cryptocurrency - Cryptocurrency type
 * @param merchantWallet - Merchant's wallet address
 * @param amountCrypto - Amount in cryptocurrency
 * @param isPaidTier - Whether merchant has a paid subscription (affects commission rate)
 */
export async function generatePaymentAddress(
  supabase: SupabaseClient,
  paymentId: string,
  businessId: string,
  cryptocurrency: SystemBlockchain,
  merchantWallet: string,
  amountCrypto: number,
  isPaidTier: boolean = true // Default to paid tier for backward compatibility
): Promise<{
  success: boolean;
  address?: string;
  paymentInfo?: PaymentAddressInfo;
  error?: string;
}> {
  // Prevent wallet creation in test environments
  if ((process.env.NODE_ENV === 'test' || process.env.VITEST) && process.env.BLOCK_WALLET_CREATION_IN_TESTS === '1') {
    return { success: false, error: 'Wallet creation blocked in test environment' };
  }

  try {
    // Get commission wallet
    const commissionWallet = getCommissionWallet(cryptocurrency);

    // Calculate commission and merchant amounts based on subscription tier
    const commissionRate = getCommissionRate(isPaidTier);
    const commissionAmount = amountCrypto * commissionRate;
    const merchantAmount = amountCrypto - commissionAmount;

    // Mint the address: derived now (operator keys unlocked, or not sealed
    // yet), or claimed from the pre-derived pool while they are locked. The
    // per-address key is sealed to the operator vault once it exists.
    // Duplicates (a counter behind reality, or a pooled address minted again)
    // retry with the next address.
    let minted: MintedSystemAddress | null = null;
    let inserted = false;

    for (let retryAttempt = 0; retryAttempt < 5; retryAttempt++) {
      try {
        minted = await mintSystemAddress(supabase, cryptocurrency);
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : 'Failed to acquire wallet index',
        };
      }

      const { error: insertError } = await supabase
        .from('payment_addresses')
        .insert({
          payment_id: paymentId,
          business_id: businessId,
          cryptocurrency,
          address: minted.address,
          derivation_index: minted.index,
          derivation_path: minted.derivationPath,
          key_generation: minted.keyGeneration,
          encrypted_private_key: minted.storedKey,
          merchant_wallet: merchantWallet,
          commission_wallet: commissionWallet,
          amount_expected: amountCrypto,
          commission_amount: commissionAmount,
          merchant_amount: merchantAmount,
          is_used: false,
        });

      if (!insertError) {
        inserted = true;
        break;
      }

      // If duplicate address, jump the family counter past every existing
      // address in this family and mint again. This handles the case where
      // the family counter is behind reality (e.g. it was just initialized
      // or another process raced ahead) and prevents the loop from
      // re-trying indexes that are already taken.
      if (insertError.message?.includes('unique') || insertError.code === '23505') {
        if (!minted.fromPool) {
          const maxIdx = await getMaxFamilyIndex(supabase, cryptocurrency);
          await bumpFamilyIndex(supabase, cryptocurrency, Math.max(minted.index + 1, maxIdx + 1));
        }
        continue;
      }

      // Non-duplicate error — bail
      return {
        success: false,
        error: `Failed to store payment address: ${insertError.message}`,
      };
    }

    if (!inserted || !minted) {
      return {
        success: false,
        error: 'Failed to store payment address after retries — all derived addresses already exist',
      };
    }

    const finalAddress = minted.address;
    const finalIndex = minted.index;
    const finalPrivateKey = minted.storedKey;
    const paymentInfo_base = {
      payment_id: paymentId,
      address: finalAddress,
      cryptocurrency,
      derivation_index: finalIndex,
      encrypted_private_key: finalPrivateKey,
      merchant_wallet: merchantWallet,
      commission_wallet: commissionWallet,
      amount_expected: amountCrypto,
      commission_amount: commissionAmount,
      merchant_amount: merchantAmount,
    };

    const paymentInfo: PaymentAddressInfo = {
      ...paymentInfo_base,
      address: finalAddress,
      derivation_index: finalIndex,
      encrypted_private_key: finalPrivateKey,
    };

    // Update the payment record with the generated address
    await supabase
      .from('payments')
      .update({ payment_address: finalAddress })
      .eq('id', paymentId);

    return {
      success: true,
      address: finalAddress,
      paymentInfo,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to generate payment address',
    };
  }
}

/**
 * Get the private key for a payment address (for forwarding)
 */
export async function getPaymentPrivateKey(
  supabase: SupabaseClient,
  paymentId: string
): Promise<{ success: boolean; privateKey?: string; error?: string; code?: string }> {
  try {
    const { data, error } = await supabase
      .from('payment_addresses')
      .select('id, address, encrypted_private_key')
      .eq('payment_id', paymentId)
      .single();

    if (error || !data) {
      return {
        success: false,
        error: 'Payment address not found',
      };
    }

    // Sealed to the operator vault (needs an operator unlock), or a legacy
    // ENCRYPTION_KEY row (re-sealed on this use once the vault exists).
    const privateKey = await openPaymentAddressKey(data, (sealed) =>
      Promise.resolve(supabase.from('payment_addresses').update({ encrypted_private_key: sealed }).eq('id', data.id)),
    );

    return {
      success: true,
      privateKey,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get private key',
      ...(error instanceof OperatorKeysLockedError || (error as { code?: string })?.code === 'vault_locked' ? { code: 'operator_locked' } : {}),
    };
  }
}

/**
 * Get payment address info for forwarding
 */
export async function getPaymentAddressInfo(
  supabase: SupabaseClient,
  paymentId: string
): Promise<{ success: boolean; info?: PaymentAddressInfo; error?: string }> {
  try {
    const { data, error } = await supabase
      .from('payment_addresses')
      .select('*')
      .eq('payment_id', paymentId)
      .single();

    if (error || !data) {
      return {
        success: false,
        error: 'Payment address not found',
      };
    }

    return {
      success: true,
      info: data as PaymentAddressInfo,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get payment info',
    };
  }
}

/**
 * Calculate commission and merchant amounts based on subscription tier
 * @param totalAmount - Total payment amount
 * @param isPaidTier - Whether merchant has a paid subscription
 * @returns Commission and merchant amounts
 */
export function calculateTieredSplit(
  totalAmount: number,
  isPaidTier: boolean
): { commission: number; merchant: number; commissionRate: number } {
  const commissionRate = getCommissionRate(isPaidTier);
  const commission = totalAmount * commissionRate;
  const merchant = totalAmount - commission;
  return { commission, merchant, commissionRate };
}

/**
 * Calculate commission and merchant amounts
 * Uses paid tier rate for backward compatibility
 * @deprecated Use calculateTieredSplit(totalAmount, isPaidTier) instead
 */
export function calculateSplit(
  totalAmount: number
): { commission: number; merchant: number } {
  const { commission, merchant } = calculateTieredSplit(totalAmount, true);
  return { commission, merchant };
}

/**
 * Generate a new system mnemonic (for initial setup only)
 * This should be run once per cryptocurrency and stored securely
 */
export function generateSystemMnemonic(): string {
  return bip39GenerateMnemonic(wordlist, 256); // 24 words for extra security
}

/**
 * Whether an address is one of the platform's own fee wallets.
 *
 * Used to refuse a caller-supplied payee that points the merchant leg at a
 * platform wallet — that makes the two legs of a split indistinguishable and
 * breaks custody reconciliation.
 */
export function isPlatformFeeWallet(address: string): boolean {
  const needle = address.trim().toLowerCase();
  if (!needle) return false;

  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('PLATFORM_FEE_WALLET_')) continue;
    if (typeof value === 'string' && value.trim().toLowerCase() === needle) return true;
  }
  return false;
}
