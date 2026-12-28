'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useWebWallet } from '@/components/web-wallet/WalletContext';
import { WalletHeader } from '@/components/web-wallet/WalletHeader';
import { ChainBadge } from '@/components/web-wallet/AddressDisplay';
import { AddressDisplay } from '@/components/web-wallet/AddressDisplay';
import { AmountInput } from '@/components/web-wallet/AmountInput';
import { QRCode } from '@/components/web-wallet/QRCode';
import {
  TransactionList,
  type TransactionItem,
} from '@/components/web-wallet/TransactionList';
import { decryptWithPassword } from '@/lib/web-wallet/client-crypto';
import { getActiveWallet } from '@/lib/web-wallet/wallet-registry';
import type { WalletChain } from '@/lib/web-wallet/identity';
import { isValidChain } from '@/lib/web-wallet/identity';
import { checkSpendable, maxSpendable } from '@/lib/web-wallet/spendable';
import type { TransactionListOptions } from '@/lib/wallet-sdk/types';
import { SUPPORTED_FIAT_CURRENCIES, type FiatCurrency } from '@/lib/web-wallet/settings';
import { LightningSetup } from '@/components/lightning/LightningSetup';
import { LightningOfferCard } from '@/components/lightning/LightningOfferCard';
import { LightningPayments } from '@/components/lightning/LightningPayments';
import { LightningAddress } from '@/components/lightning/LightningAddress';

const EXPLORER_URLS: Record<string, string> = {
  BTC: 'https://blockstream.info/tx/',
  BCH: 'https://blockchair.com/bitcoin-cash/transaction/',
  ETH: 'https://etherscan.io/tx/',
  POL: 'https://polygonscan.com/tx/',
  SOL: 'https://explorer.solana.com/tx/',
  USDT_ETH: 'https://etherscan.io/tx/',
  USDT_POL: 'https://polygonscan.com/tx/',
  USDT_SOL: 'https://explorer.solana.com/tx/',
  USDC_ETH: 'https://etherscan.io/tx/',
  USDC_POL: 'https://polygonscan.com/tx/',
  USDC_SOL: 'https://explorer.solana.com/tx/',
  XRP: 'https://xrpscan.com/tx/',
  ADA: 'https://cardanoscan.io/transaction/',
  NANO: 'https://blocklattice.io/block/',
  AKT: 'https://www.mintscan.io/akash/tx/',
};

// ── Constants ──

const CHAIN_NAMES: Record<string, string> = {
  BTC: 'Bitcoin',
  BNB: 'BNB Smart Chain',
  USDC_BASE: 'USDC (Base)',
  BCH: 'Bitcoin Cash',
  ETH: 'Ethereum',
  POL: 'Polygon',
  SOL: 'Solana',
  USDT_ETH: 'USDT (Ethereum)',
  USDT_POL: 'USDT (Polygon)',
  USDT_SOL: 'USDT (Solana)',
  USDC_ETH: 'USDC (Ethereum)',
  USDC_POL: 'USDC (Polygon)',
  USDC_SOL: 'USDC (Solana)',
  XRP: 'XRP',
  ADA: 'Cardano',
  NANO: 'Nano',
  AKT: 'Akash',
};

const CHAIN_SYMBOLS: Record<string, string> = {
  BTC: 'BTC',
  BNB: 'BNB',
  USDC_BASE: 'USDC',
  BCH: 'BCH',
  ETH: 'ETH',
  POL: 'POL',
  SOL: 'SOL',
  USDT_ETH: 'USDT',
  USDT_POL: 'USDT',
  USDT_SOL: 'USDT',
  USDC_ETH: 'USDC',
  USDC_POL: 'USDC',
  USDC_SOL: 'USDC',
  XRP: 'XRP',
  ADA: 'ADA',
  NANO: 'XNO',
  AKT: 'AKT',
};

const CHAIN_WARNINGS: Record<string, string> = {
  BNB: 'Only send native BNB on BNB Smart Chain (BSC) to this address.',
  USDC_BASE: 'Only send native USDC on Base to this address. USDbC and USDC on other networks are unsupported here.',
  BTC: 'Only send Bitcoin (BTC) to this address. Sending other assets will result in permanent loss.',
  BCH: 'Only send Bitcoin Cash (BCH) to this address. BTC and BCH addresses may look similar but are not compatible.',
  ETH: 'Only send Ethereum (ETH) or ERC-20 tokens to this address.',
  POL: 'Only send Polygon (POL) or tokens on the Polygon network to this address. Do not send assets from other networks.',
  SOL: 'Only send Solana (SOL) or SPL tokens to this address.',
  USDT_ETH: 'Only send USDT on Ethereum to this address. USDT on other networks is not compatible.',
  USDT_POL: 'Only send USDT on Polygon to this address. USDT on other networks is not compatible.',
  USDT_SOL: 'Only send USDT on Solana to this address. USDT on other networks is not compatible.',
  USDC_ETH: 'Only send USDC on Ethereum to this address. USDC on other networks is not compatible.',
  USDC_POL: 'Only send USDC on Polygon to this address. USDC on other networks is not compatible.',
  USDC_SOL: 'Only send USDC on Solana to this address. USDC on other networks is not compatible.',
  XRP: 'Only send XRP to this address. Sending other assets will result in permanent loss.',
  ADA: 'Only send ADA to this address. Sending other assets will result in permanent loss.',
  NANO: 'Only send Nano (XNO) to this address. Incoming XNO shows as pending until it is received; sending receives it automatically.',
  AKT: 'Only send Akash (AKT) on the Akash network to this address, with at most 6 decimals. This wallet cannot add a memo yet, so do not send AKT to an exchange that asks for one.',
};

type Tab = 'send' | 'receive' | 'history';
type SendStep = 'form' | 'confirm' | 'password' | 'sending' | 'success' | 'error';
type Priority = 'low' | 'medium' | 'high';

interface FeeInfo {
  fee: string;
  feeCurrency: string;
}

interface WalletAddress {
  id: string;
  address: string;
  chain: string;
  index: number;
}

const DEPOSIT_POLL_MS = 10_000;
const TX_POLL_MS = 10_000;
const PAGE_SIZE = 20;

// ── Main Page Component ──

export default function AssetDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { isUnlocked, isLoading: walletLoading } = useWebWallet();
  const rawChain = typeof params.chain === 'string' ? params.chain : '';

  useEffect(() => {
    if (!walletLoading && !isUnlocked) {
      router.replace('/web-wallet/unlock');
    }
  }, [isUnlocked, walletLoading, router]);

  if (walletLoading || !isUnlocked) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-purple-500 border-t-transparent" />
      </div>
    );
  }

  if (!rawChain || !isValidChain(rawChain)) {
    return (
      <>
        <WalletHeader />
        <div className="mx-auto max-w-lg px-4 py-16 text-center">
          <h1 className="text-2xl font-bold text-white">Unknown Chain</h1>
          <p className="mt-2 text-sm text-gray-400">
            &quot;{rawChain}&quot; is not a supported chain.
          </p>
          <Link
            href="/web-wallet"
            className="mt-6 inline-block rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 transition-colors"
          >
            Back to Dashboard
          </Link>
        </div>
      </>
    );
  }

  // Lightning Network gets its own dedicated view
  if (rawChain === 'LN') {
    return <LightningAssetView />;
  }

  return <AssetDetailView chain={rawChain} />;
}

// ── Lightning Asset View ──

