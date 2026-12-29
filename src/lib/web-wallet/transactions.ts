/**
 * Web Wallet Transaction History Service
 *
 * Fetches transaction history from blockchain explorers/RPCs and
 * manages the wallet_transactions table.
 */

import { getAkashHistory, uaktToAkt } from '@/lib/akash';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { WalletChain } from './identity';
import { listPayments as listLnbitsPayments } from '@/lib/lightning/lnbits';
import { fetchNanoWalletHistory } from './nano';

/** Truncate an address for safe logging */
function truncAddr(addr: string): string {
  if (!addr || addr.length <= 12) return addr || '';
  return `${addr.slice(0, 8)}...${addr.slice(-4)}`;
}

// ──────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────

export interface TransactionRecord {
  id: string;
  wallet_id: string;
  address_id: string | null;
  chain: WalletChain;
  tx_hash: string;
  direction: 'incoming' | 'outgoing';
  status: 'pending' | 'confirming' | 'confirmed' | 'failed';
  amount: string;
  from_address: string;
  to_address: string;
  fee_amount: string | null;
  fee_currency: string | null;
  confirmations: number;
  block_number: number | null;
  block_timestamp: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface TransactionListOptions {
  chain?: string;
  direction?: 'incoming' | 'outgoing';
  status?: string;
  from_date?: string;
  to_date?: string;
  limit?: number;
  offset?: number;
}

export interface TransactionListResult {
  transactions: TransactionRecord[];
  total: number;
  limit: number;
  offset: number;
}

// Required confirmations per chain
const REQUIRED_CONFIRMATIONS: Record<string, number> = {
  BTC: 3,
  BCH: 6,
  ETH: 12,
  POL: 128,
  SOL: 32,
  USDC_ETH: 12,
  USDC_POL: 128,
  USDC_SOL: 32,
  NANO: 1,
  AKT: 1,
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
  };
}

// ──────────────────────────────────────────────
// Transaction Scanners per Chain
// ──────────────────────────────────────────────

interface RawTransaction {
  tx_hash: string;
  from_address: string;
  to_address: string;
  amount: string;
  fee_amount?: string;
  block_number?: number;
  block_timestamp?: string;
  confirmations?: number;
  status: 'pending' | 'confirming' | 'confirmed' | 'failed';
}

/**
 * Fetch BTC transactions for an address via Blockstream API.
 */
async function scanBTCTransactions(address: string): Promise<RawTransaction[]> {
  const response = await fetch(`https://blockstream.info/api/address/${address}/txs`);
  if (!response.ok) {
    throw new Error(`BTC tx scan failed: ${response.status}`);
  }

  const txs = await response.json();
  const results: RawTransaction[] = [];

  for (const tx of txs.slice(0, 50)) { // Limit to 50 most recent
    // Determine direction: is address in inputs or outputs?
    const isOutgoing = tx.vin?.some((v: any) => v.prevout?.scriptpubkey_address === address);
    const isIncoming = tx.vout?.some((v: any) => v.scriptpubkey_address === address);

    // Calculate amount received or sent
    let amount = 0;
    for (const vout of tx.vout || []) {
      if (vout.scriptpubkey_address === address) {
        amount += vout.value || 0;
      }
    }

    const confirmations = tx.status?.confirmed
      ? (tx.status.block_height ? 1 : 0) // Simplified; real count needs current block height
      : 0;

    results.push({
      tx_hash: tx.txid,
      from_address: isOutgoing ? address : (tx.vin?.[0]?.prevout?.scriptpubkey_address || 'unknown'),
      to_address: isIncoming ? address : (tx.vout?.[0]?.scriptpubkey_address || 'unknown'),
      amount: (amount / 1e8).toString(),
      fee_amount: tx.fee ? (tx.fee / 1e8).toString() : undefined,
      block_number: tx.status?.block_height,
      block_timestamp: tx.status?.block_time
        ? new Date(tx.status.block_time * 1000).toISOString()
        : undefined,
      confirmations,
      status: tx.status?.confirmed ? 'confirmed' : 'pending',
    });
  }

  return results;
}

