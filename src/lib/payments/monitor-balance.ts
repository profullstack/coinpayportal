/**
 * Blockchain Balance Checking
 *
 * Shared balance-checking utilities used by the payment monitor.
 */

import { getAkashBalance, uaktToAkt } from '@/lib/akash';
import { isSufficientPayment } from './tolerance';
import { getSplTokenBalance } from '@/lib/blockchain/solana-token-balance';
import { sendPaymentWebhook } from '@/lib/webhooks/service';
import { fetchWithTimeout } from '@/lib/http/fetch-timeout';
import { getSoChainBalance, getSoChainTransactions, satoshisToNumber } from '@/lib/blockchain/sochain';
import { getUsdtTronBalance } from '@/lib/tron/client';
import { evmRpcCall, type EvmBaseChain } from '@/lib/web-wallet/evm-rpc';
import { createNanoRpc, getNanoAccountState, rawToXnoNumber } from '@/lib/nano';

// RPC endpoints for different blockchains
const RPC_ENDPOINTS: Record<string, string> = {
  BTC: process.env.BITCOIN_RPC_URL || 'https://blockstream.info/api',
  BCH: process.env.BCH_RPC_URL || 'https://rest.cryptoapis.io/blockchain-data/bitcoin-cash/mainnet',
  ETH: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
  POL: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
  SOL: process.env.NEXT_PUBLIC_SOLANA_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  BNB: process.env.BNB_RPC_URL || 'https://bsc-dataseed.binance.org',
  XRP: process.env.XRP_RPC_URL || 'https://s1.ripple.com:51234',
  BASE: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
  NANO: process.env.NANO_RPC_URL || 'https://rpc.nano.to',
};

const CRYPTO_APIS_KEY = process.env.CRYPTO_APIS_KEY || '';

