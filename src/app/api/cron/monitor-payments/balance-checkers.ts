/**
 * Blockchain Balance Checkers
 *
 * Functions to check on-chain balances for various blockchains.
 * Used by the payment/escrow monitor to detect deposits.
 */

import { getAkashBalance, uaktToAkt } from '@/lib/akash';
import { getUsdtTronBalance } from '@/lib/tron/client';
import { getSplTokenBalance } from '@/lib/blockchain/solana-token-balance';
import * as bitcoin from 'bitcoinjs-lib';
import { fetchWithTimeout } from '@/lib/http/fetch-timeout';
import { getSoChainBalance, satoshisToNumber } from '@/lib/blockchain/sochain';
import { evmRpcCall, type EvmBaseChain } from '@/lib/web-wallet/evm-rpc';
import { createNanoRpc, getNanoAccountState, rawToXnoNumber } from '@/lib/nano';

/**
 * CashAddr charset for decoding
 */
const CASHADDR_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/**
 * Convert CashAddr to legacy Bitcoin address format
 * CashAddr format: bitcoincash:qp... -> Legacy format: 1... or 3...
 */
export function cashAddrToLegacy(cashAddr: string): string {
  // Remove prefix if present
  let address = cashAddr.toLowerCase();
  if (address.startsWith('bitcoincash:')) {
    address = address.substring(12);
  }
  
  // Decode base32
  const data: number[] = [];
  for (const char of address) {
    const index = CASHADDR_CHARSET.indexOf(char);
    if (index === -1) {
      throw new Error(`Invalid CashAddr character: ${char}`);
    }
    data.push(index);
  }
  
  // Remove checksum (last 8 characters = 40 bits)
  const payload = data.slice(0, -8);
  
  // Convert from 5-bit to 8-bit
  let acc = 0;
  let bits = 0;
  const result: number[] = [];
  
  for (const value of payload) {
    acc = (acc << 5) | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      result.push((acc >> bits) & 0xff);
    }
  }
  
  // First byte is version, rest is hash160
  const version = result[0];
  const hash160 = result.slice(1, 21);
  
  // Convert to legacy address
  // Version 0 = P2PKH (starts with 1)
  // Version 8 = P2SH (starts with 3)
  const legacyVersion = version === 0 ? 0x00 : 0x05;
  
  // Build legacy address: version + hash160 + checksum
  const payload2 = Buffer.concat([
    Buffer.from([legacyVersion]),
    Buffer.from(hash160)
  ]);
  
  // Double SHA256 for checksum
  const checksum = bitcoin.crypto.hash256(payload2).subarray(0, 4);
  const addressBytes = Buffer.concat([payload2, checksum]);
  
  // Base58 encode
  const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const digits = [0];
  for (let i = 0; i < addressBytes.length; i++) {
    let carry = addressBytes[i];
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
  
  let legacyAddress = '';
  // Leading zeros
  for (let i = 0; i < addressBytes.length && addressBytes[i] === 0; i++) {
    legacyAddress += BASE58_ALPHABET[0];
  }
  // Convert digits to string
  for (let i = digits.length - 1; i >= 0; i--) {
    legacyAddress += BASE58_ALPHABET[digits[i]];
  }
  
  return legacyAddress;
}

/**
 * Convert BCH address to legacy format if needed
 */
export function toBCHLegacyAddress(address: string): string {
  if (address.startsWith('bitcoincash:') || address.startsWith('q') || address.startsWith('p')) {
    try {
      return cashAddrToLegacy(address);
    } catch (error) {
      console.error('[BCH] Failed to convert CashAddr to legacy:', error);
      return address;
    }
  }
  return address;
}

// RPC endpoints for different blockchains
export const RPC_ENDPOINTS: Record<string, string> = {
  BTC: process.env.BITCOIN_RPC_URL || 'https://blockstream.info/api',
  BCH: process.env.BCH_RPC_URL || 'https://rest.cryptoapis.io/blockchain-data/bitcoin-cash/mainnet',
  ETH: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
  POL: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
  SOL: process.env.NEXT_PUBLIC_SOLANA_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  BNB: process.env.BNB_RPC_URL || process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org',
  DOGE: process.env.DOGE_RPC_URL || 'https://rest.cryptoapis.io/blockchain-data/dogecoin/mainnet',
  XRP: process.env.XRP_RPC_URL || 'https://xrplcluster.com',
  ADA: process.env.ADA_RPC_URL || 'https://cardano-mainnet.blockfrost.io/api/v0',
  BASE: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
  NANO: process.env.NANO_RPC_URL || 'https://rpc.nano.to',
};