/**
 * Fetch EVM transactions for an address via JSON-RPC (eth_getLogs for tokens,
 * basic balance check for native). For full tx history, an explorer API is needed.
 * This is a simplified scanner that uses recent block logs.
 */
async function scanEVMTransactions(
  address: string,
  rpcUrl: string,
  chain: string
): Promise<RawTransaction[]> {
  // Get latest block number
  const blockResp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_blockNumber',
      params: [],
      id: 1,
    }),
  });

  if (!blockResp.ok) {
    throw new Error(`${chain} block number fetch failed: ${blockResp.status}`);
  }

  const blockData = await blockResp.json();
  if (blockData.error) {
    throw new Error(`RPC error: ${blockData.error.message}`);
  }

  const latestBlock = parseInt(blockData.result, 16);
  // Scan last ~1000 blocks (adjust as needed)
  const fromBlock = Math.max(0, latestBlock - 1000);

  // Look for incoming transfers via eth_getLogs (Transfer events to this address)
  // ERC-20 Transfer topic: keccak256("Transfer(address,address,uint256)")
  const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const paddedAddress = '0x' + address.toLowerCase().replace('0x', '').padStart(64, '0');

  const logsResp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_getLogs',
      params: [{
        fromBlock: '0x' + fromBlock.toString(16),
        toBlock: 'latest',
        topics: [transferTopic, null, paddedAddress], // Transfer to this address
      }],
      id: 1,
    }),
  });

  if (!logsResp.ok) {
    throw new Error(`${chain} logs fetch failed: ${logsResp.status}`);
  }

  const logsData = await logsResp.json();
  const results: RawTransaction[] = [];

  if (logsData.result) {
    for (const log of logsData.result.slice(0, 50)) {
      const fromAddr = '0x' + (log.topics?.[1] || '').slice(26);
      const amount = BigInt(log.data || '0x0');
      const blockNum = parseInt(log.blockNumber, 16);
      const confirmations = latestBlock - blockNum;

      results.push({
        tx_hash: log.transactionHash,
        from_address: fromAddr,
        to_address: address,
        amount: (Number(amount) / 1e18).toString(),
        block_number: blockNum,
        confirmations,
        status: confirmations >= (REQUIRED_CONFIRMATIONS[chain] || 12) ? 'confirmed' : 'confirming',
      });
    }
  }

  return results;
}

/**
 * Fetch SOL transactions for an address via JSON-RPC.
 */
async function scanSOLTransactions(address: string, rpcUrl: string): Promise<RawTransaction[]> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'getSignaturesForAddress',
      params: [address, { limit: 50 }],
      id: 1,
    }),
  });

  if (!response.ok) {
    throw new Error(`SOL tx scan failed: ${response.status}`);
  }

  const data = await response.json();
  if (data.error) {
    throw new Error(`RPC error: ${data.error.message}`);
  }

  const results: RawTransaction[] = [];

  for (const sig of data.result || []) {
    results.push({
      tx_hash: sig.signature,
      from_address: 'unknown', // Need getTransaction call for full details
      to_address: address,
      amount: '0', // Need getTransaction call for amount
      block_number: sig.slot,
      block_timestamp: sig.blockTime
        ? new Date(sig.blockTime * 1000).toISOString()
        : undefined,
      confirmations: sig.confirmationStatus === 'finalized' ? 32 : 0,
      status: sig.confirmationStatus === 'finalized' ? 'confirmed'
        : sig.err ? 'failed'
        : 'confirming',
    });
  }

  return results;
}

/**
 * Fetch XRP transactions for an address via XRPL JSON-RPC.
 */