function LightningAssetView() {
  const { wallet } = useWebWallet();
  const [lnNode, setLnNode] = useState<{ id: string; status: string; node_pubkey: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<'offers' | 'payments'>('offers');

  useEffect(() => {
    if (!wallet) return;
    // Check if LN node exists for this wallet
    wallet.getLightningNode()
      .then((node) => {
        if (node) {
          setLnNode({
            id: node.id,
            status: node.status,
            node_pubkey: node.node_pubkey ?? null,
          });
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [wallet]);

  if (loading) {
    return (
      <>
        <WalletHeader />
        <div className="flex min-h-[60vh] items-center justify-center">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-purple-500 border-t-transparent" />
        </div>
      </>
    );
  }

  return (
    <>
      <WalletHeader />
      <div className="mx-auto max-w-lg px-4 py-8">
        <div className="mb-6 flex items-center gap-3">
          <Link href="/web-wallet" className="text-gray-400 hover:text-white transition-colors">
            ← Back
          </Link>
          <h1 className="text-2xl font-bold text-white">⚡ Lightning Network</h1>
        </div>

        {!lnNode ? (
          <LightningSetup
            walletId={wallet?.walletId || ''}
            onSetupComplete={(node) => setLnNode(node)}
          />
        ) : (
          <LightningDashboard lnNode={lnNode} walletId={wallet?.walletId || ''} />
        )}
      </div>
    </>
  );
}

// ── Lightning Dashboard ──

function LightningDashboard({ lnNode, walletId }: { lnNode: { id: string; status: string; node_pubkey: string | null }; walletId: string }) {
  const { wallet } = useWebWallet();
  const [activeTab, setActiveTab] = useState<'receive' | 'send' | 'payments'>('receive');
  const [lnBalance, setLnBalance] = useState<{ sats: number; usd: number } | null>(null);

  useEffect(() => {
    if (!wallet) return;
    wallet.getBalances({ refresh: true }).then((balances: any[]) => {
      const ln = balances.find((b: any) => b.chain === 'LN');
      if (ln) {
        const sats = Math.round(parseFloat(ln.balance || '0') * 100_000_000);
        setLnBalance({ sats, usd: ln.usdValue || 0 });
      }
    }).catch(() => {});
  }, [wallet]);
  const [createLoading, setCreateLoading] = useState(false);
  const [newDesc, setNewDesc] = useState('');
  const [newAmount, setNewAmount] = useState('');
  const [payBolt12, setPayBolt12] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payLoading, setPayLoading] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [lnTransactions, setLnTransactions] = useState<TransactionItem[]>([]);
  const [loadingTx, setLoadingTx] = useState(true);

  useEffect(() => {
    if (!wallet) return;
    setLoadingTx(true);
    wallet.getTransactions({ chain: 'LN', limit: 50 })
      .then((data: any) => {
        setLnTransactions(
          (data.transactions || []).map((tx: any) => ({
            id: tx.id,
            txHash: tx.txHash || tx.tx_hash || tx.id,
            chain: tx.chain || 'LN',
            type: tx.direction === 'outgoing' ? 'send' as const : 'receive' as const,
            amount: tx.amount,
            status: (tx.status === 'confirming' ? 'pending' : tx.status) as 'pending' | 'confirmed' | 'failed',
            fromAddress: tx.fromAddress || tx.from_address || 'lightning',
            toAddress: tx.toAddress || tx.to_address || 'lightning',
            createdAt: tx.createdAt || tx.created_at,
          }))
        );
      })
      .catch(() => setLnTransactions([]))
      .finally(() => setLoadingTx(false));
  }, [wallet, refreshKey]);
  const [lastInvoice, setLastInvoice] = useState<string | null>(null);
  const [invoiceCopied, setInvoiceCopied] = useState(false);

  const createPaymentRequest = async () => {
    if (!newDesc) {
      setMessage({ type: 'error', text: 'Description is required' });
      return;
    }
    setCreateLoading(true);
    setMessage(null);
    setLastInvoice(null);

    const amountSats = newAmount ? parseInt(newAmount) : 0;
    const results: string[] = [];
    const errors: string[] = [];

    // Create BOLT11 invoice (one-time, works with all wallets)
    if (amountSats > 0) {
      try {
        if (!wallet) throw new Error('Wallet is locked');
        const invoice = await wallet.createLightningInvoice(amountSats, newDesc);
        results.push('BOLT11 invoice created');
        setLastInvoice(invoice.payment_request);
      } catch (error) {
        errors.push(`BOLT11: ${error instanceof Error ? error.message : 'network error'}`);
      }
    }

    if (results.length > 0) {
      setMessage({ type: 'success', text: results.join(' + ') + '!' });
      setNewDesc('');
      setNewAmount('');
    } else {
      setMessage({ type: 'error', text: errors.join('; ') || 'Failed to create payment request' });
    }
    setCreateLoading(false);
  };

  return (
    <div className="space-y-6">
      {/* Node status */}
      <div className="rounded-xl border border-white/10 bg-white/5 p-4">
        <div className="flex items-center justify-between">
          <span className="text-sm text-gray-400">Node Status</span>
          <span className={`text-sm font-medium ${lnNode.status === 'active' ? 'text-green-400' : 'text-yellow-400'}`}>
            {lnNode.status}
          </span>
        </div>
        {lnNode.node_pubkey && (
          <p className="mt-1 text-xs text-gray-500 font-mono truncate">{lnNode.node_pubkey}</p>
        )}
      </div>

      {/* Balance */}
      {lnBalance !== null && (
        <div className="rounded-xl border border-white/10 bg-white/5 p-4">
          <p className="text-xs text-gray-400 mb-1">Balance</p>
          <p className="text-2xl font-bold text-white">{lnBalance.sats.toLocaleString('en-US')} sats</p>
          {lnBalance.usd > 0 && (
            <p className="text-sm text-gray-400 mt-1">≈ ${lnBalance.usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          )}
        </div>
      )}

      {/* Lightning Address */}
      <LightningAddress walletId={walletId} />

      {/* Message */}
      {message && (
        <div className={`rounded-lg p-3 text-sm ${
          message.type === 'success' ? 'bg-green-900/30 text-green-400 border border-green-800' : 'bg-red-900/30 text-red-400 border border-red-800'
        }`}>
          {message.text}
        </div>
      )}

      {/* Tabs */}
      <div className="flex gap-2">
        {(['receive', 'send', 'payments'] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => { setActiveTab(tab); setMessage(null); }}
            className={`flex-1 rounded-lg px-4 py-2 text-sm font-medium transition-colors capitalize ${
              activeTab === tab
                ? 'bg-purple-600 text-white'
                : 'bg-white/5 text-gray-400 hover:text-white'
            }`}
          >
            {tab === 'receive' ? '⬇ Receive' : tab === 'send' ? '⬆ Send' : '📋 History'}
          </button>
        ))}
      </div>

      {/* Receive Tab */}
      {activeTab === 'receive' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-white/10 bg-white/5 p-5 space-y-4">
            <h3 className="text-white font-semibold">Create Payment Request</h3>
            <p className="text-xs text-gray-400">
              Creates a BOLT11 invoice (one-time, widely compatible). BOLT12 has been deprecated in this deployment.
            </p>
            <input
              type="text"
              placeholder="What is this for? (e.g. Donation, Payment)"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              className="w-full rounded-lg bg-white/5 border border-white/10 px-4 py-2.5 text-white text-sm placeholder:text-gray-500 focus:outline-none focus:border-purple-500"
            />
            <input
              type="number"
              placeholder="Amount in sats (required)"
              value={newAmount}
              onChange={(e) => setNewAmount(e.target.value)}
              className="w-full rounded-lg bg-white/5 border border-white/10 px-4 py-2.5 text-white text-sm placeholder:text-gray-500 focus:outline-none focus:border-purple-500"
            />
            <button
              onClick={createPaymentRequest}
              disabled={createLoading}
              className="w-full rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50 transition-colors"
            >
              {createLoading ? 'Creating...' : '⚡ Create Payment Request'}
            </button>
          </div>

          {/* BOLT11 invoice (just created) */}
          {lastInvoice && (
            <div className="rounded-xl border border-yellow-800 bg-yellow-900/20 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-yellow-400 font-semibold text-sm">⚡ BOLT11 Invoice (one-time)</h3>
                <span className="text-xs text-yellow-600">Compatible with all LN wallets</span>
              </div>
              <div className="rounded-lg bg-black/30 p-3 font-mono text-xs text-gray-300 break-all max-h-24 overflow-y-auto">
                {lastInvoice}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={async () => {
                    await navigator.clipboard.writeText(lastInvoice);
                    setInvoiceCopied(true);
                    setTimeout(() => setInvoiceCopied(false), 2000);
                  }}
                  className="flex-1 rounded-lg bg-yellow-600 px-4 py-2 text-sm font-medium text-white hover:bg-yellow-700 transition-colors"
                >
                  {invoiceCopied ? '✓ Copied!' : '📋 Copy Invoice'}
                </button>
                <a
                  href={`lightning:${lastInvoice}`}
                  className="flex-1 rounded-lg border border-yellow-600 px-4 py-2 text-center text-sm font-medium text-yellow-400 hover:bg-yellow-900/30 transition-colors"
                >
                  Open in Wallet
                </a>
              </div>
            </div>
          )}

          {/* Existing BOLT12 offers */}
          <div>
            <h3 className="text-white font-semibold mb-3">Your BOLT12 Offers</h3>
            <LightningOfferCard nodeId={lnNode.id} walletId={walletId} refreshKey={refreshKey} />
          </div>
        </div>
      )}

      {/* Send Tab */}
      {activeTab === 'send' && (
        <div className="rounded-xl border border-white/10 bg-white/5 p-5 space-y-4">
          <h3 className="text-white font-semibold">Send Payment</h3>
          <p className="text-xs text-gray-400">Paste a BOLT11 invoice (lnbc...) or BOLT12 offer (lno...) to pay.</p>
          <textarea
            placeholder="Paste BOLT12 offer (lno1...) or invoice (lnbc...)"
            value={payBolt12}
            onChange={(e) => setPayBolt12(e.target.value)}
            rows={3}
            className="w-full rounded-lg bg-white/5 border border-white/10 px-4 py-2.5 text-white text-sm placeholder:text-gray-500 focus:outline-none focus:border-purple-500 font-mono"
          />
          <input
            type="number"
            placeholder="Amount in sats (if offer is any-amount)"
            value={payAmount}
            onChange={(e) => setPayAmount(e.target.value)}
            className="w-full rounded-lg bg-white/5 border border-white/10 px-4 py-2.5 text-white text-sm placeholder:text-gray-500 focus:outline-none focus:border-purple-500"
          />
          <button
            onClick={async () => {
              if (!payBolt12) {
                setMessage({ type: 'error', text: 'Paste an offer or invoice' });
                return;
              }
              setPayLoading(true);
              setMessage(null);
              try {
                if (!wallet) throw new Error('Wallet is locked');
                await wallet.payLightningInvoice(
                  payBolt12,
                  payAmount ? parseInt(payAmount) : undefined
                );
                setMessage({ type: 'success', text: 'Payment sent!' });
                setPayBolt12('');
                setPayAmount('');
              } catch (error) {
                setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Network error' });
              } finally {
                setPayLoading(false);
              }
            }}
            disabled={payLoading}
            className="w-full rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-medium text-white hover:bg-amber-600 disabled:opacity-50 transition-colors"
          >
            {payLoading ? 'Sending...' : '⚡ Send Payment'}
          </button>
        </div>
      )}

      {/* Payments Tab */}
      {activeTab === 'payments' && (
        <LightningPayments nodeId={lnNode.id} walletId={walletId} />
      )}
    </div>
  );
}

// ── Asset Detail View ──

function AssetDetailView({ chain }: { chain: WalletChain }) {
  const { wallet } = useWebWallet();
  const [activeTab, setActiveTab] = useState<Tab>('send');

  // Honor ?tab=send|receive|history (set by the dashboard's per-asset actions).
  // Read from window rather than useSearchParams to avoid a build-time Suspense
  // requirement on this client route.
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'receive' || t === 'send' || t === 'history') {
      setActiveTab(t as Tab);
    }
  }, []);
  const [totalBalance, setTotalBalance] = useState('0');
  const [usdValue, setUsdValue] = useState(0);
  const [displayCurrency, setDisplayCurrency] = useState<FiatCurrency>('USD');
  const [displayFiatValue, setDisplayFiatValue] = useState(0);
  const [loadingBalance, setLoadingBalance] = useState(true);

  const fetchBalance = useCallback(async () => {
    if (!wallet) return;
    setLoadingBalance(true);
    try {
      const data = await wallet.getTotalBalanceUSD();
      const chainBalances = data.balances.filter((b) => b.chain === chain);
      let total = chainBalances.reduce((sum, b) => sum + parseFloat(b.balance), 0);
      const usd = chainBalances.reduce((sum, b) => sum + b.usdValue, 0);

      if (chain === 'LN' && total <= 0) {
        try {
          const nativeBalances = await wallet.getBalances({ chain, refresh: true });
          total = nativeBalances.reduce((sum, b) => sum + parseFloat(b.balance), 0);
        } catch (e) {
          console.warn('Failed LN native balance fallback:', e);
        }
      }

      setTotalBalance(total > 0 ? total.toString() : '0');
      setUsdValue(usd);
      setDisplayFiatValue(usd);
    } catch (err: unknown) {
      console.error('Failed to fetch chain balance:', err);
    } finally {
      setLoadingBalance(false);
    }
  }, [wallet, chain]);

  useEffect(() => {
    fetchBalance();
  }, [fetchBalance]);


  useEffect(() => {
    if (!wallet || typeof wallet.getSettings !== 'function') return;
    wallet.getSettings().then((settings) => {
      if (settings?.displayCurrency) {
        setDisplayCurrency(settings.displayCurrency);
      }
    }).catch(() => {});
  }, [wallet]);

  useEffect(() => {
    const total = parseFloat(totalBalance || '0');
    if (!Number.isFinite(total) || total <= 0) {
      setDisplayFiatValue(0);
      return;
    }

    if (displayCurrency === 'USD') {
      setDisplayFiatValue(usdValue);
      return;
    }

    const rateCoin = chain === 'LN' ? 'BTC' : chain;
    fetch(`/api/rates?coin=${rateCoin}&fiat=${displayCurrency}`)
      .then((res) => res.json())
      .then((data) => {
        if (data?.success && typeof data.rate === 'number' && data.rate > 0) {
          setDisplayFiatValue(total * data.rate);
        } else {
          setDisplayFiatValue(usdValue);
        }
      })
      .catch(() => {
        setDisplayFiatValue(usdValue);
      });
  }, [chain, totalBalance, usdValue, displayCurrency]);

  const chainName = CHAIN_NAMES[chain] || chain;
  const chainSymbol = CHAIN_SYMBOLS[chain] || chain;

  const tabs: { id: Tab; label: string; color: string }[] = [
    { id: 'send', label: 'Send', color: 'purple' },
    { id: 'receive', label: 'Receive', color: 'green' },
    { id: 'history', label: 'History', color: 'blue' },
  ];

  return (
    <>
      <WalletHeader />
      <div className="mx-auto max-w-2xl px-4 py-6 space-y-6">
        {/* Back link */}
        <Link
          href="/web-wallet"
          className="inline-flex items-center text-sm text-gray-400 hover:text-gray-200 transition-colors"
        >
          &larr; Dashboard
        </Link>

        {/* Header */}
        <div className="rounded-2xl bg-gradient-to-br from-purple-600/20 to-pink-600/20 border border-purple-500/20 p-6">
          <div className="flex items-center gap-3 mb-4">
            <ChainBadge chain={chain} />
            <h1 className="text-2xl font-bold text-white">{chainName}</h1>
          </div>
          {loadingBalance ? (
            <div className="space-y-2">
              <div className="h-10 w-48 bg-white/10 rounded-lg animate-pulse" />
              <div className="h-5 w-24 bg-white/10 rounded-lg animate-pulse" />
            </div>
          ) : (
            <>
              <p className="text-3xl font-bold text-white">
                {totalBalance} {chainSymbol}
              </p>
              {chain === 'LN' && (
                <p className="text-xs text-gray-300 mt-1">
                  Native: {Math.round((parseFloat(totalBalance || '0') || 0) * 100_000_000).toLocaleString('en-US')} sats
                </p>
              )}
              <p className="text-sm text-gray-400 mt-1">
                ≈ {SUPPORTED_FIAT_CURRENCIES.find(c => c.code === displayCurrency)?.symbol}{displayFiatValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {displayCurrency}
              </p>
            </>
          )}
        </div>

        {/* Tabs */}
        <div className="flex rounded-xl border border-white/10 bg-white/5 p-1">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`flex-1 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors ${
                activeTab === tab.id
                  ? 'bg-purple-600 text-white shadow-sm'
                  : 'text-gray-400 hover:text-white hover:bg-white/5'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {chain === 'NANO' && <NanoReceivePending onReceived={fetchBalance} />}

        {/* Tab content */}
        {activeTab === 'send' && (
          <SendTab chain={chain} onSuccess={fetchBalance} onSwitchToReceive={() => setActiveTab('receive')} />
        )}
        {activeTab === 'receive' && (
          <ReceiveTab key={`${wallet?.walletId}:${chain}`} chain={chain} />
        )}
        {activeTab === 'history' && (
          <HistoryTab chain={chain} />
        )}
      </div>
    </>
  );
}

// ── Nano: receive pending ──

/**
 * Nano funds sent to an address stay "receivable" until the address publishes
 * a receive block. Sending pockets them automatically; this lets the user do
 * it without sending. Moves nothing out of the wallet, so no password step.
 */
function NanoReceivePending({ onReceived }: { onReceived: () => void }) {
  const { wallet } = useWebWallet();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const receiveAll = async () => {
    if (!wallet) return;
    setBusy(true);
    setMessage(null);
    try {
      const addrs = await wallet.getAddresses({ chain: 'NANO' });
      let received = 0;
      for (const a of addrs) {
        const r = await wallet.receiveNanoPending(a.address);
        if (r) received++;
      }
      setMessage(
        received > 0
          ? { type: 'success', text: `Received pending XNO on ${received} address${received === 1 ? '' : 'es'}.` }
          : { type: 'success', text: 'Nothing pending to receive.' }
      );
      if (received > 0) onReceived();
    } catch (err: unknown) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Receive failed' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-4 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-gray-400">
          Incoming XNO is pending until received. Sending receives it automatically.
        </p>
        <button
          onClick={receiveAll}
          disabled={busy || !wallet}
          className="shrink-0 rounded-lg bg-purple-600 px-3 py-2 text-xs font-medium text-white hover:bg-purple-500 disabled:opacity-50 transition-colors"
        >
          {busy ? 'Receiving…' : 'Receive pending'}
        </button>
      </div>
      {message && (
        <p className={`text-xs ${message.type === 'success' ? 'text-green-400' : 'text-red-400'}`}>{message.text}</p>
      )}
    </div>
  );
}

// ── Send Tab ──

function SendTab({ chain, onSuccess, onSwitchToReceive }: { chain: WalletChain; onSuccess: () => void; onSwitchToReceive: () => void }) {
  const router = useRouter();
  const { wallet } = useWebWallet();

  const [step, setStep] = useState<SendStep>('form');
  const [fromAddress, setFromAddress] = useState('');
  const [addresses, setAddresses] = useState<WalletAddress[]>([]);
  const [loadingAddrs, setLoadingAddrs] = useState(false);
  // Balance per sending address. The header on this page shows the sum across
  // every derived address, but a transfer spends exactly one of them, so the
  // selector has to show which one actually holds the money.
  const [addrBalances, setAddrBalances] = useState<Record<string, string>>({});
  const [toAddress, setToAddress] = useState('');
  const [amount, setAmount] = useState('');
  const [priority, setPriority] = useState<Priority>('medium');
  const [fees, setFees] = useState<Record<Priority, FeeInfo> | null>(null);
  const [loadingFees, setLoadingFees] = useState(false);
  const [txHash, setTxHash] = useState('');
  const [error, setError] = useState('');
  const [addressError, setAddressError] = useState('');
  const [amountError, setAmountError] = useState('');
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [txStatus, setTxStatus] = useState<'pending' | 'confirming' | 'confirmed' | 'failed'>('pending');
  const [txConfirmations, setTxConfirmations] = useState(0);
  const txPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Dual input system state
  const [fiatCurrency, setFiatCurrency] = useState<FiatCurrency>('USD');
  const [fiatAmount, setFiatAmount] = useState('');
  const [cryptoAmount, setCryptoAmount] = useState('');
  const [primaryInput, setPrimaryInput] = useState<'fiat' | 'crypto'>('fiat'); // Which input is editable
  const [exchangeRate, setExchangeRate] = useState<number | null>(null);
  const [rateLoading, setRateLoading] = useState(false);
  const [rateError, setRateError] = useState('');
  const debounceRef = useRef<NodeJS.Timeout | undefined>(undefined);

  const chainSymbol = CHAIN_SYMBOLS[chain] || chain;

  const priorityLabels: Record<Priority, string> = {
    low: 'Slow',
    medium: 'Standard',
    high: 'Fast',
  };

  // Fetch exchange rate
  const fetchRate = useCallback(async (chain: string, fiat: string) => {
    if (!chain || !fiat) return;
    
    setRateLoading(true);
    setRateError('');
    
    try {
      const response = await fetch(`/api/rates?coin=${chain}&fiat=${fiat}`);
      const data = await response.json();
      
      if (data.success && data.rate) {
        setExchangeRate(data.rate);
      } else {
        setRateError('Failed to fetch exchange rate');
        setExchangeRate(null);
      }
    } catch (error) {
      setRateError('Failed to fetch exchange rate');
      setExchangeRate(null);
    } finally {
      setRateLoading(false);
    }
  }, []);

  // Debounced rate fetching
  const debouncedFetchRate = useCallback((chain: string, fiat: string) => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
    }
    debounceRef.current = setTimeout(() => {
      fetchRate(chain, fiat);
    }, 300);
  }, [fetchRate]);

  // Calculate crypto amount from fiat
  const calculateCryptoFromFiat = useCallback((fiatValue: string) => {
    if (!fiatValue || !exchangeRate || exchangeRate === 0) {
      setCryptoAmount('');
      return;
    }
    const fiatNum = parseFloat(fiatValue);
    if (isNaN(fiatNum) || fiatNum < 0) {
      setCryptoAmount('');
      return;
    }
    const cryptoValue = fiatNum / exchangeRate;
    setCryptoAmount(cryptoValue.toString());
  }, [exchangeRate]);

  // Calculate fiat amount from crypto
  const calculateFiatFromCrypto = useCallback((cryptoValue: string) => {
    if (!cryptoValue || !exchangeRate) {
      setFiatAmount('');
      return;
    }
    const cryptoNum = parseFloat(cryptoValue);
    if (isNaN(cryptoNum) || cryptoNum < 0) {
      setFiatAmount('');
      return;
    }
    const fiatValue = cryptoNum * exchangeRate;
    setFiatAmount(fiatValue.toFixed(2));
  }, [exchangeRate]);

  // Handle fiat input change
  const handleFiatChange = (value: string) => {
    setFiatAmount(value);
    if (primaryInput === 'fiat') {
      calculateCryptoFromFiat(value);
    }
  };

  // Handle crypto input change
  const handleCryptoChange = (value: string) => {
    setCryptoAmount(value);
    if (primaryInput === 'crypto') {
      calculateFiatFromCrypto(value);
    }
  };

  // Toggle primary input
  const togglePrimaryInput = () => {
    const newPrimary = primaryInput === 'fiat' ? 'crypto' : 'fiat';
    setPrimaryInput(newPrimary);
    
    // Recalculate based on new primary
    if (newPrimary === 'fiat' && fiatAmount) {
      calculateCryptoFromFiat(fiatAmount);
    } else if (newPrimary === 'crypto' && cryptoAmount) {
      calculateFiatFromCrypto(cryptoAmount);
    }
  };

  // Fetch rate when chain or fiat currency changes
  useEffect(() => {
    if (chain && fiatCurrency) {
      debouncedFetchRate(chain, fiatCurrency);
    }
  }, [chain, fiatCurrency, debouncedFetchRate]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = undefined;
      }
    };
  }, []);

  // Update form amount when crypto amount changes
  useEffect(() => {
    setAmount(cryptoAmount);
  }, [cryptoAmount]);

  // Fetch addresses for this chain, with the balance backing each one
  const fetchAddresses = useCallback(async () => {
    if (!wallet) return;
    setLoadingAddrs(true);
    try {
      const data = await wallet.getAddresses({ chain });
      const mapped = data.map((a) => ({
        id: a.addressId,
        address: a.address,
        chain: a.chain,
        index: a.derivationIndex ?? 0,
      }));
      setAddresses(mapped);

      if (mapped.length === 0) {
        setAddrBalances({});
        setFromAddress('');
        return;
      }

      // Default to the address that can actually fund a transfer. Picking the
      // oldest one instead is what made a wallet holding $21 across two
      // addresses refuse a $10 send: the default held $0.65.
      let balances: Record<string, string> = {};
      try {
        const fetched = await wallet.getBalances({ chain, refresh: true });
        for (const b of fetched) {
          if (b.address) balances[b.address] = b.balance;
        }
      } catch (err: unknown) {
        console.warn('Failed to fetch per-address balances:', err);
        balances = {};
      }
      setAddrBalances(balances);

      const bestFunded = [...mapped].sort(
        (a, b) =>
          parseFloat(balances[b.address] ?? '0') - parseFloat(balances[a.address] ?? '0')
      )[0];
      setFromAddress(bestFunded.address);
    } catch (err: unknown) {
      console.error('Failed to fetch addresses:', err);
      setAddresses([]);
      setAddrBalances({});
      setFromAddress('');
    } finally {
      setLoadingAddrs(false);
    }
  }, [wallet, chain]);

  useEffect(() => {
    fetchAddresses();
  }, [fetchAddresses]);

  // Fetch fees
  const fetchFees = useCallback(async () => {
    if (!wallet) return;
    setLoadingFees(true);
    try {
      const estimate = await wallet.estimateFee(chain);
      setFees({
        low: { fee: estimate.low.fee, feeCurrency: estimate.low.feeCurrency },
        medium: { fee: estimate.medium.fee, feeCurrency: estimate.medium.feeCurrency },
        high: { fee: estimate.high.fee, feeCurrency: estimate.high.feeCurrency },
      });
    } catch (err: unknown) {
      console.error('Failed to fetch fee estimates:', err);
      setFees(null);
    } finally {
      setLoadingFees(false);
    }
  }, [wallet, chain]);

  useEffect(() => {
    fetchFees();
  }, [fetchFees]);

  /** Balance of the one address this transfer will spend from. */
  const selectedBalance = fromAddress ? addrBalances[fromAddress] : undefined;

  /** Network fee for the chosen speed, in the chain's native currency. */
  const selectedFee = fees ? fees[priority].fee : undefined;

  /** Largest amount the selected address can send, fee and rent floor included. */
  const maxAmount =
    selectedBalance !== undefined
      ? maxSpendable({ chain, balance: selectedBalance, fee: selectedFee })
      : undefined;

  const shortAddr = (addr: string) => `${addr.slice(0, 6)}…${addr.slice(-4)}`;

  const handleUseMax = () => {
    if (!maxAmount) return;
    setPrimaryInput('crypto');
    setCryptoAmount(maxAmount);
    calculateFiatFromCrypto(maxAmount);
    setAmountError('');
  };

  const validateForm = (): boolean => {
    let valid = true;
    if (!fromAddress) {
      valid = false;
    }
    if (!toAddress.trim()) {
      setAddressError('Address is required');
      valid = false;
    } else {
      setAddressError('');
    }
    if (!cryptoAmount || parseFloat(cryptoAmount) <= 0) {
      setAmountError('Amount must be greater than 0');
      valid = false;
    } else if (selectedBalance === undefined) {
      // No balance for this address yet — let the API and the node decide.
      setAmountError('');
    } else {
      const verdict = checkSpendable({
        chain,
        balance: selectedBalance,
        amount: cryptoAmount,
        fee: selectedFee,
      });
      if (verdict.ok) {
        setAmountError('');
      } else {
        // When a sibling address could fund this, name it: the whole failure
        // mode was the payer having the money on a different derived address.
        let message = verdict.message;
        if (verdict.code === 'INSUFFICIENT_BALANCE') {
          const alternative = addresses.find(
            (a) =>
              a.address !== fromAddress &&
              checkSpendable({
                chain,
                balance: addrBalances[a.address] ?? '0',
                amount: cryptoAmount,
                fee: selectedFee,
              }).ok
          );
          if (alternative) {
            message +=
              ` Index ${alternative.index} (${shortAddr(alternative.address)}) holds ` +
              `${addrBalances[alternative.address]} ${chainSymbol} and can cover it.`;
          }
        }
        setAmountError(message);
        valid = false;
      }
    }
    return valid;
  };

  const handleReview = () => {
    if (!validateForm()) return;
    setStep('confirm');
  };

  const handleConfirmSend = () => {
    setPassword('');
    setPasswordError('');
    setStep('password');
  };

  const handleSend = async () => {
    if (!wallet) return;
    setStep('sending');
    setError('');
    try {
      const result = await wallet.send({
        chain,
        fromAddress,
        toAddress: toAddress.trim(),
        amount,
        priority,
      });
      setTxHash(result.txHash);
      setStep('success');
      onSuccess();
    } catch (err: unknown) {
      console.error('Send transaction failed:', err);
      setError(err instanceof Error ? err.message : 'Transaction failed');
      setStep('error');
    }
  };

  const handlePasswordSubmit = async () => {
    if (!password) {
      setPasswordError('Password is required');
      return;
    }
    const active = getActiveWallet();
    if (!active) {
      setPasswordError('Wallet data not found');
      return;
    }
    const result = await decryptWithPassword(active.encrypted, password);
    if (!result) {
      setPasswordError('Incorrect password');
      return;
    }
    setPassword('');
    await handleSend();
  };

  // Poll tx status after success
  useEffect(() => {
    if (step !== 'success' || !wallet || !txHash) return;

    const pollTxStatus = async () => {
      try {
        const txData = await wallet.getTransactions({
          limit: 5,
          direction: 'outgoing',
        });
        const tx = txData.transactions.find((t) => t.txHash === txHash);
        if (tx) {
          setTxStatus(tx.status as typeof txStatus);
          setTxConfirmations(tx.confirmations);
          if (tx.status === 'confirmed') {
            if (txPollRef.current) {
              clearInterval(txPollRef.current);
              txPollRef.current = null;
            }
          }
        }
      } catch (err: unknown) {
        console.error('Failed to poll tx status:', err);
      }
    };

    pollTxStatus();
    txPollRef.current = setInterval(pollTxStatus, TX_POLL_MS);

    return () => {
      if (txPollRef.current) {
        clearInterval(txPollRef.current);
        txPollRef.current = null;
      }
    };
  }, [step, wallet, txHash]);

  const resetForm = () => {
    setStep('form');
    setToAddress('');
    setAmount('');
    setPriority('medium');
    setTxHash('');
    setError('');
    setAddressError('');
    setAmountError('');
    setPassword('');
    setPasswordError('');
    setTxStatus('pending');
    setTxConfirmations(0);
    // Reset dual input state
    setFiatAmount('');
    setCryptoAmount('');
    setPrimaryInput('fiat');
    setExchangeRate(null);
    setRateError('');
  };

  // ── Render steps ──

  if (step === 'form') {
    return (
      <div className="space-y-6">
        {/* From address selector */}
        <div className="space-y-2">
          <label className="block text-sm font-medium text-gray-300">
            From Address
          </label>
          {loadingAddrs ? (
            <div className="h-12 rounded-lg bg-white/5 animate-pulse" aria-busy="true" />
          ) : addresses.length > 0 ? (
            <select
              value={fromAddress}
              onChange={(e) => {
                setFromAddress(e.target.value);
                setAmountError('');
              }}
              aria-label="From address"
              className="w-full rounded-lg border border-white/10 bg-white/5 px-4 py-3 text-white font-mono text-sm focus:border-purple-500 focus:outline-none focus:ring-1 focus:ring-purple-500 appearance-none"
            >
              {addresses.map((a) => (
                <option key={a.id} value={a.address} className="bg-slate-900">
                  {a.address.slice(0, 12)}...{a.address.slice(-8)}
                  {addrBalances[a.address] !== undefined
                    ? ` — ${addrBalances[a.address]} ${chainSymbol}`
                    : ''}
                </option>
              ))}
            </select>
          ) : (
            <div className="rounded-lg border border-yellow-500/30 bg-yellow-500/5 p-3" role="alert">
              <p className="text-xs text-yellow-400">
                No {chain} addresses found.{' '}
                <button
                  onClick={onSwitchToReceive}
                  className="underline hover:text-yellow-300"
                >
                  Derive one first
                </button>
              </p>
            </div>
          )}
          {selectedBalance !== undefined && (
            <p className="text-xs text-gray-400" data-testid="from-address-balance">
              Spendable from this address: {selectedBalance} {chainSymbol}
              {addresses.length > 1 && (
                <span className="text-gray-500">
                  {' '}
                  — the balance above this tab is the total across all{' '}
                  {addresses.length} {chain} addresses.
                </span>
              )}
            </p>
          )}
        </div>

        {/* Recipient */}
        <div className="space-y-2">
          <label htmlFor="asset-recipient-address" className="block text-sm font-medium text-gray-300">
            Recipient Address
          </label>
          <input
            id="asset-recipient-address"
            type="text"
            value={toAddress}
            onChange={(e) => {
              setToAddress(e.target.value);
              setAddressError('');
            }}
            placeholder="Enter recipient address"
            className={`w-full rounded-lg border bg-white/5 px-4 py-3 text-white placeholder-gray-500 font-mono text-sm focus:outline-none focus:ring-1 ${
              addressError
                ? 'border-red-500 focus:border-red-500 focus:ring-red-500'
                : 'border-white/10 focus:border-purple-500 focus:ring-purple-500'
            }`}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={!!addressError}
            aria-describedby={addressError ? 'asset-address-error' : undefined}
          />
          {addressError && (
            <p id="asset-address-error" className="text-xs text-red-400" role="alert">{addressError}</p>
          )}
        </div>

        {/* Dual Amount Input */}
        <div>
          <label className="block text-sm font-medium text-gray-300 mb-2">
            Amount *
          </label>
          
          {/* Fiat Currency Selector */}
          <div className="mb-3">
            <select
              value={fiatCurrency}
              onChange={(e) => setFiatCurrency(e.target.value as FiatCurrency)}
              className="w-32 px-3 py-1 text-sm border border-white/10 rounded-md focus:ring-2 focus:ring-purple-500 focus:border-transparent bg-white/5 text-white"
            >
              {SUPPORTED_FIAT_CURRENCIES.map((currency) => (
                <option key={currency.code} value={currency.code} className="bg-slate-900">
                  {currency.code} ({currency.symbol})
                </option>
              ))}
            </select>
          </div>

          {/* Dual Input Container */}
          <div className="space-y-3">
            {/* Fiat Input */}
            <div className="relative">
              <div className="flex items-center">
                <span className="text-sm text-gray-500 dark:text-gray-400 w-12">
                  {SUPPORTED_FIAT_CURRENCIES.find(c => c.code === fiatCurrency)?.symbol}
                </span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={fiatAmount}
                  onChange={(e) => {
                    handleFiatChange(e.target.value);
                    setAmountError('');
                  }}
                  disabled={primaryInput !== 'fiat'}
                  className="flex-1 px-4 py-2 border border-white/10 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-transparent bg-white/5 text-white placeholder-gray-500 disabled:bg-white/10 disabled:text-gray-500"
                  placeholder={`0.00 ${fiatCurrency}`}
                />
              </div>
              {primaryInput === 'fiat' && (
                <span className="absolute right-3 top-2.5 text-sm text-purple-400">Primary</span>
              )}
            </div>

            {/* Toggle Button */}
            <div className="flex justify-center">
              <button
                type="button"
                onClick={togglePrimaryInput}
                className="p-2 text-gray-500 hover:text-purple-400 dark:text-gray-400 dark:hover:text-purple-400 transition-colors"
                title="Switch primary input"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" />
                </svg>
              </button>
            </div>

            {/* Crypto Input */}
            <div className="relative">
              <div className="flex items-center">
                <span className="text-sm text-gray-500 dark:text-gray-400 w-12">
                  {chainSymbol}
                </span>
                <input
                  type="number"
                  step="any"
                  min="0.000001"
                  data-testid="amount-field"
                  value={cryptoAmount}
                  onChange={(e) => {
                    handleCryptoChange(e.target.value);
                    setAmountError('');
                  }}
                  disabled={primaryInput !== 'crypto'}
                  className="flex-1 px-4 py-2 border border-white/10 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-transparent bg-white/5 text-white placeholder-gray-500 disabled:bg-white/10 disabled:text-gray-500"
                  placeholder={`0.000000 ${chainSymbol}`}
                />
                {maxAmount !== undefined && parseFloat(maxAmount) > 0 && (
                  <button
                    type="button"
                    onClick={handleUseMax}
                    data-testid="use-max-amount"
                    title={`Send the most this address can: ${maxAmount} ${chainSymbol}`}
                    className="ml-2 shrink-0 rounded-md border border-purple-500/30 bg-purple-500/10 px-2 py-1 text-xs text-purple-300 hover:bg-purple-500/20 transition-colors"
                  >
                    Max
                  </button>
                )}
              </div>
              {primaryInput === 'crypto' && (
                <span
                  className={`absolute top-2.5 text-sm text-purple-400 ${
                    maxAmount !== undefined && parseFloat(maxAmount) > 0 ? 'right-16' : 'right-3'
                  }`}
                >
                  Primary
                </span>
              )}
            </div>
          </div>

          {/* Exchange Rate Display */}
          <div className="mt-2 text-sm text-gray-400">
            {rateLoading ? (
              <span>Loading exchange rate...</span>
            ) : rateError ? (
              <span className="text-red-400">{rateError}</span>
            ) : exchangeRate ? (
              <span>
                1 {chainSymbol} = {SUPPORTED_FIAT_CURRENCIES.find(c => c.code === fiatCurrency)?.symbol}{exchangeRate.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })} {fiatCurrency}
              </span>
            ) : null}
          </div>

          {amountError && (
            <p className="text-xs text-red-400 mt-1">{amountError}</p>
          )}
        </div>

        {/* Fee selector */}
        <div className="space-y-2">
          <label className="block text-sm font-medium text-gray-300">
            Transaction Speed
          </label>
          {loadingFees ? (
            <div className="h-16 rounded-lg bg-white/5 animate-pulse" aria-busy="true" />
          ) : (
            <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Transaction speed">
              {(['low', 'medium', 'high'] as const).map((level) => (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={priority === level}
                  onClick={() => setPriority(level)}
                  className={`rounded-lg border p-3 text-center transition-colors ${
                    priority === level
                      ? 'border-purple-500 bg-purple-500/10 text-white'
                      : 'border-white/10 bg-white/5 text-gray-400 hover:border-white/20'
                  }`}
                >
                  <p className="text-xs font-medium">{priorityLabels[level]}</p>
                  {fees && (
                    <p className="mt-1 text-[10px] text-gray-400">
                      {fees[level].fee} {fees[level].feeCurrency}
                    </p>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          onClick={handleReview}
          disabled={!fromAddress || !toAddress || !cryptoAmount}
          className="w-full rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Review Transaction
        </button>
      </div>
    );
  }

  if (step === 'confirm') {
    return (
      <div className="space-y-6">
        <div className="rounded-xl border border-white/10 bg-white/5 p-6 space-y-4">
          <h2 className="text-lg font-semibold text-white">Confirm Transaction</h2>
          <div className="space-y-3">
            <ConfirmRow label="Chain" value={CHAIN_NAMES[chain] || chain} />
            <ConfirmRow label="From" value={`${fromAddress.slice(0, 10)}...${fromAddress.slice(-6)}`} mono />
            <ConfirmRow label="To" value={`${toAddress.slice(0, 10)}...${toAddress.slice(-6)}`} mono />
            <ConfirmRow label="Amount" value={`${cryptoAmount} ${chainSymbol}`} />
            <ConfirmRow label="Speed" value={priorityLabels[priority]} />
            {fees && (
              <ConfirmRow label="Est. Fee" value={`${fees[priority].fee} ${fees[priority].feeCurrency}`} />
            )}
          </div>
        </div>

        <div className="rounded-xl border border-yellow-500/30 bg-yellow-500/5 p-4" role="alert">
          <p className="text-xs text-yellow-400">
            Please verify the address carefully. Transactions cannot be reversed.
          </p>
        </div>

        <div className="flex gap-3">
          <button
            onClick={() => setStep('form')}
            className="flex-1 rounded-xl border border-white/10 bg-white/5 px-6 py-3 text-sm text-gray-300 hover:bg-white/10 transition-colors"
          >
            Edit
          </button>
          <button
            onClick={handleConfirmSend}
            className="flex-1 rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 transition-colors"
          >
            Send Now
          </button>
        </div>
      </div>
    );
  }

  if (step === 'password') {
    return (
      <div className="space-y-6">
        <div className="rounded-xl border border-white/10 bg-white/5 p-6 space-y-4">
          <h2 className="text-lg font-semibold text-white">Enter Password</h2>
          <p className="text-sm text-gray-400">
            Enter your wallet password to authorize this transaction.
          </p>
          <div className="space-y-2">
            <label htmlFor="asset-send-password" className="block text-sm font-medium text-gray-300">
              Password
            </label>
            <input
              id="asset-send-password"
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setPasswordError('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handlePasswordSubmit();
              }}
              placeholder="Enter your password"
              className={`w-full rounded-lg border bg-white/5 px-4 py-3 text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-1 ${
                passwordError
                  ? 'border-red-500 focus:border-red-500 focus:ring-red-500'
                  : 'border-white/10 focus:border-purple-500 focus:ring-purple-500'
              }`}
              autoFocus
              aria-invalid={!!passwordError}
              aria-describedby={passwordError ? 'asset-password-error' : undefined}
            />
            {passwordError && (
              <p id="asset-password-error" className="text-xs text-red-400" role="alert">{passwordError}</p>
            )}
          </div>
        </div>

        <div className="flex gap-3">
          <button
            onClick={() => {
              setPassword('');
              setPasswordError('');
              setStep('confirm');
            }}
            className="flex-1 rounded-xl border border-white/10 bg-white/5 px-6 py-3 text-sm text-gray-300 hover:bg-white/10 transition-colors"
          >
            Back
          </button>
          <button
            onClick={handlePasswordSubmit}
            disabled={!password}
            className="flex-1 rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Authorize &amp; Send
          </button>
        </div>
      </div>
    );
  }

  if (step === 'sending') {
    return (
      <div className="flex flex-col items-center justify-center py-16 space-y-4" aria-busy="true">
        <div className="h-12 w-12 animate-spin rounded-full border-3 border-purple-500 border-t-transparent" />
        <p className="text-sm text-gray-400">Signing &amp; broadcasting...</p>
      </div>
    );
  }

  if (step === 'success') {
    return (
      <div className="space-y-6 text-center py-8">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-green-500/20">
          <svg className="h-8 w-8 text-green-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        </div>
        <div>
          <h2 className="text-xl font-bold text-white">Transaction Sent</h2>
          <p className="mt-1 text-sm text-gray-400">
            {cryptoAmount} {chainSymbol} sent successfully
          </p>
        </div>

        {/* Live tx status */}
        <div className="flex items-center justify-center gap-2">
          <TxStatusBadge status={txStatus} confirmations={txConfirmations} />
        </div>

        {txHash && (
          <p className="text-xs text-gray-400 font-mono break-all">TX: {txHash}</p>
        )}

        <div className="flex gap-3">
          <button
            onClick={resetForm}
            className="flex-1 rounded-xl border border-white/10 bg-white/5 px-6 py-3 text-sm text-gray-300 hover:bg-white/10 transition-colors"
          >
            Send Another
          </button>
          <a
            href={`${EXPLORER_URLS[chain] || '/web-wallet'}${txHash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex-1 rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white hover:bg-purple-500 transition-colors text-center"
          >
            View on Explorer ↗
          </a>
        </div>
      </div>
    );
  }

  // step === 'error'
  return (
    <div className="space-y-6 text-center py-8">
      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-red-500/20">
        <svg className="h-8 w-8 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </div>
      <div>
        <h2 className="text-xl font-bold text-white">Transaction Failed</h2>
        <p className="mt-2 text-sm text-red-400">{error}</p>
      </div>
      <button
        onClick={resetForm}
        className="rounded-xl bg-purple-600 px-8 py-3 text-sm font-semibold text-white hover:bg-purple-500 transition-colors"
      >
        Try Again
      </button>
    </div>
  );
}