const ERC20_BALANCE_OF_SELECTOR = '0x70a08231';
const EVM_TOKENS = {
  USDT_ETH: { contractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
  USDT_POL: { contractAddress: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 },
  USDC_ETH: { contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  USDC_POL: { contractAddress: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 },
  USDC_BASE: { contractAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
} as const;

const SOLANA_TOKENS = {
  USDT_SOL: { mintAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  USDC_SOL: { mintAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
} as const;


// Drain response body to prevent socket/memory leaks on error responses
async function drainResponse(res: Response): Promise<void> {
  try { await res.text(); } catch { /* ignore */ }
}

export interface Payment {
  id: string;
  business_id: string;
  blockchain: string;
  crypto_amount: number;
  status: string;
  payment_address: string;
  created_at: string;
  expires_at: string;
  merchant_wallet_address: string;
}

export interface BalanceResult {
  balance: number;
  txHash?: string;
  /**
   * Set when the balance could NOT be determined — an RPC error, a non-OK
   * response, an unsupported chain.
   *
   * Every lookup here previously answered `{ balance: 0 }` on failure, which is
   * indistinguishable from "this address has genuinely received nothing". The
   * caller acted on that: a payment past its expiry window at the moment an RPC
   * happened to be down was marked `expired` even though the customer had paid
   * in full. No attacker required, and no automatic recovery — the funds sat at
   * an address belonging to a payment the platform had written off.
   *
   * `balance` stays 0 alongside this so existing arithmetic is unaffected;
   * callers that make an irreversible decision must check `error` first.
   */
  error?: string;
}

/**
 * Check balance for a Bitcoin address
 */
async function checkBitcoinBalance(address: string): Promise<BalanceResult> {
  try {
    const response = await fetchWithTimeout(`https://blockstream.info/api/address/${address}`);
    if (!response.ok) {
      await drainResponse(response);
      return { balance: 0, error: 'checkBitcoinBalance: lookup failed' };
    }
    
    const data = await response.json();
    const balanceSatoshis = (data.chain_stats?.funded_txo_sum || 0) - (data.chain_stats?.spent_txo_sum || 0);
    const balance = balanceSatoshis / 100_000_000;
    
    // Get the latest transaction hash if there's a balance
    let txHash: string | undefined;
    if (balance > 0) {
      try {
        const txResponse = await fetchWithTimeout(`https://blockstream.info/api/address/${address}/txs`);
        if (txResponse.ok) {
          const txs = await txResponse.json();
          if (txs && txs.length > 0) {
            txHash = txs[0].txid;
            console.log(`[Monitor] BTC tx hash for ${address}: ${txHash}`);
          }
        }
      } catch (txError) {
        console.error(`[Monitor] Error fetching BTC transactions for ${address}:`, txError);
      }
    }
    
    return { balance, txHash };
  } catch (error) {
    console.error(`[Monitor] Error checking BTC balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/** CryptoAPIs base for the current (2024-12-12) UTXO address routes. */
const CRYPTO_APIS_BCH_BASE =
  'https://rest.cryptoapis.io/addresses-latest/utxo/bitcoin-cash/mainnet';

/**
 * Second opinion on a BCH balance, used only when CryptoAPIs cannot answer.
 *
 * Keyless, and deliberately a different operator: the failure this guards
 * against is the one BCH already walked into, where the single provider
 * retired the endpoint out from under us and every lookup failed at once.
 *
 * Returns null rather than a balance when the address is unknown to the index
 * (Haskoin answers 404 for an address it has never seen, which is also what an
 * invalid address returns). Reporting that as 0 would be indistinguishable
 * from a genuine empty address, and 0 is the answer that decides a payment.
 */
async function checkBCHBalanceHaskoin(address: string): Promise<number | null> {
  try {
    const response = await fetchWithTimeout(
      `https://api.haskoin.com/bch/address/${address}/balance`
    );
    if (!response.ok) {
      await drainResponse(response);
      return null;
    }
    const data = await response.json();
    if (typeof data?.confirmed !== 'number') return null;
    // Haskoin reports satoshis; every caller here works in BCH.
    return data.confirmed / 100_000_000;
  } catch {
    return null;
  }
}

/**
 * Check balance for a Bitcoin Cash address.
 *
 * The CryptoAPIs route this used to call (`/blockchain-data/bitcoin-cash/...`)
 * belongs to a retired API version and now answers `endpoint_deprecated` to
 * every request — the key is fine, the endpoint is gone. Since this oracle
 * feeds invoices and escrow, BCH balances had stopped resolving entirely.
 * `/addresses-latest/utxo/...` is the current equivalent and returns the same
 * `confirmedBalance.amount` shape, so only the URLs and the transaction id
 * field needed to move.
 */
async function checkBCHBalance(address: string): Promise<BalanceResult> {
  try {
    let balance: number | null = null;

    if (CRYPTO_APIS_KEY) {
      const response = await fetchWithTimeout(`${CRYPTO_APIS_BCH_BASE}/${address}/balance`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': CRYPTO_APIS_KEY,
        },
      });

      if (response.ok) {
        const data = await response.json();
        balance = parseFloat(data.data?.item?.confirmedBalance?.amount || '0');
      } else {
        const errorText = await response.text();
        console.error(
          `[Monitor] Failed to fetch BCH balance for ${address}: ${response.status} - ${errorText}`
        );
      }
    } else {
      console.error('[Monitor] CRYPTO_APIS_KEY not configured for BCH');
    }

    if (balance === null) {
      balance = await checkBCHBalanceHaskoin(address);
      if (balance === null) {
        return { balance: 0, error: 'checkBCHBalance: lookup failed' };
      }
      console.log(`[Monitor] BCH balance for ${address} served by Haskoin fallback`);
    }

    // Get the latest transaction hash if there's a balance. Best effort: a
    // missing hash costs a link in the dashboard, not a missed payment.
    let txHash: string | undefined;
    if (balance > 0 && CRYPTO_APIS_KEY) {
      try {
        const txResponse = await fetchWithTimeout(
          `${CRYPTO_APIS_BCH_BASE}/${address}/transactions?limit=1`,
          {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              'X-API-Key': CRYPTO_APIS_KEY,
            },
          }
        );
        if (txResponse.ok) {
          const txData = await txResponse.json();
          const item = txData.data?.items?.[0];
          // The current schema names this `id` (`transactionId` on the old
          // route addressed an input's funding transaction, not this one).
          if (item) {
            txHash = item.id ?? item.hash;
            console.log(`[Monitor] BCH tx hash for ${address}: ${txHash}`);
          }
        } else {
          await drainResponse(txResponse);
        }
      } catch (txError) {
        console.error(`[Monitor] Error fetching BCH transactions for ${address}:`, txError);
      }
    }

    return { balance, txHash };
  } catch (error) {
    console.error(`[Monitor] Error checking BCH balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check balance for an EVM address (ETH/POL), through the failover helper.
 */
async function checkEVMBalance(address: string, chain: EvmBaseChain): Promise<BalanceResult> {
  try {
    console.log(`[Monitor] Checking ${chain} balance for ${address}`);
    const data = await evmRpcCall(chain, 'eth_getBalance', [address, 'latest']);
    if (data.error) {
      console.error(`[Monitor] RPC error for ${address}:`, data.error);
      return { balance: 0, error: 'checkEVMBalance: lookup failed' };
    }

    const balanceWei = BigInt(data.result || '0x0');
    const balance = Number(balanceWei) / 1e18;
    console.log(`[Monitor] ${chain} balance for ${address}: ${balance}`);

    // The tx hash is not looked up here; forwarding sets it.
    return { balance, txHash: undefined };
  } catch (error) {
    console.error(`[Monitor] Error checking ${chain} balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

async function checkEVMTokenBalance(
  address: string,
  chain: EvmBaseChain,
  contractAddress: string,
  decimals: number
): Promise<BalanceResult> {
  try {
    const paddedAddress = address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
    const data = await evmRpcCall(chain, 'eth_call', [
      { to: contractAddress, data: `${ERC20_BALANCE_OF_SELECTOR}${paddedAddress}` },
      'latest',
    ]);
    if (data.error) {
      console.error(`[Monitor] EVM token balance RPC error for ${address}:`, data.error);
      return { balance: 0, error: 'checkEVMTokenBalance: lookup failed' };
    }

    return { balance: Number(BigInt(data.result || '0x0')) / 10 ** decimals };
  } catch (error) {
    console.error(`[Monitor] Error checking EVM token balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

// ──────────────────────────────────────────────
// Batched SOL balance lookups
// ──────────────────────────────────────────────

/**
 * The monitor checks pending payments one at a time, and each SOL payment used
 * to cost its own `getBalance` call. A cycle with 48 pending payments therefore
 * made 48 sequential RPC requests, every cycle, forever — enough to sit on
 * Solana's public-endpoint limit permanently and answer nearly every call with
 * "Connection rate limits exceeded".
 *
 * `getMultipleAccounts` returns up to 100 accounts in a single request, so a
 * whole cycle's worth of addresses costs one call instead of N. The cycle primes
 * this cache up front and the per-address checks read from it.
 *
 * The TTL is short on purpose. This cache exists to collapse one cycle's lookups,
 * not to remember balances between cycles — the monitor's entire job is noticing
 * when a balance changes, and stale data here delays exactly that.
 */
const SOL_BALANCE_TTL_MS = 20_000;
const SOL_ACCOUNTS_PER_CALL = 100;

const solBalanceCache = new Map<string, { lamports: number; at: number }>();

/** Test seam: forget any primed balances. */
export function resetSolBalanceCache(): void {
  solBalanceCache.clear();
}

/**
 * Fetch every given address's lamport balance in as few RPC calls as possible
 * and cache the results for the current cycle. Failures are swallowed: a primed
 * cache is an optimisation, and any address left unprimed simply falls back to
 * its own `getBalance` call.
 */
export async function primeSolanaBalances(
  addresses: string[],
  rpcUrl: string = RPC_ENDPOINTS.SOL
): Promise<void> {
  const unique = [...new Set(addresses.filter(Boolean))];
  if (unique.length === 0) return;

  for (let i = 0; i < unique.length; i += SOL_ACCOUNTS_PER_CALL) {
    const chunk = unique.slice(i, i + SOL_ACCOUNTS_PER_CALL);
    try {
      const response = await fetchWithTimeout(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'getMultipleAccounts',
          params: [chunk, { encoding: 'base64', commitment: 'confirmed' }],
          id: 1,
        }),
      });

      if (!response.ok) {
        await drainResponse(response);
        console.warn(`[Monitor] Batch SOL balance prime failed: ${response.status}`);
        continue;
      }

      const data = await response.json();
      if (data.error) {
        console.warn('[Monitor] Batch SOL balance RPC error:', data.error);
        continue;
      }

      const values = data.result?.value;
      if (!Array.isArray(values)) continue;

      const at = Date.now();
      chunk.forEach((address, index) => {
        // A null entry means the account does not exist on chain, which for a
        // payment address is simply "nothing has arrived yet".
        const lamports = values[index]?.lamports ?? 0;
        solBalanceCache.set(address, { lamports, at });
      });
    } catch (error) {
      console.warn('[Monitor] Batch SOL balance prime threw:', error);
    }
  }
}

function cachedSolLamports(address: string): number | null {
  const hit = solBalanceCache.get(address);
  if (!hit) return null;
  if (Date.now() - hit.at >= SOL_BALANCE_TTL_MS) {
    solBalanceCache.delete(address);
    return null;
  }
  return hit.lamports;
}

/**
 * Check balance for a Solana address
 */
async function checkSolanaBalance(address: string, rpcUrl: string): Promise<BalanceResult> {
  try {
    const primed = cachedSolLamports(address);
    if (primed !== null) {
      return solanaBalanceResult(address, primed, rpcUrl);
    }

    const response = await fetchWithTimeout(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'getBalance',
        params: [address],
        id: 1,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[Monitor] Failed to fetch SOL balance for ${address}: ${response.status} - ${errorText}`);
      return { balance: 0, error: `checkSolanaBalance: ${response.status}` };
    }

    const data = await response.json();
    if (data.error) {
      console.error(`[Monitor] RPC error for ${address}:`, data.error);
      return { balance: 0, error: 'checkSolanaBalance: lookup failed' };
    }
    
    return solanaBalanceResult(address, data.result?.value || 0, rpcUrl);
  } catch (error) {
    console.error(`[Monitor] Error checking SOL balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Turn a lamport balance into a `BalanceResult`, looking up the funding
 * signature only when there is actually something there. Shared by the primed
 * and unprimed paths so both report identically.
 *
 * The signature lookup is the *evidence* for the balance, not a decoration on
 * it. It used to be best-effort — every failure mode fell through to
 * `{ balance, txHash: undefined }`, and a settling balance with no funding
 * transaction confirmed the payment exactly as a real one would. That is the
 * state reported in #290: a SOL payment `confirmed`, `tx_hash` null, and
 * `getSignaturesForAddress` empty for the derived address.
 *
 * A balance and an empty signature list cannot both be true — lamports only
 * arrive at an address by transaction — so the two reads disagreeing means one
 * of them is wrong, and neither is worth settling on. Both cases below fail
 * closed for the same reason `BalanceResult.error` exists (BL-01): a reading we
 * could not complete must not drive a state transition. `processPayment`
 * already refuses to expire a payment carrying an `error`, so failing closed
 * costs a cycle's delay and never writes the payment off.
 */
async function solanaBalanceResult(
  address: string,
  balanceLamports: number,
  rpcUrl: string
): Promise<BalanceResult> {
  const balance = balanceLamports / 1e9;
  if (balance <= 0) return { balance };

  // Only funded addresses cost this extra call, which is a small fraction of
  // the pending set — the rest are still waiting for money to arrive.
  try {
    const sigResponse = await fetchWithTimeout(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'getSignaturesForAddress',
        params: [address, { limit: 1 }],
        id: 1,
      }),
    });

    if (!sigResponse.ok) {
      await drainResponse(sigResponse);
      console.error(
        `[Monitor] SOL funding-signature lookup for ${address} failed: ${sigResponse.status} — ` +
          `refusing to settle ${balance} SOL on an unverified balance.`
      );
      return { balance: 0, error: `solanaBalanceResult: signature lookup ${sigResponse.status}` };
    }

    const sigData = await sigResponse.json();

    // Only an array is an answer. An RPC-level error, or any other shape, is
    // the lookup failing — not the chain telling us the address is untouched.
    if (!Array.isArray(sigData.result)) {
      console.error(
        `[Monitor] SOL funding-signature lookup for ${address} returned no usable result — ` +
          `refusing to settle ${balance} SOL on an unverified balance.`
      );
      return { balance: 0, error: 'solanaBalanceResult: signature lookup returned no result' };
    }

    if (sigData.result.length === 0) {
      console.error(
        `[Monitor] SOL address ${address} reports ${balance} SOL but has no transactions on chain — ` +
          `contradictory reads, refusing to settle. (#290)`
      );
      return { balance: 0, error: 'solanaBalanceResult: balance with no funding transaction' };
    }

    const txHash = sigData.result[0].signature;
    console.log(`[Monitor] SOL tx hash for ${address}: ${txHash}`);
    return { balance, txHash };
  } catch (txError) {
    console.error(`[Monitor] Error fetching SOL transactions for ${address}:`, txError);
    return {
      balance: 0,
      error: txError instanceof Error ? txError.message : String(txError),
    };
  }
}

async function checkSolanaTokenBalance(
  address: string,
  rpcUrl: string,
  mintAddress: string,
  decimals: number
): Promise<BalanceResult> {
  try {
    // Associated-token-account lookup with 429 backoff; see solana-token-balance.ts.
    return { balance: await getSplTokenBalance(address, rpcUrl, mintAddress, decimals) };
  } catch (error) {
    console.error(`[Monitor] Error checking Solana token balance for ${address}:`, error);
    return { balance: 0, error: 'checkSolanaTokenBalance: lookup failed' };
  }
}

/**
 * Check balance for a Dogecoin address
 *
 * SoChain first (keyless; SOCHAIN_API_KEY raises the allowance), then Tatum.
 * Blockcypher's keyless tier (~200 requests/day) used to lead here, so a
 * monitor cycle could rate-limit itself into reporting funded addresses as
 * empty. The confirmed balance is used, as before, and the funding
 * transaction is recorded like BTC's.
 */
async function checkDOGEBalance(address: string): Promise<BalanceResult> {
  try {
    try {
      const { confirmed } = await getSoChainBalance('DOGE', address);
      const balance = satoshisToNumber(confirmed);

      let txHash: string | undefined;
      if (balance > 0) {
        try {
          const txs = await getSoChainTransactions('DOGE', address);
          txHash = txs.find((tx) => tx.block !== null && tx.balanceChange > BigInt(0))?.hash;
          if (txHash) console.log(`[Monitor] DOGE tx hash for ${address}: ${txHash}`);
        } catch (txError) {
          console.error(`[Monitor] Error fetching DOGE transactions for ${address}:`, txError);
        }
      }
      return { balance, txHash };
    } catch (primaryError) {
      console.error(`[Monitor] SoChain DOGE balance failed for ${address}:`, primaryError);
    }

    // Fallback to Tatum. dogechain.info used to serve this fallback but now
    // returns 403 to every request.
    const apiKey = process.env.TATUM_API_KEY;
    if (apiKey) {
      const fallbackResponse = await fetchWithTimeout(
        `https://api.tatum.io/v3/dogecoin/address/balance/${address}`,
        { headers: { 'x-api-key': apiKey } }
      );
      if (fallbackResponse.ok) {
        const data = await fallbackResponse.json();
        // Tatum reports DOGE, not satoshis.
        const balance = parseFloat(data.balance || '0');
        return { balance };
      }
    }
    return { balance: 0, error: 'checkDOGEBalance: lookup failed' };
  } catch (error) {
    console.error(`[Monitor] Error checking DOGE balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check balance for a BNB (BSC) address
 */
async function checkBNBBalance(address: string): Promise<BalanceResult> {
  try {
    const response = await fetchWithTimeout(RPC_ENDPOINTS.BNB, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_getBalance',
        params: [address, 'latest'],
        id: 1,
      }),
    });
    if (!response.ok) {
      return { balance: 0, error: 'checkBNBBalance: lookup failed' };
    }
    const data = await response.json();
    const balanceWei = BigInt(data.result || '0x0');
    const balance = Number(balanceWei) / 1e18;
    return { balance };
  } catch (error) {
    console.error(`[Monitor] Error checking BNB balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check balance for an XRP address
 */
async function checkXRPBalance(address: string): Promise<BalanceResult> {
  try {
    const response = await fetchWithTimeout(RPC_ENDPOINTS.XRP, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: 'account_info',
        params: [{ account: address, ledger_index: 'validated' }],
      }),
    });
    if (!response.ok) {
      return { balance: 0, error: 'checkXRPBalance: lookup failed' };
    }
    const data = await response.json();
    if (data.result?.error === 'actNotFound') {
      return { balance: 0 }; // Account not activated
    }
    // XRP balance is in drops (1 XRP = 1,000,000 drops)
    const drops = BigInt(data.result?.account_data?.Balance || '0');
    const balance = Number(drops) / 1e6;
    return { balance };
  } catch (error) {
    console.error(`[Monitor] Error checking XRP balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check balance for a Nano (XNO) address: confirmed balance + confirmed
 * receivable. An incoming payment is only "receivable" until the account
 * publishes a receive block, which an unforwarded payment address never has.
 * Summed in raw (BigInt); converted to an XNO number only for the tolerance
 * comparison.
 */
async function checkAkashBalance(address: string): Promise<BalanceResult> {
  try {
    return { balance: Number(uaktToAkt(await getAkashBalance(address))) };
  } catch (error) {
    console.error(`[Monitor] Error checking AKT balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

async function checkNanoBalance(address: string): Promise<BalanceResult> {
  try {
    const state = await getNanoAccountState(address, createNanoRpc(RPC_ENDPOINTS.NANO));
    return { balance: rawToXnoNumber(state.balanceRaw + state.receivableRaw) };
  } catch (error) {
    console.error(`[Monitor] Error checking NANO balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check balance for a Cardano (ADA) address
 */
async function checkADABalance(address: string): Promise<BalanceResult> {
  try {
    const blockfrostKey = process.env.BLOCKFROST_API_KEY;
    if (!blockfrostKey) {
      console.error('[Monitor] BLOCKFROST_API_KEY not configured for ADA');
      return { balance: 0, error: 'checkADABalance: lookup failed' };
    }
    const response = await fetchWithTimeout(`https://cardano-mainnet.blockfrost.io/api/v0/addresses/${address}`, {
      headers: { 'project_id': blockfrostKey },
    });
    if (response.status === 404) {
      return { balance: 0 }; // Address not used yet
    }
    if (!response.ok) {
      return { balance: 0, error: 'checkADABalance: lookup failed' };
    }
    const data = await response.json();
    // ADA is in lovelace (1 ADA = 1,000,000 lovelace)
    // Find lovelace entry specifically (not native tokens)
    const lovelaceEntry = data.amount?.find((a: { unit: string }) => a.unit === 'lovelace');
    const lovelace = BigInt(lovelaceEntry?.quantity || '0');
    const balance = Number(lovelace) / 1e6;
    return { balance };
  } catch (error) {
    console.error(`[Monitor] Error checking ADA balance for ${address}:`, error);
    return { balance: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check balance for any supported blockchain
 */
export async function checkBalance(address: string, blockchain: string): Promise<BalanceResult> {
  switch (blockchain) {
    case 'BTC':
      return checkBitcoinBalance(address);
    case 'BCH':
      return checkBCHBalance(address);
    case 'ETH':
      return checkEVMBalance(address, 'ETH');
    case 'USDT':
    case 'USDT_ETH':
      return checkEVMTokenBalance(address, 'ETH', EVM_TOKENS.USDT_ETH.contractAddress, EVM_TOKENS.USDT_ETH.decimals);
    case 'USDC':
    case 'USDC_ETH':
      return checkEVMTokenBalance(address, 'ETH', EVM_TOKENS.USDC_ETH.contractAddress, EVM_TOKENS.USDC_ETH.decimals);
    case 'USDT_POL':
      return checkEVMTokenBalance(address, 'POL', EVM_TOKENS.USDT_POL.contractAddress, EVM_TOKENS.USDT_POL.decimals);
    case 'USDC_POL':
      return checkEVMTokenBalance(address, 'POL', EVM_TOKENS.USDC_POL.contractAddress, EVM_TOKENS.USDC_POL.decimals);
    case 'USDC_BASE':
      return checkEVMTokenBalance(address, 'BASE', EVM_TOKENS.USDC_BASE.contractAddress, EVM_TOKENS.USDC_BASE.decimals);
    case 'POL':
      return checkEVMBalance(address, 'POL');
    case 'SOL':
      return checkSolanaBalance(address, RPC_ENDPOINTS.SOL);
    case 'USDT_SOL':
      return checkSolanaTokenBalance(address, RPC_ENDPOINTS.SOL, SOLANA_TOKENS.USDT_SOL.mintAddress, SOLANA_TOKENS.USDT_SOL.decimals);
    case 'USDC_SOL':
      return checkSolanaTokenBalance(address, RPC_ENDPOINTS.SOL, SOLANA_TOKENS.USDC_SOL.mintAddress, SOLANA_TOKENS.USDC_SOL.decimals);
    case 'USDT_TRON':
      try {
        return { balance: await getUsdtTronBalance(address) };
      } catch (error) {
        console.error(`[Monitor] USDT_TRON balance lookup failed for ${address}:`, error);
        return { balance: 0, error: error instanceof Error ? error.message : 'USDT_TRON balance lookup failed' };
      }
    case 'BNB':
      return checkBNBBalance(address);
    case 'DOGE':
      return checkDOGEBalance(address);
    case 'XRP':
      return checkXRPBalance(address);
    case 'ADA':
      return checkADABalance(address);
    case 'NANO':
      return checkNanoBalance(address);
    case 'AKT':
      return checkAkashBalance(address);
    default:
      console.error(`[Monitor] Unsupported blockchain: ${blockchain}`);
      return { balance: 0, error: `unsupported blockchain: ${blockchain}` };
  }
}

/**
 * Process a single payment - check balance and update status
 */
export async function processPayment(supabase: any, payment: Payment): Promise<{ confirmed: boolean; expired: boolean }> {
  const now = new Date();
  const expiresAt = new Date(payment.expires_at);
  const isExpired = now > expiresAt;
  
  // Check if we have a payment address
  if (!payment.payment_address) {
    if (isExpired) {
      const { data, error } = await supabase
        .from('payments')
        .update({
          status: 'expired',
          updated_at: now.toISOString(),
        })
        .eq('id', payment.id)
        .eq('status', 'pending')
        .select('id')
        .maybeSingle();
      if (error) throw error;
      if (!data) return { confirmed: false, expired: false };
      console.log(`[Monitor] Payment ${payment.id} expired`);
      return { confirmed: false, expired: true };
    }

    console.log(`[Monitor] Payment ${payment.id} has no address`);
    return { confirmed: false, expired: false };
  }
  
  // Check blockchain balance
  const balanceResult = await checkBalance(payment.payment_address, payment.blockchain);
  console.log(`[Monitor] Payment ${payment.id}: balance=${balanceResult.balance}, expected=${payment.crypto_amount}, txHash=${balanceResult.txHash || 'none'}`);
  
  // Settlement requires the full amount — see lib/payments/tolerance.ts.
  if (isSufficientPayment(balanceResult.balance, payment.crypto_amount, payment.blockchain)) {
    // Mark as confirmed and store tx_hash if available
    const updateData: Record<string, any> = {
      status: 'confirmed',
      updated_at: now.toISOString(),
      confirmed_at: now.toISOString(),
    };
    
    if (balanceResult.txHash) {
      updateData.tx_hash = balanceResult.txHash;
    }
    
    // The balance read may outlive another worker's settlement of this payment.
    const { data, error } = await supabase
      .from('payments')
      .update(updateData)
      .eq('id', payment.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return { confirmed: false, expired: false };
    console.log(`[Monitor] Payment ${payment.id} CONFIRMED with balance ${balanceResult.balance}`);

    // Tell the merchant the money arrived, BEFORE the sweep is attempted.
    //
    // Until 2026-09-24 a crypto payment's only outbound webhook was
    // `payment.forwarded`, sent from the forwarding leg. So everything a
    // merchant does on payment — granting credit, releasing goods — was
    // conditional on our sweep succeeding, and when the sweep could not run the
    // merchant heard nothing at all: on 2026-09-24 an empty gas relayer left a
    // confirmed, fully funded USDC payment with no notification of any kind,
    // and the buyer's account was never credited for money we were holding.
    // Confirmation and forwarding are our problem, not the merchant's; they are
    // owed the first event when the funds are theirs.
    //
    // Fire-and-forget on purpose: a merchant endpoint that is slow or down must
    // not delay or fail the sweep, and `payment.forwarded` still follows.
    void sendPaymentWebhook(supabase, payment.business_id, payment.id, 'payment.confirmed', {
      status: 'confirmed',
      amount_crypto: balanceResult.balance,
      payment_address: payment.payment_address,
      tx_hash: balanceResult.txHash ?? null,
      blockchain: payment.blockchain,
      confirmed_at: now.toISOString(),
    }).catch((e) => console.error(`[Monitor] payment.confirmed webhook failed for ${payment.id}:`, e));

    // Trigger forwarding
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000';
    const internalApiKey = process.env.INTERNAL_API_KEY;
    
    if (internalApiKey) {
      try {
        console.log(`[Monitor] Triggering forwarding for payment ${payment.id}`);
        const forwardResponse = await fetchWithTimeout(`${appUrl}/api/payments/${payment.id}/forward`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${internalApiKey}`,
          },
        });
        
        if (!forwardResponse.ok) {
          const errorText = await forwardResponse.text();
          console.error(`[Monitor] Failed to trigger forwarding for ${payment.id}: ${forwardResponse.status} - ${errorText}`);
        } else {
          const forwardResult = await forwardResponse.json();
          console.log(`[Monitor] Forwarding completed for payment ${payment.id}:`, JSON.stringify(forwardResult));
        }
      } catch (forwardError) {
        console.error(`[Monitor] Error triggering forwarding for ${payment.id}:`, forwardError);
      }
    } else {
      console.warn(`[Monitor] INTERNAL_API_KEY not configured - cannot trigger forwarding for ${payment.id}`);
    }
    
    return { confirmed: true, expired: false };
  }

  if (isExpired) {
    // Never expire a payment on a balance we could not read.
    //
    // `checkBalance` used to answer `{ balance: 0 }` for an RPC error just as it
    // does for an address that has genuinely received nothing, so a transient
    // provider outage during the expiry window marked fully-paid payments
    // `expired`. The customer's funds were at the address; the platform had
    // written the payment off; nothing retried.
    //
    // Leaving it pending is the safe direction: the cron runs again, and a
    // payment that really is unpaid expires on the next cycle once the provider
    // answers.
    if (balanceResult.error) {
      console.error(
        `[Monitor] Payment ${payment.id} is past expiry but its balance could not be read ` +
        `(${balanceResult.error}) — leaving pending rather than expiring it.`
      );
      return { confirmed: false, expired: false };
    }

    const { data, error } = await supabase
      .from('payments')
      .update({
        status: 'expired',
        updated_at: now.toISOString(),
      })
      .eq('id', payment.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return { confirmed: false, expired: false };
    console.log(`[Monitor] Payment ${payment.id} expired`);
    return { confirmed: false, expired: true };
  }
  
  return { confirmed: false, expired: false };
}