async function scanXRPTransactions(address: string): Promise<RawTransaction[]> {
  const rpcUrl = process.env.XRP_RPC_URL || 'https://xrplcluster.com';
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'account_tx',
      params: [{ account: address, limit: 50, ledger_index_min: -1, ledger_index_max: -1 }],
    }),
  });

  if (!response.ok) {
    throw new Error(`XRP tx scan failed: ${response.status}`);
  }

  const data = await response.json();
  if (data.result?.error === 'actNotFound') {
    return [];
  }
  if (data.result?.error) {
    throw new Error(`XRP RPC error: ${data.result.error}`);
  }

  const results: RawTransaction[] = [];
  for (const entry of data.result?.transactions || []) {
    const tx = entry.tx || entry.tx_json;
    if (!tx || tx.TransactionType !== 'Payment') continue;

    const amountDrops = typeof tx.Amount === 'string' ? parseInt(tx.Amount, 10) : 0;
    if (amountDrops === 0) continue; // Skip non-XRP payments

    results.push({
      tx_hash: tx.hash || entry.hash,
      from_address: tx.Account || 'unknown',
      to_address: tx.Destination || 'unknown',
      amount: (amountDrops / 1_000_000).toString(),
      fee_amount: tx.Fee ? (parseInt(tx.Fee, 10) / 1_000_000).toString() : undefined,
      block_number: entry.ledger_index,
      block_timestamp: tx.date
        ? new Date((tx.date + 946684800) * 1000).toISOString() // XRPL epoch offset
        : undefined,
      confirmations: entry.validated ? 1 : 0,
      status: entry.validated ? 'confirmed' : 'pending',
    });
  }

  return results;
}

/**
 * Fetch ADA transactions for an address via Blockfrost API.
 */
async function scanADATransactions(address: string): Promise<RawTransaction[]> {
  const rpcUrl = process.env.ADA_RPC_URL || 'https://cardano-mainnet.blockfrost.io/api/v0';
  const apiKey = process.env.BLOCKFROST_API_KEY;
  if (!apiKey) {
    console.error('[ADA] BLOCKFROST_API_KEY not configured');
    return [];
  }

  const response = await fetch(`${rpcUrl}/addresses/${address}/transactions?order=desc&count=50`, {
    method: 'GET',
    headers: { 'project_id': apiKey },
  });

  if (response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(`ADA tx scan failed: ${response.status}`);
  }

  const txs = await response.json();
  const results: RawTransaction[] = [];

  for (const tx of txs) {
    results.push({
      tx_hash: tx.tx_hash,
      from_address: 'unknown',
      to_address: address,
      amount: '0', // Would need /txs/{hash}/utxos for exact amounts
      block_number: tx.block_height,
      block_timestamp: tx.block_time
        ? new Date(tx.block_time * 1000).toISOString()
        : undefined,
      confirmations: 1, // If returned by Blockfrost, it's confirmed
      status: 'confirmed',
    });
  }

  return results;
}

async function scanAKTTransactions(address: string): Promise<RawTransaction[]> {
  return (await getAkashHistory(address)).map((t) => ({
    tx_hash: t.txHash,
    from_address: t.from,
    to_address: t.to,
    amount: uaktToAkt(t.amountUakt),
    fee_amount: uaktToAkt(t.feeUakt),
    block_number: t.height || undefined,
    block_timestamp: t.timestamp,
    confirmations: 1,
    status: 'confirmed',
  }));
}

/**
 * Nano: confirmed sends/receives plus receivables as pending incoming.
 * Incoming rows are keyed by the sender's send block hash (see ./nano.ts).
 */
async function scanNANOTransactions(address: string): Promise<RawTransaction[]> {
  const entries = await fetchNanoWalletHistory(address);
  return entries.map((e) => ({
    tx_hash: e.txHash,
    from_address: e.fromAddress,
    to_address: e.toAddress,
    amount: e.amount,
    fee_amount: '0',
    block_number: e.height ?? undefined,
    block_timestamp: e.timestamp,
    confirmations: e.status === 'confirmed' ? 1 : 0,
    status: e.status,
  }));
}

