'use client';

import { useState, useEffect, useCallback } from 'react';
import { ChainSelector } from './ChainSelector';
import { AmountInput } from './AmountInput';
import { useWebWallet } from './WalletContext';
import { type FiatCurrency, getFiatSymbol } from '@/lib/web-wallet/settings';
import {
  decryptWithPassword,
} from '@/lib/web-wallet/client-crypto';
import { getActiveWallet } from '@/lib/web-wallet/wallet-registry';
import type { WalletChain } from '@/lib/web-wallet/identity';
import { isWalletExecutable, type ExchangeQuote } from '@/lib/wallet-sdk/exchange';

// Coins offered for swaps: changenow.ts SWAP_SUPPORTED_COINS, plus NANO (routed by Nanswap)
const SWAP_COINS = [
  'BTC', 'BCH', 'ETH', 'POL', 'SOL', 'BNB', 'DOGE', 'XRP', 'ADA', 'NANO',
  'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL',
  'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL',
];

// Explorer URLs for transaction links
const EXPLORER_TX_URLS: Record<string, string> = {
  BTC: 'https://blockstream.info/tx/',
  BCH: 'https://blockchair.com/bitcoin-cash/transaction/',
  ETH: 'https://etherscan.io/tx/',
  POL: 'https://polygonscan.com/tx/',
  SOL: 'https://explorer.solana.com/tx/',
  BNB: 'https://bscscan.com/tx/',
  DOGE: 'https://dogechain.info/tx/',
  XRP: 'https://xrpscan.com/tx/',
  ADA: 'https://cardanoscan.io/transaction/',
  NANO: 'https://nanexplorer.com/nano/blocks/',
  USDT: 'https://etherscan.io/tx/',
  USDT_ETH: 'https://etherscan.io/tx/',
  USDT_POL: 'https://polygonscan.com/tx/',
  USDT_SOL: 'https://explorer.solana.com/tx/',
  USDC: 'https://etherscan.io/tx/',
  USDC_ETH: 'https://etherscan.io/tx/',
  USDC_POL: 'https://polygonscan.com/tx/',
  USDC_SOL: 'https://explorer.solana.com/tx/',
};

function getExplorerUrl(coin: string, txHash: string): string {
  const base = EXPLORER_TX_URLS[coin] || EXPLORER_TX_URLS.ETH;
  return base + txHash;
}

interface Quote {
  id: string;
  from: string;
  to: string;
  depositAmount: string;
  settleAmount: string;
  rate: string;
  minAmount?: number;
  provider: string;
  verification: 'none' | 'provider_may_require';
  warnings: string[];
  /** CoinPay's fee in the "from" coin; depositAmount already includes it. */
  fee: { amount: string; bps: number } | null;
}

/** Engine quotes ranked best-first; we execute the best one this wallet can send. */
interface QuoteSet {
  chosen: Quote;
  better: Quote | null; // a better quote the wallet cannot execute yet (THORChain memo)
  disclosure: string;
}

const PROVIDER_LABELS: Record<string, string> = { near_intents: 'NEAR Intents', changenow: 'ChangeNOW', thorchain: 'THORChain', nanswap: 'Nanswap' };

function toQuote(q: ExchangeQuote): Quote {
  const inN = parseFloat(q.amountIn);
  return {
    id: q.id,
    from: q.from,
    to: q.to,
    depositAmount: q.amountIn,
    settleAmount: q.expectedAmountOut,
    rate: inN > 0 ? String(parseFloat(q.expectedAmountOut) / inN) : '0',
    minAmount: q.minAmountIn ? parseFloat(q.minAmountIn) : undefined,
    provider: q.provider,
    verification: q.verification,
    warnings: q.warnings ?? [],
    fee: q.coinpayFee ? { amount: q.coinpayFee.amount, bps: q.coinpayFee.bps } : null,
  };
}

interface SwapResult {
  id: string;
  depositAddress: string;
  depositAmount: string;
  settleAmount: string;
  status: string;
  expiresAt?: string;
}

interface BalanceInfo {
  balance: string;
  usdValue?: number;
}

interface SwapFormProps {
  walletId: string;
  addresses: Record<string, string>;
  balances?: Record<string, BalanceInfo>;
  displayCurrency?: FiatCurrency;
  onSwapCreated?: (swap: SwapResult) => void;
}