// ── Receive Tab ──

// Only exact Receive destinations. Swap and bridge use different slugs for BNB and Solana.
const BITPONT_NETWORKS = {
  ethereum: { name: 'Ethereum', swap: 'ethereum/', bridge: 'ethereum' },
  polygon: { name: 'Polygon', swap: 'polygon/', bridge: 'polygon' },
  solana: { name: 'Solana', swap: '', bridge: 'solana' },
  base: { name: 'Base', swap: 'base/', bridge: 'base' },
  bnb: { name: 'BNB Smart Chain', swap: 'bnb/', bridge: 'evm-56' },
};

type ReceiveMarket = {
  network: keyof typeof BITPONT_NETWORKS;
  token: string;
  swapFrom: string;
};

const RECEIVE_MARKETS: Partial<Record<WalletChain, ReceiveMarket>> = {
  ETH: { network: 'ethereum', token: 'ETH', swapFrom: 'USDC' },
  POL: { network: 'polygon', token: 'POL', swapFrom: 'USDC' },
  SOL: { network: 'solana', token: 'SOL', swapFrom: 'USDC' },
  BNB: { network: 'bnb', token: 'BNB', swapFrom: 'USDC' },
  USDC_ETH: { network: 'ethereum', token: 'USDC', swapFrom: 'ETH' },
  USDC_POL: { network: 'polygon', token: 'USDC', swapFrom: 'POL' },
  USDC_SOL: { network: 'solana', token: 'USDC', swapFrom: 'SOL' },
  USDC_BASE: { network: 'base', token: 'USDC', swapFrom: 'ETH' },
  USDT_ETH: { network: 'ethereum', token: 'USDT', swapFrom: 'ETH' },
  USDT_POL: { network: 'polygon', token: 'USDT', swapFrom: 'POL' },
  USDT_SOL: { network: 'solana', token: 'USDT', swapFrom: 'SOL' },
};