// ──────────────────────────────────────────────
// Unified Scanner
// ──────────────────────────────────────────────

/**
 * Scan transactions for a given address and chain.
 */
export async function scanTransactions(
  address: string,
  chain: WalletChain
): Promise<RawTransaction[]> {
  console.log(`[Transactions] Scanning ${chain} transactions for ${truncAddr(address)}`);
  const rpc = getRpcEndpoints();

  switch (chain) {
    case 'BTC':
      return scanBTCTransactions(address);
    case 'BCH':
      // BCH uses similar explorer; simplified to return empty for now
      return [];
    case 'ETH':
    case 'USDC_ETH':
      return scanEVMTransactions(address, rpc.ETH, chain);
    case 'POL':
    case 'USDC_POL':
      return scanEVMTransactions(address, rpc.POL, chain);
    case 'SOL':
    case 'USDC_SOL':
      return scanSOLTransactions(address, rpc.SOL);
    case 'XRP':
      return scanXRPTransactions(address);
    case 'ADA':
      return scanADATransactions(address);
    case 'NANO':
      return scanNANOTransactions(address);
    case 'AKT':
      return scanAKTTransactions(address);
    default:
      return [];
  }
}

// ──────────────────────────────────────────────
// Database Operations
// ──────────────────────────────────────────────

/**
 * Upsert scanned transactions into the database.
 */
export async function upsertTransactions(
  supabase: SupabaseClient,
  walletId: string,
  addressId: string,
  chain: WalletChain,
  address: string,
  rawTxs: RawTransaction[]
): Promise<{ inserted: number; updated: number }> {
  console.log(`[Transactions] Upserting ${rawTxs.length} ${chain} txs for ${truncAddr(address)}`);

  let inserted = 0;
  let updated = 0;

  for (const raw of rawTxs) {
    const direction: 'incoming' | 'outgoing' =
      raw.to_address.toLowerCase() === address.toLowerCase() ? 'incoming' : 'outgoing';

    const record = {
      wallet_id: walletId,
      address_id: addressId,
      chain,
      tx_hash: raw.tx_hash,
      direction,
      status: raw.status,
      amount: parseFloat(raw.amount),
      from_address: raw.from_address,
      to_address: raw.to_address,
      fee_amount: raw.fee_amount ? parseFloat(raw.fee_amount) : null,
      fee_currency: chain.includes('USDC') ? 'USDC' : chain === 'NANO' ? 'XNO' : chain,
      confirmations: raw.confirmations || 0,
      block_number: raw.block_number || null,
      block_timestamp: raw.block_timestamp || null,
    };

    // Try insert, on conflict update status/confirmations
    const { error: insertError } = await supabase
      .from('wallet_transactions')
      .upsert(record, { onConflict: 'chain,tx_hash' });

    if (!insertError) {
      inserted++;
    } else {
      // Update existing
      const { error: updateError } = await supabase
        .from('wallet_transactions')
        .update({
          status: record.status,
          confirmations: record.confirmations,
          block_number: record.block_number,
          block_timestamp: record.block_timestamp,
        })
        .eq('chain', chain)
        .eq('tx_hash', raw.tx_hash);

      if (!updateError) updated++;
    }
  }

  return { inserted, updated };
}

/**
 * Get transaction history for a wallet with pagination and filtering.
 */
