/**
 * Web Wallet Transaction Broadcast Service
 *
 * Receives signed transactions from the client and broadcasts
 * them to the appropriate blockchain network.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { WalletChain } from './identity';
import { isValidChain } from './identity';
import { checkTransactionAllowed } from './settings';
import { evmRpcCall } from './evm-rpc';
import { AKASH_EXPLORER_TX, akashSignedTxMatches, akashTxProblem, broadcastAkashTx, type AkashUnsignedTx } from '@/lib/akash';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bindNanoSignedTx, verifyNanoChain, NANO_EXPLORER_BLOCK, type NanoUnsignedTx } from './nano';
import { createNanoRpc, publishNanoBlock, type NanoRpcCall, type NanoStateBlock } from '@/lib/nano';

/** Truncate an address for safe logging */
function truncAddr(addr: string): string {
  if (!addr || addr.length <= 12) return addr || '';
  return `${addr.slice(0, 8)}...${addr.slice(-4)}`;
}

// ──────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────

export interface BroadcastInput {
  /** ID of the prepared transaction */
  tx_id: string;
  /** Signed transaction hex (EVM/BTC), base64 (SOL) or JSON (NANO, see ./nano.ts) */
  signed_tx: string;
  chain: string;
}

export interface BroadcastResult {
  tx_hash: string;
  chain: WalletChain;
  status: 'pending' | 'confirming';
  explorer_url: string;
}

// ──────────────────────────────────────────────
// Explorer URLs
// ──────────────────────────────────────────────

const EXPLORER_URLS: Record<string, string> = {
  BTC: 'https://blockstream.info/tx/',
  BCH: 'https://blockchair.com/bitcoin-cash/transaction/',
  ETH: 'https://etherscan.io/tx/',
  POL: 'https://polygonscan.com/tx/',
  SOL: 'https://explorer.solana.com/tx/',
  USDC_ETH: 'https://etherscan.io/tx/',
  USDC_POL: 'https://polygonscan.com/tx/',
  USDC_SOL: 'https://explorer.solana.com/tx/',
  // A token variant needs its own row: the lookup falls back to '' and the
  // caller then hands the user a bare transaction hash where a link belongs.
  // Silent, and invisible until someone clicks it.
  USDC_BASE: 'https://basescan.org/tx/',
  USDT_ETH: 'https://etherscan.io/tx/',
  USDT_POL: 'https://polygonscan.com/tx/',
  USDT_SOL: 'https://explorer.solana.com/tx/',
  NANO: NANO_EXPLORER_BLOCK,
  AKT: AKASH_EXPLORER_TX,
};

// ──────────────────────────────────────────────
// RPC Endpoints
// ──────────────────────────────────────────────

function getRpcEndpoints(): Record<string, string> {
  return {
    BTC: process.env.BITCOIN_RPC_URL || 'https://blockstream.info/api',
    ETH: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    POL: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
    SOL: process.env.NEXT_PUBLIC_SOLANA_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    BASE: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
  };
}

// ──────────────────────────────────────────────
// Retry Logic
// ──────────────────────────────────────────────

/** Max number of broadcast retries */
const MAX_RETRIES = 3;

/** Base delay between retries (ms). Doubled on each retry. */
const RETRY_BASE_DELAY_MS = 1000;

/**
 * Retry an async operation with exponential backoff.
 * Only retries on transient errors (network failures, 5xx).
 * Does NOT retry on validation errors (4xx, RPC errors like "nonce too low").
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  retries = MAX_RETRIES
): Promise<T> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const msg = err.message || '';
      // Don't retry validation / permanent errors
      if (
        msg.includes('nonce too low') ||
        msg.includes('already known') ||
        msg.includes('insufficient funds') ||
        msg.includes('TATUM_API_KEY required') ||
        msg.includes('Invalid transaction') ||
        // A rejected simulation is the chain's deterministic verdict on this
        // exact signed transaction: an empty wallet, an aged-out blockhash, a
        // failing instruction. Re-sending the identical bytes cannot change the
        // answer, so retrying only costs the payer ~7s of backoff and spends
        // four RPC calls where one would do — across a large batch, enough to
        // help exhaust the endpoint we are already rationing.
        msg.includes('simulation failed') ||
        msg.includes('enough SOL') ||
        msg.includes('blockhash expired') ||
        attempt === retries
      ) {
        throw err;
      }
      // Wait with exponential backoff
      await new Promise((r) => setTimeout(r, RETRY_BASE_DELAY_MS * Math.pow(2, attempt)));
    }
  }
  throw lastError;
}

// ──────────────────────────────────────────────
// Chain-specific Broadcasters
// ──────────────────────────────────────────────

/**
 * Broadcast a signed BTC transaction via Blockstream API.
 */