const EVM_TOKENS = {
  USDT_ETH: { contractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
  USDT_POL: { contractAddress: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 },
  USDC_ETH: { contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  USDC_POL: { contractAddress: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 },
  USDC_BASE: { contractAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
} as const;

const ERC20_BALANCE_OF_SELECTOR = '0x70a08231';
const SOLANA_TOKENS = {
  USDT_SOL: { mintAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  USDC_SOL: { mintAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
} as const;

// API keys
const CRYPTO_APIS_KEY = process.env.CRYPTO_APIS_KEY || '';

// A failed lookup is not an empty wallet. Callers must defer expiry/forwarding
// when these checks throw, rather than making a financial decision using zero.
function nonnegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('Invalid balance response');
  }
  return value;
}

function integerNumber(value: unknown): number {
  const number = nonnegativeNumber(value);
  if (!Number.isSafeInteger(number)) throw new Error('Invalid integer balance response');
  return number;
}

function decimalString(value: unknown, integer = false): number {
  const pattern = integer ? /^\d+$/ : /^\d+(?:\.\d+)?$/;
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid balance response');
  return nonnegativeNumber(Number(value));
}

function hexBalance(value: unknown, decimals: number): number {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) {
    throw new Error('Invalid RPC balance response');
  }
  return nonnegativeNumber(Number(BigInt(value)) / 10 ** decimals);
}

/**
 * Check balance for a Bitcoin address using Blockstream API
 */
export async function checkBitcoinBalance(address: string): Promise<number> {
  try {
    const response = await fetchWithTimeout(`https://blockstream.info/api/address/${address}`);
    if (!response.ok) {
      console.error(`Failed to fetch BTC balance for ${address}: ${response.status}`);
      throw new Error('BTC balance lookup failed');
    }
    
    const data = await response.json();
    const balanceSatoshis = integerNumber(data?.chain_stats?.funded_txo_sum) - integerNumber(data?.chain_stats?.spent_txo_sum);
    return nonnegativeNumber(balanceSatoshis) / 100_000_000;
  } catch (error) {
    console.error(`Error checking BTC balance for ${address}:`, error);
    throw new Error('Unable to determine BTC balance', { cause: error });
  }
}

/**
 * Check balance for a Bitcoin Cash address using Crypto APIs
 * Supports both CashAddr (bitcoincash:q...) and legacy (1...) formats
 */
export async function checkBCHBalance(address: string): Promise<number> {
  try {
    const legacyAddress = toBCHLegacyAddress(address);
    console.log(`[Monitor BCH] Original address: ${address}`);
    console.log(`[Monitor BCH] Legacy address: ${legacyAddress}`);
    
    // Tatum used to lead this chain as "most reliable for BCH". Its
    // `/v3/bcash/address/balance/{address}` route now rejects an address
    // outright — "xpub must be a valid mainnet BCH xpub" — for legacy and
    // CashAddr alike, while the same key still works on `/v3/bitcoin/` and
    // `/v3/dogecoin/`. It was answering nothing but an error on every cycle,
    // so CryptoAPIs (which was already second, and works) now leads.
    //
    // Try CryptoAPIs
    const cryptoApisKey = CRYPTO_APIS_KEY || process.env.CRYPTOAPIS_API_KEY || '';
    console.log(`[Monitor BCH] CRYPTO_APIS_KEY configured: ${cryptoApisKey ? 'yes (length=' + cryptoApisKey.length + ')' : 'no'}`);
    if (cryptoApisKey) {
      try {
        let cashAddrShort = address.toLowerCase();
        if (cashAddrShort.startsWith('bitcoincash:')) {
          cashAddrShort = cashAddrShort.substring(12);
        }
        
        const url = `https://rest.cryptoapis.io/addresses-latest/utxo/bitcoin-cash/mainnet/${cashAddrShort}/balance`;
        console.log(`[Monitor BCH] CryptoAPIs URL: ${url}`);
        
        const response = await fetchWithTimeout(url, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'X-API-Key': cryptoApisKey,
          },
        });
        
        if (response.ok) {
          const data = await response.json();
          const confirmedBalance = decimalString(data?.data?.item?.confirmedBalance?.amount);
          console.log(`[Monitor BCH] CryptoAPIs balance: ${confirmedBalance} BCH`);
          return confirmedBalance;
        } else {
          const errorText = await response.text();
          console.error(`[Monitor BCH] CryptoAPIs failed for ${cashAddrShort}: ${response.status} - ${errorText}`);
        }
      } catch (cryptoApisError) {
        console.error(`[Monitor BCH] CryptoAPIs error:`, cryptoApisError);
      }
    }
    
    // Fallback to Haskoin. This slot was fullstack.cash, whose v5 API is gone:
    // it now serves the marketing page for these routes, and it does so with
    // HTTP 200, so the request looks like a success and only the missing
    // `success` field kept a stray HTML body from being read as a balance.
    try {
      const haskoinResponse = await fetchWithTimeout(
        `https://api.haskoin.com/bch/address/${address}/balance`
      );
      if (haskoinResponse.ok) {
        const haskoinData = await haskoinResponse.json();
        if (typeof haskoinData?.confirmed === 'number') {
          console.log(`[Monitor BCH] Haskoin balance: ${haskoinData.confirmed} sat`);
          return integerNumber(haskoinData.confirmed) / 100_000_000;
        }
      }
    } catch (haskoinError) {
      console.error(`[Monitor BCH] Haskoin error for ${address}:`, haskoinError);
    }

    // Fallback to Blockchair
    try {
      const blockchairUrl = `https://api.blockchair.com/bitcoin-cash/dashboards/address/${legacyAddress}`;
      const blockchairResponse = await fetchWithTimeout(blockchairUrl);
      
      if (blockchairResponse.ok) {
        const blockchairData = await blockchairResponse.json();
        const balanceSatoshis = integerNumber(blockchairData?.data?.[legacyAddress]?.address?.balance);
        return balanceSatoshis / 100_000_000;
      }
    } catch (blockchairError) {
      console.error(`[Monitor BCH] Blockchair error for ${legacyAddress}:`, blockchairError);
    }
    
    console.error(`[Monitor BCH] All APIs failed for ${address}`);
    throw new Error('All BCH balance sources failed');
  } catch (error) {
    console.error(`[Monitor BCH] Error checking balance for ${address}:`, error);
    throw new Error('Unable to determine BCH balance', { cause: error });
  }
}