function ReceiveOptions({ market }: { market: ReceiveMarket }) {
  const { network, token, swapFrom } = market;
  const destination = BITPONT_NETWORKS[network];
  const source = network === 'base' ? BITPONT_NETWORKS.solana : BITPONT_NETWORKS.base;
  const output = token.toLowerCase();
  const swap = `https://www.bitpont.com/swap/${destination.swap}${swapFrom.toLowerCase()}/${output}/`;
  const bridge = `https://www.bitpont.com/bridge/${source.bridge}/usdc/${destination.bridge}/${output}/`;
  const incoming = `https://www.bitpont.com/bridge/tokens/${destination.bridge}/${output}/receive/`;

  return (
    <details className="rounded-lg border border-white/10 p-3 text-sm text-gray-300">
      <summary className="cursor-pointer font-medium text-white">
        Need {token} on {destination.name}?
      </summary>
      <p className="mt-2 text-xs">
        Already have {token} on {destination.name}? Use the address below. These links open
        Bitpont, a third party that may charge a fee. Choose your input there. Your address
        stays here. Check the output token, network, recipient and minimum received before approving.
      </p>
      <div className="mt-3 flex flex-wrap gap-3 text-purple-300">
        <a className="underline" href={swap} target="_blank" rel="noopener noreferrer">
          Swap {swapFrom} for {token}
        </a>
        <a className="underline" href={bridge} target="_blank" rel="noopener noreferrer">
          Bridge USDC from {source.name}{token !== 'USDC' && ` for ${token}`}
        </a>
        <a className="underline" href={incoming} target="_blank" rel="noopener noreferrer">
          Browse other networks for {token} on {destination.name}
        </a>
      </div>
    </details>
  );
}