async function broadcastBTC(signedTxHex: string): Promise<string> {
  const resp = await fetch('https://blockstream.info/api/tx', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: signedTxHex,
  });

  if (!resp.ok) {
    const error = await resp.text();
    throw new Error(`BTC broadcast failed: ${error}`);
  }

  return await resp.text(); // Returns txid
}

/**
 * Broadcast a signed BCH transaction via Tatum API.
 */
async function broadcastBCH(signedTxHex: string): Promise<string> {
  const tatumKey = process.env.TATUM_API_KEY;
  if (!tatumKey) {
    throw new Error('TATUM_API_KEY required for BCH broadcast');
  }

  const resp = await fetch('https://api.tatum.io/v3/bcash/broadcast', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': tatumKey,
    },
    body: JSON.stringify({ txData: signedTxHex }),
  });

  if (!resp.ok) {
    const error = await resp.text();
    throw new Error(`BCH broadcast failed: ${error}`);
  }

  const data = await resp.json();
  return data.txId;
}

/**
 * Broadcast a signed EVM transaction via eth_sendRawTransaction.
 */
async function broadcastEVM(signedTxHex: string, chain: string): Promise<string> {
  // Ensure 0x prefix
  const txHex = signedTxHex.startsWith('0x') ? signedTxHex : '0x' + signedTxHex;

  // Failover is safe here. It only happens when a provider fails at the
  // TRANSPORT level (unreachable, or a non-2xx status), never on a chain-level
  // rejection. The blob is already signed, so if a provider did accept it
  // before the connection broke, the next one computes the SAME transaction
  // hash and answers "already known" — which callers treat as success rather
  // than as a double spend. A rejection from the chain itself (nonce too low,
  // underpriced) is returned, not retried: every provider would repeat it.
  const data = await evmRpcCall(chain, 'eth_sendRawTransaction', [txHex]);

  if (data.error) {
    const msg = data.error.message || '';

    // "already known" / "known transaction" means the node ALREADY HAS these
    // exact signed bytes: the broadcast succeeded, possibly on an earlier
    // attempt whose response we never saw. Treating it as a failure marked a
    // row `failed` while the money moved on-chain — the worst of both records.
    //
    // No second send happens here and none is needed; we only have to report
    // the hash, and for a signed transaction that is just keccak256 of the
    // bytes we already hold, so it can be computed without asking anyone.
    if (/already known|known transaction/i.test(msg)) {
      console.warn(`[Broadcast] ${chain}: node already had this transaction — treating as sent`);
      return evmTxHashOf(txHex);
    }

    throw new Error(`EVM broadcast error: ${msg}`);
  }

  return data.result as string; // Returns tx hash
}

/** The transaction hash of an already-signed EVM transaction: keccak256(raw bytes). */
function evmTxHashOf(rawTxHex: string): string {
  const hex = rawTxHex.startsWith('0x') ? rawTxHex.slice(2) : rawTxHex;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return (
    '0x' +
    Array.from(keccak_256(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
  );
}

/**
 * Broadcast a signed SOL transaction via sendTransaction.
 */
async function broadcastSOL(signedTxBase64: string, rpcUrl: string): Promise<string> {
  const resp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'sendTransaction',
      params: [
        signedTxBase64,
        { encoding: 'base64', preflightCommitment: 'confirmed' },
      ],
      id: 1,
    }),
  });

  if (!resp.ok) {
    throw new Error(`SOL broadcast failed: ${resp.status}`);
  }

  const data = await resp.json();
  if (data.error) {
    throw new Error(`SOL broadcast error: ${describeSolError(data.error)}`);
  }

  return data.result; // Returns signature
}

