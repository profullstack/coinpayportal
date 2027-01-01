/**
 * Web Wallet Fee Estimation Service
 *
 * Estimates network fees for all supported chains.
 * Uses direct HTTP calls — no ethers.js dependency.
 * Results cached for 60 seconds to minimize API calls.
 */

import { AKASH_FEE_UAKT, uaktToAkt } from '@/lib/akash';
import type { WalletChain } from './identity';
import { evmRpcCall, evmBaseChain } from './evm-rpc';

// ──────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────

export interface FeeEstimate {
  chain: WalletChain;
  /** Estimated fee in the chain's native currency */
  fee: string;
  /** Fee currency symbol (ETH, BTC, SOL, etc.) */
  feeCurrency: string;
  /** Priority level */
  priority: 'low' | 'medium' | 'high';
  /** For EVM: gas limit */
  gasLimit?: number;
  /** For EVM: gas price in wei */
  gasPrice?: string;
  /** For EVM: max fee per gas (EIP-1559) */
  maxFeePerGas?: string;
  /** For EVM: max priority fee per gas (EIP-1559) */
  maxPriorityFeePerGas?: string;
  /** For BTC/BCH: fee rate in sat/byte */
  feeRate?: number;
  /** Estimated time to confirmation */
  estimatedSeconds?: number;
}

export interface FeeEstimateResult {
  low: FeeEstimate;
  medium: FeeEstimate;
  high: FeeEstimate;
}

// ──────────────────────────────────────────────
// Cache
// ──────────────────────────────────────────────

interface CachedFee {
  result: FeeEstimateResult;
  timestamp: number;
}

const feeCache = new Map<string, CachedFee>();
const CACHE_TTL_MS = 60_000; // 1 minute

export function clearFeeCache(): void {
  feeCache.clear();
}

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
// Gas Limits
// ──────────────────────────────────────────────

/**
 * Standard gas limits for different transaction types. These price the quote,
 * which does not know the recipient. prepare-tx.ts replaces them with the
 * node's estimate for the actual send: from Ethereum's Glamsterdam upgrade a
 * first transfer to a new address costs far more (204,600 for ETH, ~170,000
 * for USDC).
 */
const GAS_LIMITS = {
  ETH_TRANSFER: 21_000,
  ERC20_TRANSFER: 65_000,
  ERC20_APPROVE: 50_000,
};

// ──────────────────────────────────────────────
// BTC / BCH Fee Estimation
// ──────────────────────────────────────────────

/** Average BTC transaction size in bytes (1 input, 2 outputs, P2WPKH) */
const AVG_BTC_TX_SIZE = 250;

async function estimateBTCFees(): Promise<FeeEstimateResult> {
  // Try mempool.space API for fee rate (sat/vB)
  try {
    const resp = await fetch('https://mempool.space/api/v1/fees/recommended');
    if (resp.ok) {
      const data = await resp.json();
      return {
        low: makeBTCFee(data.hourFee || 5, 'low', 3600),
        medium: makeBTCFee(data.halfHourFee || 10, 'medium', 1800),
        high: makeBTCFee(data.fastestFee || 20, 'high', 600),
      };
    }
  } catch (err) {
    console.error('BTC mempool.space fee fetch failed, trying next provider:', err);
  }

  // Try Tatum API fallback
  const tatumKey = process.env.TATUM_API_KEY;
  if (tatumKey) {
    try {
      const resp = await fetch('https://api.tatum.io/v3/blockchain/fee/BTC', {
        headers: { 'x-api-key': tatumKey },
      });
      if (resp.ok) {
        const data = await resp.json();
        return {
          low: makeBTCFee(data.slow || 5, 'low', 3600),
          medium: makeBTCFee(data.medium || 10, 'medium', 1800),
          high: makeBTCFee(data.fast || 20, 'high', 600),
        };
      }
    } catch (err) {
      console.error('BTC Tatum fee fetch failed, using defaults:', err);
    }
  }

  // Default fallback
  return {
    low: makeBTCFee(5, 'low', 3600),
    medium: makeBTCFee(10, 'medium', 1800),
    high: makeBTCFee(20, 'high', 600),
  };
}

function makeBTCFee(satPerByte: number, priority: 'low' | 'medium' | 'high', estSeconds: number): FeeEstimate {
  const feeSats = satPerByte * AVG_BTC_TX_SIZE;
  return {
    chain: 'BTC',
    fee: (feeSats / 1e8).toString(),
    feeCurrency: 'BTC',
    priority,
    feeRate: satPerByte,
    estimatedSeconds: estSeconds,
  };
}