export async function getTransactionHistory(
  supabase: SupabaseClient,
  walletId: string,
  options: TransactionListOptions = {}
): Promise<{ success: true; data: TransactionListResult } | { success: false; error: string; code?: string }> {
  const limit = Math.min(options.limit || 50, 100);
  const offset = options.offset || 0;

  const wantsLn = !options.chain || options.chain === 'LN';

  // Build query for on-chain history table.
  // When LN is part of the response, fetch unpaged on-chain rows first,
  // then paginate after LN merge so LN entries are not pushed out.
  let query = supabase
    .from('wallet_transactions')
    .select('*', { count: 'exact' })
    .eq('wallet_id', walletId)
    .order('created_at', { ascending: false });

  if (!wantsLn) {
    // Keep transaction order stable when a batch shares a creation timestamp.
    query = query.order('id', { ascending: false }).range(offset, offset + limit - 1);
  }

  if (options.chain) {
    query = query.eq('chain', options.chain);
  }
  if (options.direction) {
    query = query.eq('direction', options.direction);
  }
  if (options.status) {
    query = query.eq('status', options.status);
  }
  if (options.from_date) {
    query = query.gte('created_at', options.from_date);
  }
  if (options.to_date) {
    query = query.lte('created_at', options.to_date);
  }

  const { data, count, error } = await query;

  if (error) {
    console.error(`[Transactions] Failed to load history for wallet ${walletId}:`, error.message);
    return { success: false, error: 'Failed to load transactions', code: 'DB_ERROR' };
  }

  const onchainTxs = ((data || []) as TransactionRecord[]);
  // Chain-specific pages already have their range and filtered count from the database.
  let paged = onchainTxs;
  let total = count ?? onchainTxs.length;

  // Merge Lightning payments from ln_payments for this wallet.
  // We do this server-side so global history can show LN events too.
  if (wantsLn) {
    let lnTxs: TransactionRecord[] = [];
    try {
      const { data: nodes } = await supabase
        .from('ln_nodes')
        .select('id')
        .eq('wallet_id', walletId);

      const nodeIds = (nodes || []).map((n: any) => n.id).filter(Boolean);
      if (nodeIds.length > 0) {
        let lnQuery = supabase
          .from('ln_payments')
          .select('*')
          .in('node_id', nodeIds)
          .order('created_at', { ascending: false });

        if (options.direction) {
          lnQuery = lnQuery.eq('direction', options.direction);
        }
        if (options.status) {
          const lnStatus = options.status === 'confirmed' ? 'settled' : options.status;
          lnQuery = lnQuery.eq('status', lnStatus);
        }
        if (options.from_date) {
          lnQuery = lnQuery.gte('created_at', options.from_date);
        }
        if (options.to_date) {
          lnQuery = lnQuery.lte('created_at', options.to_date);
        }

        const { data: lnPayments, error: lnError } = await lnQuery;
        if (lnError) {
          console.warn(`[Transactions] Failed to load LN payments for wallet ${walletId}:`, lnError.message);
        } else {
          lnTxs = (lnPayments || []).map((p: any) => ({
            id: `ln_${p.id || p.payment_hash}`,
            wallet_id: walletId,
            address_id: null,
            chain: 'LN',
            tx_hash: p.payment_hash,
            direction: p.direction,
            status: p.status === 'settled' ? 'confirmed' : (p.status || 'pending'),
            amount: (Number(p.amount_msat || 0) / 1000).toString(), // sats
            from_address: p.direction === 'incoming' ? 'lightning' : (p.node_id || 'lightning'),
            to_address: p.direction === 'incoming' ? (p.node_id || 'lightning') : 'lightning',
            fee_amount: null,
            fee_currency: 'LN',
            confirmations: p.status === 'settled' ? 1 : 0,
            block_number: null,
            block_timestamp: p.settled_at || null,
            metadata: {},
            created_at: p.created_at,
            updated_at: p.updated_at || p.created_at,
          })) as TransactionRecord[];
        }
      }
    } catch (lnErr) {
      console.warn(`[Transactions] LN merge failed for wallet ${walletId}:`, lnErr);
    }

    // Merge LNbits payments directly as safety net for stale/missing ln_payments.
    try {
      const { data: walletRow } = await supabase
        .from('wallets')
        .select('ln_wallet_inkey, ln_wallet_adminkey')
        .eq('id', walletId)
        .single();

      const apiKey = (walletRow as { ln_wallet_inkey?: string | null; ln_wallet_adminkey?: string | null } | null)?.ln_wallet_inkey
        || (walletRow as { ln_wallet_inkey?: string | null; ln_wallet_adminkey?: string | null } | null)?.ln_wallet_adminkey
        || null;

      if (apiKey) {
          const lnbitsPayments = await listLnbitsPayments(apiKey, 100);
          const lnbitsTxs = (lnbitsPayments || [])
            .map((p: any) => {
              const rawAmount = Number(p.amount || 0);
              const direction = rawAmount < 0 ? 'outgoing' : 'incoming';
              const status = p.pending ? 'pending' : 'confirmed';
              // LNbits returns amounts in msats — convert to sats
              const amount = Math.round(Math.abs(rawAmount) / 1000).toString();
              const createdAt = p.time
                ? new Date(Number(p.time) * 1000).toISOString()
                : new Date().toISOString();

              return {
                id: `lnbits_${p.payment_hash}`,
                wallet_id: walletId,
                address_id: null,
                chain: 'LN',
                tx_hash: p.payment_hash,
                direction,
                status,
                amount,
                from_address: direction === 'incoming' ? 'lightning' : 'lnbits',
                to_address: direction === 'incoming' ? 'lnbits' : 'lightning',
                fee_amount: null,
                fee_currency: 'LN',
                confirmations: status === 'confirmed' ? 1 : 0,
                block_number: null,
                block_timestamp: null,
                metadata: {},
                created_at: createdAt,
                updated_at: createdAt,
              } as TransactionRecord;
            })
            .filter((tx) => {
              if (options.direction && tx.direction !== options.direction) return false;
              if (options.status && tx.status !== options.status) return false;
              return true;
            });

          const byHash = new Map<string, TransactionRecord>();
          [...lnTxs, ...lnbitsTxs].forEach((tx) => {
            byHash.set(tx.tx_hash, tx);
          });
          lnTxs = Array.from(byHash.values());
        }
    } catch (lnbitsTxError) {
      console.warn(`[Transactions] LNbits fallback failed for wallet ${walletId}:`, lnbitsTxError);
    }
    const merged = [...onchainTxs, ...lnTxs].sort((a, b) => {
      const ta = new Date(a.created_at || 0).getTime();
      const tb = new Date(b.created_at || 0).getTime();
      return tb - ta;
    });
    paged = merged.slice(offset, offset + limit);
    total = merged.length;
  }

  console.log(`[Transactions] Loaded ${paged.length} of ${total} transactions for wallet ${walletId}`);

  return {
    success: true,
    data: {
      transactions: paged,
      total,
      limit,
      offset,
    },
  };
}

/**
 * Get a single transaction by ID.
 */
export async function getTransaction(
  supabase: SupabaseClient,
  walletId: string,
  transactionId: string
): Promise<{ success: true; data: TransactionRecord } | { success: false; error: string; code?: string }> {
  // Try by UUID first
  const { data, error } = await supabase
    .from('wallet_transactions')
    .select('*')
    .eq('id', transactionId)
    .eq('wallet_id', walletId)
    .single();

  if (!error && data) {
    return { success: true, data: data as TransactionRecord };
  }

  // Fall back to tx_hash lookup (URLs use the on-chain hash, not the UUID)
  const { data: byHash, error: hashError } = await supabase
    .from('wallet_transactions')
    .select('*')
    .eq('tx_hash', transactionId)
    .eq('wallet_id', walletId)
    .single();

  if (!hashError && byHash) {
    return { success: true, data: byHash as TransactionRecord };
  }

  return { success: false, error: 'Transaction not found', code: 'TX_NOT_FOUND' };
}

// Export for testing
export { REQUIRED_CONFIRMATIONS };
export type { RawTransaction };