/**
 * Turn a Solana RPC error into something a payer can act on.
 *
 * `error.message` for a rejected transaction is always the same sentence —
 * "Transaction simulation failed" — regardless of whether the wallet is short
 * on SOL, the blockhash aged out, or the account does not exist. The reason is
 * in `error.data`, which we used to discard, so every distinct cause reached
 * the payer as one indistinguishable failure they could do nothing about.
 */
function describeSolError(error: {
  message?: string;
  data?: { err?: unknown; logs?: string[] };
}): string {
  const base = error.message || 'unknown error';
  const err = error.data?.err;
  const logs = error.data?.logs ?? [];

  // The common causes are worth naming outright rather than making someone
  // read program logs to discover their wallet is empty.
  const haystack = `${JSON.stringify(err ?? '')} ${logs.join(' ')}`;
  if (/InsufficientFundsForRent|insufficient lamports|InsufficientFunds/i.test(haystack)) {
    // "wallet" was misleading: the constraint is the single sending address, and
    // the balance shown for a chain is the sum of every address derived on it.
    return (
      `${base}: the sending address does not have enough SOL to cover this transfer ` +
      `plus fees — a chain's displayed balance is the total across every derived address, ` +
      `not what one address holds`
    );
  }
  if (/BlockhashNotFound/i.test(haystack)) {
    return `${base}: the transaction's blockhash expired before it was broadcast — try again`;
  }
  if (/AccountNotFound|could not find account/i.test(haystack)) {
    return `${base}: the sending account does not exist on chain yet`;
  }

  // Anything else: pass through what the chain actually said, so an unfamiliar
  // failure is still diagnosable from the payer's screen and the server log.
  const detail = [
    err !== undefined && err !== null ? JSON.stringify(err) : null,
    logs.length > 0 ? logs.slice(-3).join(' | ') : null,
  ]
    .filter(Boolean)
    .join(' — ');

  return detail ? `${base}: ${detail}` : base;
}

// ──────────────────────────────────────────────
// Unified Broadcast
// ──────────────────────────────────────────────

/**
 * Broadcast a signed transaction.
 * Validates the prepared tx exists and is not expired, then broadcasts.
 */

/**
 * Confirm the signed transaction actually matches the one that was prepared.
 *
 * The prepare step records from/to/amount and hands back a tx_id. Broadcast
 * verified that the tx_id belonged to the wallet and was still pending — but
 * never looked at the `signed_tx` bytes themselves. A caller could therefore
 * prepare a small transfer, then broadcast a COMPLETELY DIFFERENT signed
 * transaction while quoting the legitimate tx_id.
 *
 * The user signs with their own key, so this is not a theft primitive against
 * them — but everything the platform records and enforces hangs off the
 * prepared row: the wallet's own history, per-transaction limits, fee
 * accounting and notifications would all describe a transaction that never
 * happened, while the one that did goes unrecorded.
 *
 * EVM transactions are self-describing, so the recipient and value are decoded
 * and compared. The UTXO and Solana formats need chain-specific parsing that is
 * not available here; those are recorded as unverified rather than silently
 * treated as checked — see `binding_verified` in the row metadata.
 */
/**
 * Token decimals per EVM chain, needed to compare a human-readable prepared
 * amount against the integer value carried in the signed transaction.
 */
const EVM_DECIMALS: Record<string, number> = {
  ETH: 18,
  POL: 18,
  USDC_ETH: 6,
  USDC_POL: 6,
  USDC_BASE: 6,
  // USDT is 6dp on both EVM chains. These are not decoration: an absent entry
  // returns `no decoder for <chain>`, which is unverified-but-allowed, so
  // broadcasting USDT without them would skip the recipient and amount binding
  // entirely — the WW-03 hole, reopened for a different token.
  USDT_ETH: 6,
  USDT_POL: 6,
};

/**
 * Decode a signed Bitcoin transaction and confirm its outputs pay the prepared
 * recipient at least the prepared amount.
 *
 * WW-03: BTC, BCH, SOL and USDC_SOL had NO binding check at all — the decoder
 * simply reported "no decoder for <chain>" and the broadcast proceeded, so a
 * signed transaction on those chains was never compared against what the
 * platform had prepared and recorded.
 */