async function estimateBCHFees(): Promise<FeeEstimateResult> {
  // BCH has consistently low fees; use fixed rates
  const satPerByte = 1; // BCH is ~1 sat/byte
  return {
    low: { chain: 'BCH', fee: (satPerByte * AVG_BTC_TX_SIZE / 1e8).toString(), feeCurrency: 'BCH', priority: 'low', feeRate: satPerByte, estimatedSeconds: 3600 },
    medium: { chain: 'BCH', fee: (2 * AVG_BTC_TX_SIZE / 1e8).toString(), feeCurrency: 'BCH', priority: 'medium', feeRate: 2, estimatedSeconds: 600 },
    high: { chain: 'BCH', fee: (5 * AVG_BTC_TX_SIZE / 1e8).toString(), feeCurrency: 'BCH', priority: 'high', feeRate: 5, estimatedSeconds: 300 },
  };
}

// ──────────────────────────────────────────────
// EVM Fee Estimation (ETH / POL / Base)
// ──────────────────────────────────────────────

async function estimateEVMFees(
  chain: 'ETH' | 'POL' | 'USDT_ETH' | 'USDT_POL' | 'USDC_ETH' | 'USDC_POL' | 'USDC_BASE'
): Promise<FeeEstimateResult> {
  const isToken = chain.startsWith('USDC_') || chain.startsWith('USDT_');
  const gasLimit = isToken ? GAS_LIMITS.ERC20_TRANSFER : GAS_LIMITS.ETH_TRANSFER;

  // Resolved through the same helper the RPC layer uses rather than another
  // `includes('ETH')` test: `USDC_BASE` contains neither ETH nor POL, and a
  // substring check silently called it Polygon — quoting POL gas for a chain
  // whose fees are paid in ETH.
  const base = evmBaseChain(chain);
  const nativeCurrency = base === 'POL' ? 'POL' : 'ETH';
  // There is no bare `BASE` WalletChain; the fee belongs to the asset itself.
  const baseChain: WalletChain = base === 'BASE' ? 'USDC_BASE' : base;
  // Ethereum blocks are the slow ones; Polygon and Base both settle in seconds.
  const slow = base === 'ETH';

  // Fetch current gas prices via eth_gasPrice and eth_maxPriorityFeePerGas.
  // Both go through the failover client, so one dead provider no longer stops
  // every send on the chain — and when they are ALL dead the thrown error
  // names each host and status instead of a bare status code.
  const [gasPriceBody, priorityBody] = await Promise.all([
    evmRpcCall(chain, 'eth_gasPrice'),
    // EIP-1559 may not be supported; an absent priority fee is not fatal.
    evmRpcCall(chain, 'eth_maxPriorityFeePerGas').catch(() => null),
  ]);

  if (gasPriceBody.error) {
    throw new Error(`${chain} gas price fetch failed: ${gasPriceBody.error.message}`);
  }

  const gasPrice = BigInt(gasPriceBody.result || '0x0');

  let maxPriorityFee = gasPrice / 10n; // Default: 10% of gas price as priority fee
  if (priorityBody?.result) {
    maxPriorityFee = BigInt(priorityBody.result);
  }

  // Calculate fees for each priority
  const lowGasPrice = gasPrice;
  const medGasPrice = gasPrice + maxPriorityFee;
  const highGasPrice = gasPrice + maxPriorityFee * 2n;

  return {
    low: makeEVMFee(baseChain, nativeCurrency, gasLimit, lowGasPrice, maxPriorityFee / 2n, 'low', slow ? 300 : 30),
    medium: makeEVMFee(baseChain, nativeCurrency, gasLimit, medGasPrice, maxPriorityFee, 'medium', slow ? 60 : 10),
    high: makeEVMFee(baseChain, nativeCurrency, gasLimit, highGasPrice, maxPriorityFee * 2n, 'high', slow ? 15 : 5),
  };
}

function makeEVMFee(
  chain: WalletChain,
  currency: string,
  gasLimit: number,
  gasPrice: bigint,
  priorityFee: bigint,
  priority: 'low' | 'medium' | 'high',
  estSeconds: number
): FeeEstimate {
  const totalWei = gasPrice * BigInt(gasLimit);
  const fee = Number(totalWei) / 1e18;

  return {
    chain,
    fee: fee.toString(),
    feeCurrency: currency,
    priority,
    gasLimit,
    gasPrice: gasPrice.toString(),
    maxFeePerGas: gasPrice.toString(),
    maxPriorityFeePerGas: priorityFee.toString(),
    estimatedSeconds: estSeconds,
  };
}

// ──────────────────────────────────────────────
// SOL Fee Estimation
// ──────────────────────────────────────────────

/** Base fee per signature in lamports */
const SOL_BASE_FEE_LAMPORTS = 5000;