/**
 * Native balance on an EVM chain (ETH, POL, BNB).
 *
 * Goes through the failover helper rather than one URL: a single throttled
 * provider stopped payment detection on every EVM chain in September 2026.
 */
export async function checkEVMBalance(address: string, chain: EvmBaseChain): Promise<number> {
  try {
    const data = await evmRpcCall(chain, 'eth_getBalance', [address, 'latest']);
    if (data.error) {
      console.error(`RPC error for ${address}:`, data.error);
      throw new Error('EVM RPC balance lookup failed');
    }
    return hexBalance(data?.result, 18);
  } catch (error) {
    console.error(`Error checking EVM balance for ${address}:`, error);
    throw new Error('Unable to determine EVM balance', { cause: error });
  }
}

/**
 * Check ERC-20 token balance for an EVM address using eth_call balanceOf(address)
 */
export async function checkEVMTokenBalance(
  address: string,
  chain: EvmBaseChain,
  contractAddress: string,
  decimals: number = 6
): Promise<number> {
  try {
    const paddedAddress = address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
    const callData = `${ERC20_BALANCE_OF_SELECTOR}${paddedAddress}`;
    const data = await evmRpcCall(chain, 'eth_call', [{ to: contractAddress, data: callData }, 'latest']);
    if (data.error) {
      console.error(`RPC error for token balance ${address}:`, data.error);
      throw new Error('EVM token RPC balance lookup failed');
    }
    return hexBalance(data?.result, decimals);
  } catch (error) {
    console.error(`Error checking EVM token balance for ${address}:`, error);
    throw new Error('Unable to determine EVM token balance', { cause: error });
  }
}

/**
 * Check balance for a Solana address
 */
export async function checkSolanaBalance(address: string, rpcUrl: string): Promise<number> {
  try {
    console.log(`Checking Solana balance for ${address} using ${rpcUrl}`);
    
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
      console.error(`Failed to fetch Solana balance for ${address}: ${response.status} - ${errorText}`);
      throw new Error('SOL balance lookup failed');
    }
    
    const data = await response.json();
    console.log(`Solana RPC response for ${address}:`, JSON.stringify(data));
    
    if (data.error) {
      console.error(`RPC error for ${address}:`, data.error);
      throw new Error('SOL RPC balance lookup failed');
    }
    
    const balanceLamports = integerNumber(data?.result?.value);
    const balanceSOL = balanceLamports / 1e9;
    console.log(`Solana balance for ${address}: ${balanceLamports} lamports = ${balanceSOL} SOL`);
    return balanceSOL;
  } catch (error) {
    console.error(`Error checking Solana balance for ${address}:`, error);
    throw new Error('Unable to determine SOL balance', { cause: error });
  }
}

