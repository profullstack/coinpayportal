/**
 * Nano (XNO) primitives: addresses, SLIP-10 m/44'/165'/i' derivation,
 * Ed25519-blake2b signing and state-block hashing.
 */

export declare const NANO_DECIMALS: 30;
export declare const RAW_PER_XNO: bigint;
export declare const NANO_COIN_TYPE: 165;

export interface NanoStateBlock {
  type?: 'state';
  account: string;
  /** 64 hex; zeros for an open block */
  previous: string;
  representative: string;
  /** Balance AFTER this block, in raw, as a decimal string */
  balance: string;
  /** 64 hex: destination public key (send) or source block hash (receive) */
  link: string;
  signature?: string;
  work?: string;
}

export interface NanoKeyPair {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  address: string;
  path: string;
}

export interface PreparedNanoBlock {
  subtype: 'send' | 'receive' | 'open' | 'change';
  block: NanoStateBlock;
  hash: string;
}

export interface PreparedNanoTx {
  type?: 'nano';
  blocks: PreparedNanoBlock[];
}

export interface SignedNanoBlock {
  subtype: 'send' | 'receive' | 'open' | 'change';
  /** Hash recomputed locally (uppercase hex) */
  hash: string;
  block: NanoStateBlock & { signature: string };
}

export declare const nanoEd25519: {
  getPublicKey(privateKey: Uint8Array): Uint8Array;
  sign(message: Uint8Array, privateKey: Uint8Array): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
};

export declare function nanoHexToBytes(hex: string): Uint8Array;
export declare function nanoBytesToHex(bytes: Uint8Array): string;
export declare function normalizeNanoAddress(address: string): string;
export declare function nanoPublicKeyFromAddress(address: unknown): Uint8Array | null;
export declare function nanoAddressFromPublicKey(publicKey: Uint8Array): string;
export declare function isValidNanoAddress(address: unknown): boolean;
export declare function normalizeNanoBlockHash(hash: unknown): string | null;
export declare function parseNanoRaw(amount: unknown): bigint | null;
export declare function nanoPublicKey(privateKey: Uint8Array): Uint8Array;
export declare function nanoAddressFromPrivateKey(privateKey: Uint8Array): string;
export declare function signNanoBlockHash(hashHex: string, privateKey: Uint8Array): string;
export declare function verifyNanoSignature(hashHex: string, signatureHex: string, account: string): boolean;
export declare function slip10Ed25519(seed: Uint8Array, path: string): Uint8Array;
export declare function nanoDerivationPath(index?: number): string;
export declare function deriveNanoKeyPair(seed: Uint8Array, index?: number): NanoKeyPair;
export declare function hashNanoStateBlock(
  block: Pick<NanoStateBlock, 'account' | 'previous' | 'representative' | 'balance' | 'link'>
): string;
export declare function signNanoBlock(block: NanoStateBlock, privateKey: Uint8Array): NanoStateBlock & { signature: string };
export declare function signNanoPreparedBlocks(
  prepared: PreparedNanoTx,
  privateKey: Uint8Array,
  expect?: { destination?: string; amountRaw?: bigint | string; previousBalanceRaw?: bigint | string }
): SignedNanoBlock[];
export declare function xnoToRaw(xno: string | number): bigint;
export declare function rawToXno(raw: bigint | string): string;