async function estimateSOLFees(
  chain: 'SOL' | 'USDC_SOL' | 'USDT_SOL',
  rpcUrl: string
): Promise<FeeEstimateResult> {
  // SOL fees are deterministic (5000 lamports per signature)
  // Priority fees come from recent block data
  let priorityFee = 0;

  try {
    const resp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'getRecentPrioritizationFees',
        params: [],
        id: 1,
      }),
    });

    if (resp.ok) {
      const data = await resp.json();
      const fees = data.result || [];
      if (fees.length > 0) {
        // Use median priority fee
        const sorted = fees.map((f: any) => f.prioritizationFee).sort((a: number, b: number) => a - b);
        priorityFee = sorted[Math.floor(sorted.length / 2)] || 0;
      }
    }
  } catch (err) {
    console.error('SOL priority fee fetch failed, using default:', err);
  }

  // SPL token transfers share the same native SOL fee model.
  const signatures = chain === 'USDC_SOL' ? 1 : 1;
  const baseFee = SOL_BASE_FEE_LAMPORTS * signatures;

  return {
    low: {
      chain: chain === 'USDC_SOL' || chain === 'USDT_SOL' ? 'SOL' : chain,
      fee: (baseFee / 1e9).toString(),
      feeCurrency: 'SOL',
      priority: 'low',
      estimatedSeconds: 30,
    },
    medium: {
      chain: chain === 'USDC_SOL' || chain === 'USDT_SOL' ? 'SOL' : chain,
      fee: ((baseFee + priorityFee) / 1e9).toString(),
      feeCurrency: 'SOL',
      priority: 'medium',
      estimatedSeconds: 10,
    },
    high: {
      chain: chain === 'USDC_SOL' || chain === 'USDT_SOL' ? 'SOL' : chain,
      fee: ((baseFee + priorityFee * 3) / 1e9).toString(),
      feeCurrency: 'SOL',
      priority: 'high',
      estimatedSeconds: 5,
    },
  };
}

/**
 * Nano is feeless: a block carries proof-of-work (computed server-side by the
 * node / work server), not a fee. Priority does not change anything.
 */
function estimateNANOFees(): FeeEstimateResult {
  const mk = (priority: 'low' | 'medium' | 'high'): FeeEstimate => ({
    chain: 'NANO',
    fee: '0',
    feeCurrency: 'XNO',
    priority,
    estimatedSeconds: 1,
  });
  return { low: mk('low'), medium: mk('medium'), high: mk('high') };
}

/** Akash: one fixed fee, about a tenth of a cent. Blocks take about 6 seconds. */
function estimateAKTFees(): FeeEstimateResult {
  const mk = (priority: 'low' | 'medium' | 'high'): FeeEstimate => ({
    chain: 'AKT',
    fee: uaktToAkt(AKASH_FEE_UAKT),
    feeCurrency: 'AKT',
    priority,
    estimatedSeconds: 10,
  });
  return { low: mk('low'), medium: mk('medium'), high: mk('high') };
}

// ──────────────────────────────────────────────
// Unified Fee Estimation
// ──────────────────────────────────────────────

/**
 * Estimate network fees for a given chain.
 * Results are cached for 60 seconds.
 */
export async function estimateFees(chain: WalletChain): Promise<FeeEstimateResult> {
  // Check cache
  const cached = feeCache.get(chain);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    console.log(`[Fees] Cache hit for ${chain}`);
    return cached.result;
  }

  console.log(`[Fees] Estimating fees for ${chain}`);

  const rpc = getRpcEndpoints();
  let result: FeeEstimateResult;

  switch (chain) {
    case 'BTC':
      result = await estimateBTCFees();
      break;
    case 'BCH':
      result = await estimateBCHFees();
      break;
    case 'ETH':
    case 'USDT_ETH':
    case 'USDC_ETH':
      result = await estimateEVMFees(chain);
      break;
    case 'POL':
    case 'USDT_POL':
    case 'USDC_POL':
    case 'USDC_BASE':
      result = await estimateEVMFees(chain);
      break;
    case 'SOL':
    case 'USDT_SOL':
    case 'USDC_SOL':
      result = await estimateSOLFees(chain, rpc.SOL);
      break;
    case 'NANO':
      result = estimateNANOFees();
      break;
    case 'AKT':
      result = estimateAKTFees();
      break;
    default:
      throw new Error(`Unsupported chain: ${chain}`);
  }

  console.log(`[Fees] ${chain} estimates: low=${result.low.fee}, med=${result.medium.fee}, high=${result.high.fee} ${result.low.feeCurrency}`);
  feeCache.set(chain, { result, timestamp: Date.now() });
  return result;
}

// Export for testing
export { GAS_LIMITS, AVG_BTC_TX_SIZE, SOL_BASE_FEE_LAMPORTS };