/**
 * Check SPL token balance for a Solana address by mint.
 */
export async function checkSolanaTokenBalance(
  address: string,
  rpcUrl: string,
  mintAddress: string,
  decimals: number = 6
): Promise<number> {
  try {
    // Associated-token-account lookup with 429 backoff; see solana-token-balance.ts
    // for why getTokenAccountsByOwner never worked against the public RPC.
    return nonnegativeNumber(await getSplTokenBalance(address, rpcUrl, mintAddress, decimals));
  } catch (error) {
    console.error(`Error checking Solana token balance for ${address}:`, error);
    throw new Error('Unable to determine SPL token balance', { cause: error });
  }
}

/**
 * Check balance for an XRP address using XRPL JSON-RPC
 */
export async function checkXRPBalance(address: string, rpcUrl: string): Promise<number> {
  try {
    const response = await fetchWithTimeout(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: 'account_info',
        params: [{ account: address, ledger_index: 'validated' }],
      }),
    });

    if (!response.ok) {
      console.error(`Failed to fetch XRP balance for ${address}: ${response.status}`);
      throw new Error('XRP balance lookup failed');
    }

    const data = await response.json();

    if (!data.error && data.result?.error === 'actNotFound') {
      return 0;
    }

    if (data.error || data.result?.error) {
      console.error(`XRP RPC error for ${address}:`, data.error ?? data.result?.error);
      throw new Error('XRP RPC balance lookup failed');
    }

    const balanceDrops = decimalString(data?.result?.account_data?.Balance, true);
    return balanceDrops / 1_000_000;
  } catch (error) {
    console.error(`Error checking XRP balance for ${address}:`, error);
    throw new Error('Unable to determine XRP balance', { cause: error });
  }
}

/**
 * Check balance for a Nano (XNO) address: confirmed balance + confirmed
 * receivable. A payment to an address stays "receivable" until that account
 * publishes a receive block, which a fresh payment address never has, so the
 * balance alone would read 0 for every unforwarded payment. Summed in raw
 * (BigInt) and converted to an XNO number only at the end, for the shared
 * tolerance comparison. Throws on a node failure rather than reading 0.
 */
export async function checkAkashBalance(address: string): Promise<number> {
  return Number(uaktToAkt(await getAkashBalance(address)));
}

export async function checkNanoBalance(address: string, rpcUrl: string): Promise<number> {
  try {
    const state = await getNanoAccountState(address, createNanoRpc(rpcUrl));
    return rawToXnoNumber(state.balanceRaw + state.receivableRaw);
  } catch (error) {
    console.error(`Error checking NANO balance for ${address}:`, error);
    throw new Error('Unable to determine NANO balance', { cause: error });
  }
}

/**
 * Check balance for a Cardano (ADA) address using Blockfrost API
 */
export async function checkADABalance(address: string, rpcUrl: string): Promise<number> {
  try {
    const apiKey = process.env.BLOCKFROST_API_KEY;
    if (!apiKey) {
      console.error('[ADA] BLOCKFROST_API_KEY not configured');
      throw new Error('ADA balance provider is not configured');
    }

    const response = await fetchWithTimeout(`${rpcUrl}/addresses/${address}`, {
      method: 'GET',
      headers: { 'project_id': apiKey },
    });

    // Blockfrost answers 404 for an address that has never appeared on chain
    // (an unpaid payment address). That is a definite zero, like XRP's
    // actNotFound. Only Blockfrost's own JSON 404 counts: a 404 from a wrong
    // base URL or proxy is still an unknown balance and must throw.
    if (response.status === 404) {
      const body = await response.json().catch(() => null);
      if (body?.status_code === 404) return 0;
    }

    if (!response.ok) {
      console.error(`Failed to fetch ADA balance for ${address}: ${response.status}`);
      throw new Error('ADA balance lookup failed');
    }

    const data = await response.json();
    if (!Array.isArray(data?.amount)) throw new Error('Invalid ADA balance response');
    const lovelaceEntry = data.amount.find((a: { unit: string; quantity: string }) => a?.unit === 'lovelace');
    const lovelace = decimalString(lovelaceEntry?.quantity, true);
    return lovelace / 1_000_000;
  } catch (error) {
    console.error(`Error checking ADA balance for ${address}:`, error);
    throw new Error('Unable to determine ADA balance', { cause: error });
  }
}