async function verifyBtcBinding(
  signedTx: string,
  expected: { to_address: string | null; amount: string | number | null },
  network: 'bitcoin',
): Promise<{ verified: boolean; reason?: string; mismatch?: boolean }> {
  const bitcoin = await import('bitcoinjs-lib');
  const tx = bitcoin.Transaction.fromHex(signedTx);
  const net = bitcoin.networks[network];

  if (!expected.to_address) return { verified: true };

  // Sum every output paying the prepared address. A transaction legitimately
  // has a change output back to the sender, so this is "did the payee get at
  // least what we recorded", not "the transaction has exactly one output".
  let paid = 0n;
  for (const out of tx.outs) {
    let outAddress: string | null = null;
    try {
      outAddress = bitcoin.address.fromOutputScript(out.script, net);
    } catch {
      continue; // OP_RETURN and other non-address outputs
    }
    if (outAddress === expected.to_address) {
      paid += BigInt(out.value);
    }
  }

  if (paid === 0n) {
    return {
      verified: false,
      mismatch: true,
      reason: `no output pays prepared ${expected.to_address}`,
    };
  }

  if (expected.amount !== null && expected.amount !== undefined && expected.amount !== '') {
    // Prepared amounts are human-readable BTC; outputs are satoshis.
    const expectedSats = BigInt(Math.round(Number(expected.amount) * 1e8));
    if (paid < expectedSats) {
      return {
        verified: false,
        mismatch: true,
        reason: `outputs pay ${paid} sats to prepared address, expected ${expectedSats}`,
      };
    }
  }

  return { verified: true };
}

/**
 * Decode a signed Solana transaction and confirm the prepared recipient appears
 * among its account keys. See `verifyBtcBinding` for why this exists.
 *
 * Deliberately weaker than the BTC and EVM checks: a Solana transaction's
 * transfer amount lives inside instruction data whose layout depends on the
 * program (System vs SPL Token), and decoding every variant correctly is not
 * something to guess at in a broadcast guard. Confirming the payee is present
 * catches a wholesale substitution of the recipient, which is the case that
 * matters most; anything finer is reported as unverified rather than claimed.
 */
async function verifySolBinding(
  signedTx: string,
  expected: { to_address: string | null },
): Promise<{ verified: boolean; reason?: string; mismatch?: boolean }> {
  if (!expected.to_address) return { verified: true };

  const { VersionedTransaction, Transaction: LegacyTransaction } = await import('@solana/web3.js');
  const raw = Buffer.from(signedTx, 'base64');

  let keys: string[];
  try {
    const vtx = VersionedTransaction.deserialize(raw);
    keys = vtx.message.staticAccountKeys.map((k) => k.toBase58());
  } catch {
    const ltx = LegacyTransaction.from(raw);
    keys = ltx.compileMessage().accountKeys.map((k) => k.toBase58());
  }

  if (!keys.includes(expected.to_address)) {
    return {
      verified: false,
      mismatch: true,
      reason: `prepared recipient ${expected.to_address} is not referenced by the signed transaction`,
    };
  }

  // Present, but the amount is not checked — see the note above.
  return { verified: false, reason: 'solana: recipient present, amount not decodable here' };
}

/**
 * NANO binding. The signed blocks must hash to exactly the blocks prepare
 * stored (a Nano block hash covers every field that moves money), each
 * signature must verify against the account, and the stored chain must still
 * pay the recorded recipient the recorded amount. On success the blocks to
 * publish are the STORED blocks (with their stored work) plus the signatures.
 */
function verifyNanoBinding(
  signedTx: string,
  metadata: Record<string, any> | null | undefined,
  expected: { from_address: string | null; to_address: string | null },
): { verified: boolean; reason?: string; mismatch?: boolean; blocks?: { subtype: 'open' | 'receive' | 'send'; block: NanoStateBlock; hash: string }[] } {
  const prepared = metadata?.unsigned_tx as NanoUnsignedTx | undefined;
  if (!prepared || prepared.type !== 'nano' || !expected.from_address) {
    return { verified: false, mismatch: true, reason: 'no prepared Nano chain on the row' };
  }
  const receiveOnly = metadata?.nano_receive_only === true;
  let send: { destination: string; amountRaw: bigint } | undefined;
  if (!receiveOnly) {
    let amountRaw: bigint;
    try {
      amountRaw = BigInt(String(metadata?.nano_amount_raw ?? ''));
    } catch {
      return { verified: false, mismatch: true, reason: 'prepared Nano amount missing' };
    }
    if (!expected.to_address) return { verified: false, mismatch: true, reason: 'prepared recipient missing' };
    send = { destination: expected.to_address, amountRaw };
  }
  const chainCheck = verifyNanoChain(prepared, { account: expected.from_address, send, receiveOnly });
  if (!chainCheck.ok) return { verified: false, mismatch: true, reason: `prepared chain: ${chainCheck.reason}` };

  const bound = bindNanoSignedTx(signedTx, prepared);
  if (!bound.ok) return { verified: false, mismatch: true, reason: bound.reason };
  return { verified: true, blocks: bound.blocks };
}