function ReceiveTab({ chain }: { chain: WalletChain }) {
  const router = useRouter();
  const { wallet } = useWebWallet();

  const [addresses, setAddresses] = useState<WalletAddress[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isDeriving, setIsDeriving] = useState(false);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [error, setError] = useState('');
  const [deposit, setDeposit] = useState<{ address: string; amount: string } | null>(null);
  const [redirectCountdown, setRedirectCountdown] = useState(0);

  const addressRequestRef = useRef(0);
  const balancesRef = useRef<Map<string, string>>(new Map());
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const chainSymbol = CHAIN_SYMBOLS[chain] || chain;
  const market = RECEIVE_MARKETS[chain];

  const fetchAddresses = useCallback(async () => {
    if (!wallet) return;
    // Generating an address can start a refresh while the initial lookup is pending.
    const requestId = ++addressRequestRef.current;
    setIsLoading(true);
    try {
      const data = await wallet.getAddresses({ chain });
      if (requestId !== addressRequestRef.current) return;
      // The QR, copy action and funding links must all use the selected asset.
      if (data.some((entry) =>
        entry?.chain !== chain || typeof entry.address !== 'string' || !entry.address || /\s/.test(entry.address)
      )) {
        setAddresses([]);
        setLookupFailed(true);
        return;
      }
      setLookupFailed(false);
      setAddresses(
        data.map((a) => ({
          id: a.addressId,
          chain: a.chain,
          address: a.address,
          index: a.derivationIndex ?? 0,
        }))
      );
    } catch (err: unknown) {
      if (requestId !== addressRequestRef.current) return;
      console.error('Failed to fetch addresses:', err);
      setAddresses([]);
      setLookupFailed(true);
    } finally {
      if (requestId === addressRequestRef.current) setIsLoading(false);
    }
  }, [wallet, chain]);

  useEffect(() => {
    fetchAddresses();
  }, [fetchAddresses]);

  // Initialize baseline balances
  const initializeBalances = useCallback(async () => {
    if (!wallet || addresses.length === 0) return;
    try {
      const balances = await wallet.getBalances({ chain, refresh: true });
      const map = new Map<string, string>();
      for (const b of balances) {
        const key = `${b.chain}:${b.address}`;
        map.set(key, b.balance);
      }
      balancesRef.current = map;
    } catch (err: unknown) {
      console.error('Failed to initialize balances:', err);
    }
  }, [wallet, addresses, chain]);

  useEffect(() => {
    initializeBalances();
  }, [initializeBalances]);

  // Poll for deposits
  const checkForDeposits = useCallback(async () => {
    if (!wallet || addresses.length === 0 || deposit) return;
    try {
      const balances = await wallet.getBalances({ chain, refresh: true });
      for (const b of balances) {
        const key = `${b.chain}:${b.address}`;
        const previous = balancesRef.current.get(key);
        if (previous !== undefined) {
          const prevAmount = parseFloat(previous);
          const newAmount = parseFloat(b.balance);
          if (newAmount > prevAmount && newAmount > 0) {
            const depositAmount = (newAmount - prevAmount).toString();
            console.log(`[AssetReceive] Deposit detected: ${depositAmount} ${b.chain} at ${b.address.slice(0, 8)}...${b.address.slice(-4)}`);
            setDeposit({ address: b.address, amount: depositAmount });
            return;
          }
        }
        balancesRef.current.set(key, b.balance);
      }
    } catch (err: unknown) {
      console.error('Deposit check failed:', err);
    }
  }, [wallet, addresses, chain, deposit]);

  useEffect(() => {
    if (addresses.length === 0 || deposit) {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
      return;
    }
    pollRef.current = setInterval(checkForDeposits, DEPOSIT_POLL_MS);
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [addresses, checkForDeposits, deposit]);

  // Redirect countdown after deposit
  useEffect(() => {
    if (!deposit) return;
    const REDIRECT_DELAY_MS = 4_000;
    const seconds = Math.ceil(REDIRECT_DELAY_MS / 1000);
    setRedirectCountdown(seconds);

    const countdownInterval = setInterval(() => {
      setRedirectCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(countdownInterval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    const redirectTimer = setTimeout(() => {
      router.push('/web-wallet');
    }, REDIRECT_DELAY_MS);

    return () => {
      clearInterval(countdownInterval);
      clearTimeout(redirectTimer);
    };
  }, [deposit, router]);

  const handleDeriveAddress = async () => {
    if (!wallet) return;
    setIsDeriving(true);
    setError('');
    try {
      await wallet.deriveAddress(chain);
      await fetchAddresses();
    } catch (err: unknown) {
      console.error('Failed to derive address:', err);
      setError(err instanceof Error ? err.message : 'Failed to derive address');
    } finally {
      setIsDeriving(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Deposit detected banner */}
      {deposit && (
        <div className="rounded-xl border border-green-500/30 bg-green-500/10 p-4 animate-pulse" role="alert">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-green-500/20">
              <svg className="h-5 w-5 text-green-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            </div>
            <div>
              <p className="text-sm font-semibold text-green-400">Deposit Received!</p>
              <p className="text-xs text-green-300/80">+{deposit.amount} {chainSymbol}</p>
            </div>
          </div>
          <p className="mt-2 text-xs text-gray-400">
            Redirecting to dashboard in {redirectCountdown}s...
          </p>
        </div>
      )}

      {/* Polling indicator */}
      {!deposit && addresses.length > 0 && (
        <div className="flex items-center gap-2 text-xs text-gray-500">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-green-500" />
          </span>
          Watching for incoming deposits...
        </div>
      )}

      {/* Chain warning */}
      {CHAIN_WARNINGS[chain] && !deposit && (
        <div className="rounded-lg border border-yellow-500/30 bg-yellow-500/5 p-3" role="alert">
          <p className="text-xs text-yellow-400">{CHAIN_WARNINGS[chain]}</p>
        </div>
      )}

      {market && !deposit && !error && !lookupFailed && !isLoading && !isDeriving && addresses.length > 0 && (
          <ReceiveOptions market={market} />
        )}

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3" role="alert">
          <p className="text-sm text-red-400">{error}</p>
        </div>
      )}

      {/* Address list */}
      {isLoading ? (
        <div className="space-y-3" aria-busy="true" aria-label="Loading addresses">
          {Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="rounded-xl border border-white/5 bg-white/5 p-4 animate-pulse">
              <div className="h-4 w-24 rounded bg-white/10 mb-2" />
              <div className="h-5 w-full rounded bg-white/10" />
            </div>
          ))}
        </div>
      ) : lookupFailed ? (
        <div className="space-y-2 rounded-xl border border-red-500/30 p-4" role="alert">
          <p>Could not verify receive addresses for {CHAIN_NAMES[chain] || chain}.</p>
          <button type="button" className="text-sm text-purple-300 underline" onClick={fetchAddresses}>
            Retry address lookup
          </button>
        </div>
      ) : addresses.length > 0 ? (
        <div className="space-y-3">
          {addresses.map((addr) => (
            <div
              key={addr.id}
              className={`rounded-xl border p-4 transition-colors ${
                deposit?.address === addr.address
                  ? 'border-green-500/30 bg-green-500/5'
                  : 'border-white/5 bg-white/5'
              }`}
            >
              <AddressDisplay
                address={addr.address}
                chain={addr.chain}
                label={`Index ${addr.index}`}
                truncate={false}
              />
              <div className="mt-3 flex items-center justify-center">
                <QRCode value={addr.address} size={180} label={`${chain} address`} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-white/5 bg-white/5 p-8 text-center">
          <p className="text-sm text-gray-400">No {chain} addresses yet</p>
          <p className="mt-1 text-xs text-gray-400">Derive an address to get started</p>
        </div>
      )}

      {/* Derive button */}
      {!deposit && !lookupFailed && (
        <button
          onClick={handleDeriveAddress}
          disabled={isDeriving}
          aria-busy={isDeriving}
          className="w-full rounded-xl border border-purple-500/30 bg-purple-500/10 px-6 py-3 text-sm font-medium text-purple-400 hover:bg-purple-500/20 transition-colors disabled:opacity-50"
        >
          {isDeriving
            ? 'Deriving...'
            : addresses.length > 0
              ? `Generate Additional ${chain} Address`
              : `Generate ${chain} Address`}
        </button>
      )}
    </div>
  );
}

// ── History Tab ──

function HistoryTab({ chain }: { chain: WalletChain }) {
  const { wallet } = useWebWallet();

  const [transactions, setTransactions] = useState<TransactionItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<{ newTxs: number; error?: string } | null>(null);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const hasSyncedRef = useRef(false);
  const syncResultTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchTransactions = useCallback(async () => {
    if (!wallet) return;
    setIsLoading(true);
    try {
      const opts: TransactionListOptions = {
        chain,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      };
      const data = await wallet.getTransactions(opts);
      const mapped = data.transactions.map((tx): TransactionItem => ({
        id: tx.id,
        txHash: tx.txHash || tx.id,
        chain: tx.chain,
        type: tx.direction === 'outgoing' ? 'send' : 'receive',
        amount: tx.amount,
        status: (tx.status === 'confirming' ? 'pending' : tx.status) as 'pending' | 'confirmed' | 'failed',
        fromAddress: tx.fromAddress,
        toAddress: tx.toAddress,
        createdAt: tx.createdAt,
      }));

      if (page === 0) {
        setTransactions(mapped);
      } else {
        setTransactions((prev) => [...prev, ...mapped]);
      }
      setHasMore(mapped.length === PAGE_SIZE);
    } catch (err: unknown) {
      console.error('Failed to fetch transactions:', err);
      if (page === 0) setTransactions([]);
    } finally {
      setIsLoading(false);
    }
  }, [wallet, chain, page]);

  const doSync = useCallback(async () => {
    if (!wallet || isSyncing) return;
    if (typeof wallet.syncHistory !== 'function') {
      fetchTransactions();
      return;
    }
    setIsSyncing(true);
    setSyncResult(null);
    try {
      const result = await wallet.syncHistory(chain);
      setSyncResult({ newTxs: result.newTransactions });
      // Clear sync result after 5 seconds
      if (syncResultTimeoutRef.current) {
        clearTimeout(syncResultTimeoutRef.current);
      }
      syncResultTimeoutRef.current = setTimeout(() => setSyncResult(null), 5000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Sync failed';
      console.error('History sync failed:', err);
      setSyncResult({ newTxs: 0, error: msg });
    } finally {
      setIsSyncing(false);
      fetchTransactions();
    }
  }, [wallet, chain, isSyncing, fetchTransactions]);

  // Sync on-chain history once when the tab first renders, then fetch transactions
  useEffect(() => {
    if (!wallet || hasSyncedRef.current) {
      fetchTransactions();
      return;
    }

    hasSyncedRef.current = true;
    doSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, chain]);

  // Fetch transactions when page changes (after initial sync)
  useEffect(() => {
    if (page > 0) {
      fetchTransactions();
    }
  }, [page, fetchTransactions]);

  useEffect(() => {
    return () => {
      if (syncResultTimeoutRef.current) {
        clearTimeout(syncResultTimeoutRef.current);
        syncResultTimeoutRef.current = null;
      }
    };
  }, []);

  return (
    <div className="space-y-4">
      {/* Sync Status Bar */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {isSyncing ? (
            <>
              <div className="h-4 w-4 animate-spin rounded-full border-2 border-blue-400 border-t-transparent" />
              <span className="text-xs text-blue-400">Syncing blockchain...</span>
            </>
          ) : syncResult ? (
            syncResult.error ? (
              <span className="text-xs text-red-400">⚠ {syncResult.error}</span>
            ) : (
              <span className="text-xs text-green-400">
                ✓ Synced {syncResult.newTxs} new transaction{syncResult.newTxs !== 1 ? 's' : ''}
              </span>
            )
          ) : null}
        </div>
        <button
          onClick={doSync}
          disabled={isSyncing}
          className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-gray-400 hover:bg-white/10 hover:text-white transition-colors disabled:opacity-50"
        >
          <svg
            className={`h-3 w-3 ${isSyncing ? 'animate-spin' : ''}`}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
            />
          </svg>
          Sync
        </button>
      </div>

      <TransactionList
        transactions={transactions}
        isLoading={isLoading && page === 0 && !isSyncing}
        emptyMessage={`No ${chain} transactions yet. Tap Sync to check the blockchain.`}
      />

      {hasMore && !isLoading && (
        <div className="text-center">
          <button
            onClick={() => setPage((p) => p + 1)}
            className="rounded-lg bg-white/5 px-6 py-2 text-sm text-gray-400 hover:bg-white/10 hover:text-white transition-colors"
          >
            Load more
          </button>
        </div>
      )}

      {isLoading && page > 0 && (
        <div className="flex justify-center" aria-busy="true">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-purple-500 border-t-transparent" />
        </div>
      )}
    </div>
  );
}

// ── Shared Sub-components ──

function ConfirmRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-sm text-gray-400">{label}</span>
      <span className={`text-sm text-white ${mono ? 'font-mono' : ''}`}>{value}</span>
    </div>
  );
}

function TxStatusBadge({ status, confirmations }: { status: string; confirmations: number }) {
  const confirmText = `${confirmations} ${confirmations === 1 ? 'confirmation' : 'confirmations'}`;

  if (status === 'confirmed') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-green-500/10 border border-green-500/30 px-3 py-1 text-xs font-medium text-green-400">
        <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
        Confirmed ({confirmText})
      </span>
    );
  }
  if (status === 'confirming') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-yellow-500/10 border border-yellow-500/30 px-3 py-1 text-xs font-medium text-yellow-400">
        <span className="relative flex h-1.5 w-1.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-yellow-400 opacity-75" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-yellow-400" />
        </span>
        Confirming... ({confirmText})
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-red-500/10 border border-red-500/30 px-3 py-1 text-xs font-medium text-red-400">
        <span className="h-1.5 w-1.5 rounded-full bg-red-400" />
        Failed
      </span>
    );
  }
  // pending
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-purple-500/10 border border-purple-500/30 px-3 py-1 text-xs font-medium text-purple-400">
      <span className="relative flex h-1.5 w-1.5">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-purple-400 opacity-75" />
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-purple-400" />
      </span>
      Pending...
    </span>
  );
}