export function SwapForm({ walletId, addresses, balances, displayCurrency = 'USD', onSwapCreated }: SwapFormProps) {
  const { wallet } = useWebWallet();
  const [fromCoin, setFromCoin] = useState('');
  const [toCoin, setToCoin] = useState('');
  const [amount, setAmount] = useState('');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteSet, setQuoteSet] = useState<QuoteSet | null>(null);
  const [swap, setSwap] = useState<SwapResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<'form' | 'confirm' | 'password' | 'sending' | 'complete'>('form');
  const [usdRate, setUsdRate] = useState<number | null>(null);
  
  // Deposit sending state
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [depositTxHash, setDepositTxHash] = useState<string | null>(null);

  // Fetch fiat rate for the selected "from" coin
  useEffect(() => {
    if (!fromCoin) {
      setUsdRate(null);
      return;
    }

    const fetchFiatRate = async () => {
      try {
        const res = await fetch(`/api/rates?coin=${fromCoin}&fiat=${displayCurrency}`);
        if (res.ok) {
          const data = await res.json();
          if (data.rate) {
            setUsdRate(data.rate);
          }
        }
      } catch {
        // Silently fail - fiat rate is just a nice-to-have
      }
    };

    fetchFiatRate();
  }, [fromCoin, displayCurrency]);

  // Debounced quote fetch
  const fetchQuote = useCallback(async () => {
    if (!fromCoin || !toCoin || !amount || parseFloat(amount) <= 0) {
      setQuote(null);
      return;
    }

    if (fromCoin === toCoin) {
      setError('Cannot swap a coin for itself');
      setQuote(null);
      return;
    }

    setLoading(true);
    setError(null);

    if (!wallet) {
      setLoading(false);
      return;
    }
    try {
      const data = await wallet.getExchangeQuotes({ from: fromCoin, to: toCoin, amount });
      const usable = data.quotes.filter((q) => isWalletExecutable(q.provider));
      if (usable.length === 0) {
        const why = data.unavailable.map((u) => `${PROVIDER_LABELS[u.provider] ?? u.provider}: ${u.reason}`).join('; ');
        setError(data.quotes.length ? 'This pair is only available through THORChain, which this wallet cannot send to yet.' : why || 'No quote available for this pair');
        setQuote(null);
        setQuoteSet(null);
      } else {
        const chosen = toQuote(usable[0]);
        const top = data.quotes[0];
        const better = top && !isWalletExecutable(top.provider) ? toQuote(top) : null;
        setQuote(chosen);
        setQuoteSet({ chosen, better, disclosure: data.disclosure });
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to get quote');
      setQuote(null);
      setQuoteSet(null);
    } finally {
      setLoading(false);
    }
  }, [fromCoin, toCoin, amount, wallet]);

  // Fetch quote when inputs change (debounced)
  useEffect(() => {
    const timer = setTimeout(fetchQuote, 500);
    return () => clearTimeout(timer);
  }, [fetchQuote]);

  // Go to password step
  const handleConfirmSwap = () => {
    if (!quote) return;

    // Determine settle address from wallet
    const settleAddress = addresses[toCoin] || addresses[getBaseChain(toCoin)];
    if (!settleAddress) {
      setError(`No ${toCoin} address in wallet. Derive it first.`);
      return;
    }

    setError(null);
    setStep('password');
  };

  // Create swap AND send deposit in one flow
  const handlePasswordSubmit = async () => {
    if (!wallet || !quote || !password) return;
    
    // Validate password first
    const active = getActiveWallet();
    if (!active) {
      setPasswordError('Wallet data not found');
      return;
    }
    
    const decrypted = await decryptWithPassword(active.encrypted, password);
    if (!decrypted) {
      setPasswordError('Incorrect password');
      return;
    }

    // Password valid - now create swap and send deposit
    setLoading(true);
    setStep('sending');
    setError(null);
    setPasswordError('');

    try {
      // Determine addresses
      const settleAddress = addresses[toCoin] || addresses[getBaseChain(toCoin)];
      const refundAddress = addresses[fromCoin] || addresses[getBaseChain(fromCoin)];
      const fromAddress = addresses[fromCoin] || addresses[getBaseChain(fromCoin)];

      if (!fromAddress) {
        throw new Error(`No ${fromCoin} address available`);
      }

      if (!settleAddress) {
        throw new Error(`No ${toCoin} address in wallet. Derive it first.`);
      }

      // Step 1: Create the exchange order (signed by this wallet; idempotent).
      const order = await wallet.createExchangeOrder({
        quoteId: quote.id,
        destinationAddress: settleAddress,
        refundAddress,
        idempotencyKey: `wallet-${crypto.randomUUID()}`,
      });
      const action = order.nextAction;
      if (!action || action.kind !== 'send') {
        throw new Error('This route needs a memo transaction this wallet cannot send yet');
      }

      const createdSwap: SwapResult = {
        id: order.id,
        depositAddress: action.to,
        // The full amount leaving the wallet: the deposit plus CoinPay's fee.
        depositAmount: quote.depositAmount,
        settleAmount: order.expectedAmountOut ?? quote.settleAmount,
        status: order.status,
      };
      setSwap(createdSwap);
      onSwapCreated?.(createdSwap);

      // Step 2: Send the deposit from this wallet.
      const result = await wallet.send({
        chain: fromCoin as WalletChain,
        fromAddress,
        toAddress: action.to,
        amount: action.amount,
        priority: 'medium',
      });

      if (!result.txHash) {
        throw new Error('No transaction hash returned - deposit may have failed');
      }

      // Step 3: Attach the deposit tx so the order can be tracked.
      wallet.submitExchangeTx(order.id, result.txHash)
        .catch(err => console.error('Failed to record deposit tx:', err));

      // Step 4: CoinPay's fee, a separate send. The deposit goes first so a
      // failure here can never cost the user a fee without a swap.
      if (action.fee) {
        try {
          const feeResult = await wallet.send({
            chain: fromCoin as WalletChain,
            fromAddress,
            toAddress: action.fee.to,
            amount: action.fee.amount,
            priority: 'medium',
          });
          if (feeResult.txHash) {
            wallet.submitExchangeFeeTx(order.id, feeResult.txHash)
              .catch(err => console.error('Failed to record fee tx:', err));
          }
        } catch (err) {
          console.error('Fee send failed (swap continues):', err);
        }
      }

      setDepositTxHash(result.txHash);
      setPassword('');
      setStep('complete');
    } catch (err: any) {
      console.error('Swap/deposit failed:', err);
      setError(err.message || 'Failed to complete swap');
      setStep('form'); // Go back to form on error
    } finally {
      setLoading(false);
    }
  };

  const handleSwapDirection = () => {
    const temp = fromCoin;
    setFromCoin(toCoin);
    setToCoin(temp);
    setQuote(null);
  };

  const resetForm = () => {
    setStep('form');
    setSwap(null);
    setQuote(null);
    setAmount('');
    setError(null);
    setPassword('');
    setPasswordError('');
    setDepositTxHash(null);
  };

  // Password step removed - now integrated into confirm step

  // Sending view
  if (step === 'sending') {
    return (
      <div className="space-y-6">
        <div className="rounded-xl border border-purple-500/30 bg-purple-500/10 p-6">
          <div className="flex flex-col items-center gap-4 py-8">
            <div className="h-12 w-12 animate-spin rounded-full border-4 border-purple-500 border-t-transparent" />
            <div className="text-center">
              <h3 className="font-semibold text-white">Sending Deposit</h3>
              <p className="text-sm text-gray-400 mt-1">
                Sending {swap?.depositAmount} {fromCoin}...
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Complete view (deposit sent)
  if (step === 'complete' && swap) {
    return (
      <div className="space-y-6">
        <div className="rounded-xl border border-green-500/30 bg-green-500/10 p-6">
          <div className="flex items-center gap-3 mb-4">
            <div className="h-10 w-10 rounded-full bg-green-500 flex items-center justify-center">
              <svg className="h-6 w-6 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            </div>
            <div>
              <h3 className="font-semibold text-white">Deposit Sent!</h3>
              <p className="text-sm text-gray-400">Your swap is being processed</p>
            </div>
          </div>

          <div className="space-y-3 text-sm">
            <div className="flex justify-between">
              <span className="text-gray-400">Swap ID</span>
              <span className="font-mono text-white">{swap.id.slice(0, 16)}...</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Sent</span>
              <span className="text-white">{swap.depositAmount} {fromCoin}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Receiving</span>
              <span className="text-green-400">≈ {swap.settleAmount} {toCoin}</span>
            </div>
            {depositTxHash && (
              <div className="flex justify-between items-start">
                <span className="text-gray-400">Deposit TX</span>
                <div className="flex items-center gap-2">
                  <a
                    href={getExplorerUrl(fromCoin, depositTxHash)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-mono text-xs text-purple-400 hover:text-purple-300 underline"
                  >
                    {depositTxHash.slice(0, 10)}...{depositTxHash.slice(-6)}
                  </a>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(depositTxHash);
                    }}
                    className="p-1 hover:bg-white/10 rounded transition-colors"
                    title="Copy TX hash"
                  >
                    <svg className="h-3.5 w-3.5 text-gray-400 hover:text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                    </svg>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="mt-6 p-4 rounded-lg bg-black/30">
            <p className="text-xs text-gray-400 mb-2">
              ⏱️ The swap typically completes in 10-30 minutes. Status updates appear in Swap History.
            </p>
          </div>
        </div>

        <button
          onClick={resetForm}
          className="w-full rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 transition-colors"
        >
          New Swap
        </button>
      </div>
    );
  }

  // Password step - enter password then auto-create swap and send deposit
  if (step === 'password' && quote) {
    return (
      <div className="space-y-6">
        <div className="rounded-xl border border-purple-500/30 bg-purple-500/10 p-6">
          <div className="flex items-center gap-3 mb-4">
            <div className="h-10 w-10 rounded-full bg-purple-500 flex items-center justify-center">
              <svg className="h-6 w-6 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
            </div>
            <div>
              <h3 className="font-semibold text-white">Authorize Swap</h3>
              <p className="text-sm text-gray-400">Enter password to create swap and send deposit</p>
            </div>
          </div>

          <div className="space-y-3 text-sm mb-4">
            <div className="flex justify-between">
              <span className="text-gray-400">You send</span>
              <span className="text-white font-semibold">{quote.depositAmount} {fromCoin}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">You receive</span>
              <span className="text-green-400 font-semibold">≈ {parseFloat(quote.settleAmount).toFixed(8)} {toCoin}</span>
            </div>
          </div>

          {error && (
            <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 mb-4">
              <p className="text-sm text-red-400">{error}</p>
            </div>
          )}

          {/* Password input */}
          <div>
            <label htmlFor="swap-password" className="block text-sm font-medium text-gray-300 mb-2">
              Wallet Password
            </label>
            <input
              id="swap-password"
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setPasswordError('');
              }}
              onKeyDown={(e) => e.key === 'Enter' && password && handlePasswordSubmit()}
              placeholder="Enter your password"
              className={`w-full rounded-lg border bg-white/5 px-4 py-3 text-white placeholder-gray-500 focus:outline-none focus:ring-1 ${
                passwordError
                  ? 'border-red-500 focus:border-red-500 focus:ring-red-500'
                  : 'border-white/10 focus:border-purple-500 focus:ring-purple-500'
              }`}
              autoFocus
            />
            {passwordError && (
              <p className="text-xs text-red-400 mt-1">{passwordError}</p>
            )}
          </div>
        </div>

        <button
          onClick={handlePasswordSubmit}
          disabled={!password || loading}
          className="w-full rounded-xl bg-purple-600 px-6 py-4 text-sm font-semibold text-white hover:bg-purple-500 disabled:opacity-50 transition-colors"
        >
          {loading ? 'Processing...' : `Swap ${quote.depositAmount} ${fromCoin} → ${toCoin}`}
        </button>

        <button
          onClick={() => { setStep('form'); setPassword(''); setPasswordError(''); }}
          className="w-full rounded-xl border border-white/10 bg-transparent px-6 py-3 text-sm font-medium text-gray-400 hover:bg-white/5 transition-colors"
        >
          Cancel
        </button>
      </div>
    );
  }

  // Confirm view - review details before creating swap
  if (step === 'confirm' && quote) {
    const settleAddress = addresses[toCoin] || addresses[getBaseChain(toCoin)];
    
    return (
      <div className="space-y-6">
        <div className="rounded-xl border border-white/10 bg-white/5 p-6 space-y-4">
          <h3 className="font-semibold text-white">Confirm Swap</h3>
          
          <div className="space-y-3 text-sm">
            <div className="flex justify-between">
              <span className="text-gray-400">You send</span>
              <span className="text-white">{quote.depositAmount} {fromCoin}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">You receive</span>
              <span className="text-green-400">≈ {parseFloat(quote.settleAmount).toFixed(8)} {toCoin}</span>
            </div>
            {quote.fee && (
              <div className="flex justify-between">
                <span className="text-gray-400">CoinPay fee ({quote.fee.bps / 100}%)</span>
                <span className="text-gray-300">{quote.fee.amount} {fromCoin} (included)</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-gray-400">Rate</span>
              <span className="text-gray-300">1 {fromCoin} = {parseFloat(quote.rate).toFixed(8)} {toCoin}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Receive to</span>
              <span className="font-mono text-xs text-gray-300">{settleAddress?.slice(0, 16)}...</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Provider</span>
              <span className="text-gray-300">{PROVIDER_LABELS[quote.provider] ?? quote.provider}</span>
            </div>
          </div>

          {error && (
            <p className="text-sm text-red-400">{error}</p>
          )}
        </div>

        <div className="flex gap-3">
          <button
            onClick={() => setStep('form')}
            className="flex-1 rounded-xl border border-white/10 bg-white/5 px-6 py-3 text-sm font-medium text-gray-300 hover:bg-white/10 transition-colors"
          >
            Back
          </button>
          <button
            onClick={handleConfirmSwap}
            disabled={loading}
            className="flex-1 rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 disabled:opacity-50 transition-colors"
          >
            Continue
          </button>
        </div>
      </div>
    );
  }

  // Main form
  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <ChainSelector
          value={fromCoin}
          onChange={(v) => { setFromCoin(v); setQuote(null); }}
          chains={SWAP_COINS}
          label="From"
          balances={balances}
        />

        <div className="space-y-1">
          <AmountInput
            value={amount}
            onChange={(v) => { setAmount(v); setQuote(null); }}
            label={fromCoin ? `Amount (${fromCoin})` : 'Amount'}
          />
          {amount && parseFloat(amount) > 0 && usdRate && (
            <p className="text-xs text-gray-400 pl-1">
              ≈ {getFiatSymbol(displayCurrency)}{(parseFloat(amount) * usdRate).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {displayCurrency}
            </p>
          )}
        </div>

        {/* Swap direction button */}
        <div className="flex justify-center">
          <button
            type="button"
            onClick={handleSwapDirection}
            className="rounded-full p-2 bg-white/5 border border-white/10 hover:bg-white/10 transition-colors"
          >
            <svg className="h-5 w-5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" />
            </svg>
          </button>
        </div>

        <ChainSelector
          value={toCoin}
          onChange={(v) => { setToCoin(v); setQuote(null); }}
          chains={SWAP_COINS.filter(c => c !== fromCoin)}
          label="To"
          balances={balances}
        />
      </div>

      {/* Quote display */}
      {loading && (
        <div className="flex items-center justify-center py-4">
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-purple-500 border-t-transparent" />
          <span className="ml-2 text-sm text-gray-400">Fetching quote...</span>
        </div>
      )}

      {!loading && quote && (
        <div className="rounded-xl border border-white/10 bg-white/5 p-4 space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-gray-400">You receive</span>
            <span className="text-green-400 font-semibold">
              ≈ {parseFloat(quote.settleAmount).toFixed(8)} {toCoin}
            </span>
          </div>
          {quote.fee && (
            <div className="flex justify-between text-xs">
              <span className="text-gray-500">CoinPay fee ({quote.fee.bps / 100}%)</span>
              <span className="text-gray-400">{quote.fee.amount} {fromCoin}</span>
            </div>
          )}
          <div className="flex justify-between text-xs">
            <span className="text-gray-500">Rate</span>
            <span className="text-gray-400">
              1 {fromCoin} = {parseFloat(quote.rate).toFixed(8)} {toCoin}
            </span>
          </div>
          {quote.minAmount && parseFloat(amount) < quote.minAmount && (
            <p className="text-xs text-yellow-400">
              Minimum: {quote.minAmount} {fromCoin}
            </p>
          )}
        </div>
      )}

      {error && (
        <p className="text-sm text-red-400">{error}</p>
      )}

      <button
        onClick={() => setStep('confirm')}
        disabled={!quote || loading || !!error}
        className="w-full rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 disabled:opacity-50 transition-colors"
      >
        {!fromCoin || !toCoin ? 'Select coins' : 
         !amount ? 'Enter amount' : 
         loading ? 'Loading...' : 
         'Continue'}
      </button>

      {quoteSet?.better && (
        <p className="text-xs text-gray-400">
          {PROVIDER_LABELS[quoteSet.better.provider] ?? quoteSet.better.provider} quotes ≈ {parseFloat(quoteSet.better.settleAmount).toFixed(8)} {toCoin}, but it needs a memo transaction this wallet cannot send yet.
        </p>
      )}
      {quote?.warnings.map((w) => (
        <p key={w} className="text-xs text-yellow-400">{w}</p>
      ))}

      <p className="text-xs text-center text-gray-500">
        {quoteSet?.disclosure || 'CoinPay does not collect identity documents for this flow. The selected provider may require verification under its own policy.'}
      </p>
    </div>
  );
}

// Helper to get base chain for tokens
function getBaseChain(coin: string): string {
  if (coin.endsWith('_ETH') || coin === 'USDT' || coin === 'USDC') return 'ETH';
  if (coin.endsWith('_POL')) return 'POL';
  if (coin.endsWith('_SOL')) return 'SOL';
  return coin;
}