/**
 * Publish a bound Nano chain in order. Returns the send block's hash (or the
 * last receive's, for a receive-only chain). A failure part-way leaves the
 * earlier blocks published — they are valid on their own (receives only
 * pocket funds) — and is reported with the hashes that did go out.
 */
async function broadcastNanoChain(
  blocks: { subtype: 'open' | 'receive' | 'send'; block: NanoStateBlock; hash: string }[],
  rpc: NanoRpcCall = createNanoRpc(),
): Promise<{ txHash: string; published: string[] }> {
  const published: string[] = [];
  for (const b of blocks) {
    try {
      const hash = await publishNanoBlock(b.block, b.subtype, rpc);
      if (hash !== b.hash) throw new Error(`node returned hash ${hash}, expected ${b.hash}`);
      published.push(hash);
    } catch (err: any) {
      const e = new Error(
        `Nano ${b.subtype} block ${published.length + 1}/${blocks.length} rejected: ${err?.message || err}` +
          (published.length ? ` (published: ${published.join(', ')})` : ''),
      );
      (e as any).published = published;
      throw e;
    }
  }
  const send = blocks.find((b) => b.subtype === 'send');
  return { txHash: send ? send.hash : published[published.length - 1], published };
}

/** Test hook: inject the Nano RPC used by broadcast. */
let nanoBroadcastRpc: NanoRpcCall | undefined;
export function __setNanoBroadcastRpc(rpc: NanoRpcCall | undefined): void {
  nanoBroadcastRpc = rpc;
}

/** AKT binding: the signed bytes must be exactly the transfer that was prepared, for the recorded recipient and amount. */
function verifyAkashBinding(
  signedTx: string,
  metadata: Record<string, any> | null | undefined,
  row: { from_address: string | null; to_address: string | null },
): { verified: boolean; reason?: string; mismatch?: boolean } {
  const tx = metadata?.unsigned_tx as AkashUnsignedTx | undefined;
  if (!tx || tx.type !== 'akash' || !row.from_address || !row.to_address) return { verified: false, mismatch: true, reason: 'no prepared Akash transfer on the row' };
  const problem = akashTxProblem(tx, { from: row.from_address, to: row.to_address, amountUakt: BigInt(tx.amount_uakt) });
  if (problem) return { verified: false, mismatch: true, reason: `prepared transfer ${problem}` };
  return akashSignedTxMatches(signedTx, tx) ? { verified: true } : { verified: false, mismatch: true, reason: 'signed transfer differs from the prepared one' };
}