/**
 * Check a Dogecoin address balance.
 *
 * F-1.3-04: this case was `console.log('not yet implemented'); return 0`, and
 * this is the oracle `secure-forwarding.ts` reads. A DOGE payment is *confirmed*
 * by a different oracle (`payments/monitor-balance.ts`) which has always had a
 * real implementation — so the two disagreed by construction. A confirmed DOGE
 * payment reached forwarding, was told the address held nothing, and was pushed
 * back to `confirmed`; on every subsequent run, the same. The funds would sit at
 * the intermediary address permanently while the payment looked healthy.
 *
 * Deliberately the same two sources, in the same order, as the confirmation-side
 * checker. Two oracles that disagree about the same address is the actual
 * defect; a second, differently-sourced implementation would only hide it.
 *
 * Production has never confirmed a DOGE payment (all four are `expired`), so
 * nothing is stranded today — this closes the trap before it is walked into.
 */
async function checkDOGEBalance(address: string): Promise<number> {
  try {
    try {
      // Confirmed balance, parsed to exact satoshis; a malformed answer throws.
      const { confirmed } = await getSoChainBalance('DOGE', address);
      return satoshisToNumber(confirmed);
    } catch (primaryError) {
      console.error('[Monitor DOGE] Primary balance source failed:', primaryError);
    }

    // dogechain.info served this fallback until it began returning 403 to
    // every request. Tatum replaces it because the key is already provisioned
    // for BTC/BCH, so this needs no new credential.
    const apiKey = process.env.TATUM_API_KEY;
    if (apiKey) {
      const fallbackResponse = await fetchWithTimeout(
        `https://api.tatum.io/v3/dogecoin/address/balance/${address}`,
        { headers: { 'x-api-key': apiKey } }
      );
      if (fallbackResponse.ok) {
        const data = await fallbackResponse.json();
        // Tatum reports DOGE, not satoshis.
        return decimalString(data?.balance);
      }
    }

    console.error(`[Monitor DOGE] Both balance sources failed for ${address}`);
    throw new Error('All DOGE balance sources failed');
  } catch (error) {
    console.error(`[Monitor DOGE] Error checking balance for ${address}:`, error);
    throw new Error('Unable to determine DOGE balance', { cause: error });
  }
}

/**
 * Check balance for any supported blockchain
 */
export async function checkBalance(address: string, blockchain: string): Promise<number> {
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
    case 'POL':
      return checkEVMBalance(address, 'POL');
    case 'USDT_POL':
      return checkEVMTokenBalance(address, 'POL', EVM_TOKENS.USDT_POL.contractAddress, EVM_TOKENS.USDT_POL.decimals);
    case 'USDC_POL':
      return checkEVMTokenBalance(address, 'POL', EVM_TOKENS.USDC_POL.contractAddress, EVM_TOKENS.USDC_POL.decimals);
    case 'USDC_BASE':
      return checkEVMTokenBalance(address, 'BASE', EVM_TOKENS.USDC_BASE.contractAddress, EVM_TOKENS.USDC_BASE.decimals);
    case 'SOL':
      return checkSolanaBalance(address, RPC_ENDPOINTS.SOL);
    case 'USDT_SOL':
      return checkSolanaTokenBalance(address, RPC_ENDPOINTS.SOL, SOLANA_TOKENS.USDT_SOL.mintAddress, SOLANA_TOKENS.USDT_SOL.decimals);
    case 'USDC_SOL':
      return checkSolanaTokenBalance(address, RPC_ENDPOINTS.SOL, SOLANA_TOKENS.USDC_SOL.mintAddress, SOLANA_TOKENS.USDC_SOL.decimals);
    case 'USDT_TRON':
      // Solidified head only: throws on a TronGrid failure rather than reading 0.
      return getUsdtTronBalance(address);
    case 'BNB':
      return checkEVMBalance(address, 'BNB');
    case 'DOGE':
      return checkDOGEBalance(address);
    case 'XRP':
      return checkXRPBalance(address, RPC_ENDPOINTS.XRP);
    case 'ADA':
      return checkADABalance(address, RPC_ENDPOINTS.ADA);
    case 'NANO':
      return checkNanoBalance(address, RPC_ENDPOINTS.NANO);
    case 'AKT':
      return checkAkashBalance(address);
    default:
      console.error(`Unsupported blockchain: ${blockchain}`);
      throw new Error(`Unsupported blockchain: ${blockchain}`);
  }
}