async function verifySignedTxBinding(
  chain: string,
  signedTx: string,
  expected: { to_address: string | null; amount: string | number | null },
): Promise<{ verified: boolean; reason?: string; mismatch?: boolean }> {
  if (chain === 'BTC') {
    try {
      return await verifyBtcBinding(signedTx, expected, 'bitcoin');
    } catch (err) {
      return { verified: false, reason: err instanceof Error ? err.message : 'btc decode failed' };
    }
  }

  if (chain === 'SOL' || chain === 'USDC_SOL' || chain === 'USDT_SOL') {
    try {
      return await verifySolBinding(signedTx, expected);
    } catch (err) {
      return { verified: false, reason: err instanceof Error ? err.message : 'sol decode failed' };
    }
  }

  const decimals = EVM_DECIMALS[chain];
  if (decimals === undefined) {
    // BCH remains undecoded: bitcoinjs-lib does not support its SIGHASH_FORKID
    // variant (see the note in blockchain/providers.ts), so a decoder here would
    // be guessing. Recorded as unverified rather than claimed as checked.
    return { verified: false, reason: `no decoder for ${chain}` };
  }

  try {
    const { Transaction, parseUnits } = await import('ethers');
    const parsed = Transaction.from(signedTx);

    const actualTo = (parsed.to || '').toLowerCase();
    const expectedTo = (expected.to_address || '').toLowerCase();

    // The amount was never compared — only the recipient was. So a signed
    // transaction paying the right address a different amount was accepted and
    // recorded as the prepared one. Everything downstream hangs off that row:
    // the wallet's history, the daily spend limit, fee accounting and
    // notifications all described a transaction that did not happen.
    let expectedValue: bigint | null = null;
    if (expected.amount !== null && expected.amount !== undefined && expected.amount !== '') {
      try {
        expectedValue = parseUnits(String(expected.amount), decimals);
      } catch {
        return { verified: false, reason: `unparseable prepared amount ${expected.amount}` };
      }
    }

    // For a native transfer the recipient is the tx `to`. For an ERC-20 the tx
    // `to` is the token contract and the recipient sits in the calldata, so a
    // direct comparison would produce false mismatches.
    const isTokenTransfer = parsed.data && parsed.data !== '0x' && parsed.data.length >= 138;

    if (isTokenTransfer) {
      // ERC-20 transfer(address,uint256): recipient is the first argument and
      // the amount the second, each left-padded to 32 bytes after the 4-byte
      // selector.
      const recipient = `0x${parsed.data.slice(34, 74)}`.toLowerCase();
      if (expectedTo && recipient !== expectedTo) {
        return { verified: false, mismatch: true, reason: `recipient ${recipient} != prepared ${expectedTo}` };
      }

      if (expectedValue !== null) {
        const actualValue = BigInt(`0x${parsed.data.slice(74, 138)}`);
        if (actualValue !== expectedValue) {
          return {
            verified: false,
            mismatch: true,
            reason: `amount ${actualValue} != prepared ${expectedValue}`,
          };
        }
      }
      return { verified: true };
    }

    if (expectedTo && actualTo !== expectedTo) {
      return { verified: false, mismatch: true, reason: `recipient ${actualTo} != prepared ${expectedTo}` };
    }

    if (expectedValue !== null && parsed.value !== expectedValue) {
      return {
        verified: false,
        mismatch: true,
        reason: `amount ${parsed.value} != prepared ${expectedValue}`,
      };
    }

    return { verified: true };
  } catch (err) {
    return { verified: false, reason: err instanceof Error ? err.message : 'decode failed' };
  }
}

export async function broadcastTransaction(
  supabase: SupabaseClient,
  walletId: string,
  input: BroadcastInput
): Promise<{ success: true; data: BroadcastResult } | { success: false; error: string; code?: string }> {
  console.log(`[Broadcast] Broadcasting tx ${input.tx_id} on ${input.chain} for wallet ${walletId}`);

  if (!isValidChain(input.chain)) {
    console.error(`[Broadcast] Invalid chain: ${input.chain}`);
    return { success: false, error: `Unsupported chain: ${input.chain}`, code: 'INVALID_CHAIN' };
  }
  const chain = input.chain as WalletChain;

  if (!input.signed_tx || typeof input.signed_tx !== 'string') {
    return { success: false, error: 'signed_tx is required', code: 'MISSING_SIGNED_TX' };
  }

  // Verify the prepared transaction exists and belongs to this wallet
  const { data: txRecord, error: txError } = await supabase
    .from('wallet_transactions')
    .select('id, wallet_id, chain, status, metadata, from_address, to_address, amount')
    .eq('id', input.tx_id)
    .eq('wallet_id', walletId)
    .single();

  if (txError || !txRecord) {
    return { success: false, error: 'Prepared transaction not found', code: 'TX_NOT_FOUND' };
  }

  if (txRecord.status !== 'pending') {
    console.error(`[Broadcast] Tx ${input.tx_id} already processed (status=${txRecord.status})`);
    return { success: false, error: 'Transaction already broadcast or failed', code: 'TX_ALREADY_PROCESSED' };
  }

  // Check expiration
  const expiresAt = txRecord.metadata?.expires_at;
  if (expiresAt && new Date(expiresAt) < new Date()) {
    await supabase
      .from('wallet_transactions')
      .update({ status: 'failed', metadata: { ...txRecord.metadata, failure_reason: 'expired' } })
      .eq('id', input.tx_id);
    return { success: false, error: 'Transaction expired', code: 'TX_EXPIRED' };
  }

  // Bind the signed bytes to what was prepared before anything is broadcast.
  const nanoBinding =
    chain === 'NANO'
      ? verifyNanoBinding(input.signed_tx, txRecord.metadata, {
          from_address: txRecord.from_address,
          to_address: txRecord.to_address,
        })
      : null;
  const nanoReceiveOnly = chain === 'NANO' && txRecord.metadata?.nano_receive_only === true;
  const binding = nanoBinding
    ? { verified: nanoBinding.verified, reason: nanoBinding.reason, mismatch: nanoBinding.mismatch }
    : chain === 'AKT'
    ? verifyAkashBinding(input.signed_tx, txRecord.metadata, txRecord)
    : await verifySignedTxBinding(chain, input.signed_tx, {
        to_address: txRecord.to_address,
        amount: txRecord.amount,
      });

  if (!binding.verified && binding.mismatch) {
    // A decoded mismatch is unambiguous: refuse it.
    //
    // This used to test `reason?.startsWith('recipient ')`, which meant only a
    // recipient mismatch could refuse a broadcast — matching on message text,
    // so a reworded reason would silently stop refusing anything. `mismatch` is
    // now set explicitly by the decoder for every definite disagreement,
    // amounts included.
    await supabase
      .from('wallet_transactions')
      .update({
        status: 'failed',
        metadata: { ...txRecord.metadata, failure_reason: `binding mismatch: ${binding.reason}` },
      })
      .eq('id', input.tx_id);

    console.error(`[Broadcast] Refused tx ${input.tx_id}: ${binding.reason}`);
    return {
      success: false,
      error: 'Signed transaction does not match the prepared transaction',
      code: 'TX_BINDING_MISMATCH',
    };
  }

  if (!binding.verified && !binding.mismatch) {
    // Not a disagreement — an inability to tell. BCH has no decoder here
    // (bitcoinjs-lib does not handle its SIGHASH_FORKID variant) and Solana's
    // transfer amount sits in instruction data whose layout is program-specific,
    // so on those chains the amount is not bound to what was prepared.
    //
    // Refusing outright would take those chains offline, so the broadcast
    // proceeds. The outcome is already recorded on the row below as
    // `binding_verified`; this makes the same fact visible in the logs at the
    // moment it happens, rather than only to whoever later reads the metadata.
    //
    // The residual gap is real and is tracked: on BCH and Solana the *amount*
    // in the signed bytes is still not compared to the prepared amount.
    console.warn(
      `[Broadcast] Tx ${input.tx_id} on ${chain} could not be bound to the prepared transaction: ${binding.reason}`
    );
  }

  // Re-check the wallet's own spending controls, now, against the record the
  // signed bytes were just bound to.
  //
  // WW-01: the whitelist and daily spend limit were enforced at prepare and
  // never again. Prepare moves no money — broadcast does — and the check ran
  // *before* the transaction row was inserted, so two prepares racing each
  // other both read the same pre-insert total and both passed. By the time we
  // are here every pending row exists, so the sum is the real one.
  //
  // `to_address` and `amount` come from the prepared record rather than the
  // request, and the binding check above has already refused any signed
  // transaction that disagrees with them on the chains it can decode.
  // A Nano receive-only chain moves nothing out of the wallet (it pockets
  // funds sent to it), so spend limits and the whitelist do not apply.
  if (!nanoReceiveOnly && txRecord.to_address && txRecord.amount !== null && txRecord.amount !== undefined) {
    const securityCheck = await checkTransactionAllowed(
      supabase,
      walletId,
      txRecord.to_address,
      Number(txRecord.amount),
      chain,
      // This transaction's own row is already `pending` and counted; excluding
      // it stops the amount being charged against the limit twice.
      txRecord.id
    );

    if (!securityCheck.allowed) {
      await supabase
        .from('wallet_transactions')
        .update({
          status: 'failed',
          metadata: { ...txRecord.metadata, failure_reason: securityCheck.reason },
        })
        .eq('id', input.tx_id);

      console.error(`[Broadcast] Refused tx ${input.tx_id}: ${securityCheck.reason}`);
      return { success: false, error: securityCheck.reason, code: 'SECURITY_CHECK_FAILED' };
    }
  }

  // Broadcast to the network
  const rpc = getRpcEndpoints();
  let txHash: string;
  let nanoPublished: string[] | undefined;

  try {
    switch (chain) {
      case 'BTC':
        txHash = await withRetry(() => broadcastBTC(input.signed_tx));
        break;
      case 'BCH':
        txHash = await withRetry(() => broadcastBCH(input.signed_tx));
        break;
      // Every EVM chain broadcasts identically — the endpoint is resolved from
      // the chain inside broadcastEVM. USDT was missing from this list while
      // fees, prepare-tx and the extension's own chain picker all offered it,
      // so a USDT send was estimated, prepared, SIGNED, and only then refused
      // as an unsupported chain. Failing after the user signs is the worst
      // place in the flow to discover a gap.
      case 'ETH':
      case 'USDC_ETH':
      case 'USDT_ETH':
      case 'POL':
      case 'USDC_POL':
      case 'USDT_POL':
      case 'USDC_BASE':
        txHash = await withRetry(() => broadcastEVM(input.signed_tx, chain));
        break;
      case 'SOL':
      case 'USDC_SOL':
      case 'USDT_SOL':
        txHash = await withRetry(() => broadcastSOL(input.signed_tx, rpc.SOL));
        break;
      case 'AKT':
        // No retry wrapper: a resend after a lost answer is refused as a used sequence and would read as a failure.
        txHash = await broadcastAkashTx(input.signed_tx);
        break;
      case 'NANO': {
        // No retry wrapper: blocks chain on `previous`, and a retry after a
        // partial publish would resend blocks the node already has.
        const out = await broadcastNanoChain(nanoBinding!.blocks!, nanoBroadcastRpc);
        txHash = out.txHash;
        nanoPublished = out.published;
        break;
      }
      default:
        return { success: false, error: `Unsupported chain: ${chain}`, code: 'UNSUPPORTED_CHAIN' };
    }
  } catch (err: any) {
    // Update DB with failure
    await supabase
      .from('wallet_transactions')
      .update({
        status: 'failed',
        metadata: {
          ...txRecord.metadata,
          failure_reason: err.message,
          ...(Array.isArray(err?.published) && err.published.length ? { nano_published: err.published } : {}),
        },
      })
      .eq('id', input.tx_id);

    console.error(`[Broadcast] Failed for tx ${input.tx_id} on ${chain}: ${err.message}`);
    return { success: false, error: `Broadcast failed: ${err.message}`, code: 'BROADCAST_FAILED' };
  }

  console.log(`[Broadcast] Success: tx ${input.tx_id} → hash ${txHash} on ${chain} (from=${truncAddr(txRecord.from_address || '')} to=${truncAddr(txRecord.to_address || '')} amount=${txRecord.amount})`);

  const explorerBase = EXPLORER_URLS[chain] || '';

  if (nanoReceiveOnly) {
    // The row was only the vehicle that bound this broadcast to the prepared
    // chain. Each receive is recorded by the indexer under its source send
    // hash (the row a pending receivable already has), so keeping this row
    // would count the same funds twice.
    await supabase.from('wallet_transactions').delete().eq('id', input.tx_id);
    return {
      success: true,
      data: { tx_hash: txHash, chain, status: 'confirming', explorer_url: explorerBase + txHash },
    };
  }

  // Update DB with real tx hash and confirming status
  await supabase
    .from('wallet_transactions')
    .update({
      tx_hash: txHash,
      status: 'confirming',
      metadata: {
        ...txRecord.metadata,
        broadcast_at: new Date().toISOString(),
        // Honest record of whether the signed bytes were checked against the
        // prepared row, so downstream accounting knows what it can rely on.
        binding_verified: binding.verified,
        ...(binding.verified ? {} : { binding_unverified_reason: binding.reason }),
        ...(nanoPublished ? { nano_published: nanoPublished } : {}),
      },
    })
    .eq('id', input.tx_id);

  return {
    success: true,
    data: {
      tx_hash: txHash,
      chain,
      status: 'confirming',
      explorer_url: explorerBase + txHash,
    },
  };
}

// Export for testing
export { EXPLORER_URLS, withRetry, MAX_RETRIES, RETRY_BASE_DELAY_MS };
