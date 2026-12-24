'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { authFetch } from '@/lib/auth/client';
import { formatWalletAddressCopyText } from '@/lib/wallets/copy';
import { parseWalletPasteText } from '@/lib/wallets/paste';
import ConnectedWebWallets from './ConnectedWebWallets';

interface MerchantWallet {
  id: string;
  cryptocurrency: string;
  wallet_address: string;
  label: string | null;
  is_active: boolean;
  created_at: string;
}

const SUPPORTED_CRYPTOS = [
  { value: 'BTC', label: 'Bitcoin (BTC)' },
  { value: 'BCH', label: 'Bitcoin Cash (BCH)' },
  { value: 'ETH', label: 'Ethereum (ETH)' },
  { value: 'POL', label: 'Polygon (POL)' },
  { value: 'SOL', label: 'Solana (SOL)' },
  { value: 'DOGE', label: 'Dogecoin (DOGE)' },
  { value: 'XRP', label: 'Ripple (XRP)' },
  { value: 'ADA', label: 'Cardano (ADA)' },
  { value: 'BNB', label: 'BNB Chain (BNB)' },
  { value: 'NANO', label: 'Nano (XNO) — Feeless' },
  { value: 'USDT', label: 'Tether (USDT)' },
  { value: 'USDT_ETH', label: 'USDT (Ethereum)' },
  { value: 'USDT_POL', label: 'USDT (Polygon) — Low Fees' },
  { value: 'USDT_SOL', label: 'USDT (Solana) — Low Fees' },
  { value: 'USDC', label: 'USD Coin (USDC)' },
  { value: 'USDC_ETH', label: 'USDC (Ethereum)' },
  { value: 'USDC_POL', label: 'USDC (Polygon) — Low Fees' },
  { value: 'USDC_SOL', label: 'USDC (Solana) — Low Fees' },
];

export default function GlobalWalletsPage() {
  const router = useRouter();
  const [wallets, setWallets] = useState<MerchantWallet[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [includeAllFields, setIncludeAllFields] = useState(true);

  const [showAddWallet, setShowAddWallet] = useState(false);
  const [formData, setFormData] = useState({
    cryptocurrency: '',
    wallet_address: '',
    label: '',
  });
  const [saving, setSaving] = useState(false);
  const [pastedWalletText, setPastedWalletText] = useState('');
  const [bulkImporting, setBulkImporting] = useState(false);

  // Why the user is here, when they were sent by the post-login check.
  const [landingReason, setLandingReason] = useState<string | null>(null);

  useEffect(() => {
    fetchWallets();
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('from') !== 'login') return;

    setLandingReason(params.get('reason'));

    // Stamp the review so a lapsed login does not keep redirecting here on every
    // sign-in. Best-effort: failing to record it just means one extra prompt.
    void authFetch('/api/auth/landing', { method: 'POST' }, router).catch(() => {});
  }, [router]);

  const fetchWallets = async () => {
    try {
      // This page manages account-level ("global") wallets only; /api/wallets
      // otherwise also returns wallets belonging to the user's businesses.
      const result = await authFetch('/api/wallets?source=account', {}, router);
      if (!result) return;

      const { response, data } = result;

      if (!response.ok || !data.success) {
        setError(data.error || 'Failed to load wallets');
        setLoading(false);
        return;
      }

      setWallets(data.wallets);
      setLoading(false);
    } catch (err) {
      setError('Failed to load wallets');
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setSaving(true);

    try {
      const result = await authFetch('/api/wallets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData),
      }, router);
      if (!result) return;

      const { response, data } = result;

      if (!response.ok || !data.success) {
        setError(data.error || 'Failed to add wallet');
        setSaving(false);
        return;
      }

      setShowAddWallet(false);
      setFormData({ cryptocurrency: '', wallet_address: '', label: '' });
      setSaving(false);
      setSuccess('Wallet added successfully!');
      setTimeout(() => setSuccess(''), 3000);
      fetchWallets();
    } catch (err) {
      setError('Failed to add wallet');
      setSaving(false);
    }
  };

  const handleDelete = async (cryptocurrency: string) => {
    if (!confirm(`Are you sure you want to remove the ${cryptocurrency} wallet?`)) {
      return;
    }

    setError('');
    setSuccess('');

    try {
      const result = await authFetch(`/api/wallets/${cryptocurrency}`, {
        method: 'DELETE',
      }, router);
      if (!result) return;

      const { response, data } = result;

      if (!response.ok || !data.success) {
        setError(data.error || 'Failed to delete wallet');
        return;
      }

      setSuccess('Wallet removed successfully!');
      setTimeout(() => setSuccess(''), 3000);
      fetchWallets();
    } catch (err) {
      setError('Failed to delete wallet');
    }
  };

  const handlePasteImport = async () => {
    setError('');
    setSuccess('');

    const parsed = parseWalletPasteText(pastedWalletText);
    if (parsed.wallets.length === 0) {
      const reason = parsed.invalidLines.length > 0
        ? `Invalid lines: ${parsed.invalidLines.join(', ')}`
        : parsed.unsupportedCryptocurrencies.length > 0
        ? `Unsupported symbols: ${parsed.unsupportedCryptocurrencies.join(', ')}`
        : 'Paste at least one wallet line in the format BTC: address';
      setError(reason);
      return;
    }

    setBulkImporting(true);

    try {
      const currentCryptos = new Set(wallets.map((w) => w.cryptocurrency));
      let added = 0;
      let updated = 0;
      const failed: string[] = [];

      for (const wallet of parsed.wallets) {
        const isExisting = currentCryptos.has(wallet.cryptocurrency);
        const endpoint = isExisting
          ? `/api/wallets/${encodeURIComponent(wallet.cryptocurrency)}`
          : '/api/wallets';
        const result = await authFetch(endpoint, {
          method: isExisting ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(wallet),
        }, router);
        if (!result) return;

        const { response, data } = result;
        if (!response.ok || !data.success) {
          failed.push(wallet.cryptocurrency);
          continue;
        }

        if (isExisting) {
          updated += 1;
        } else {
          added += 1;
          currentCryptos.add(wallet.cryptocurrency);
        }
      }

      const notices: string[] = [];
      if (parsed.unsupportedCryptocurrencies.length > 0) {
        notices.push(`ignored unsupported symbols: ${parsed.unsupportedCryptocurrencies.join(', ')}`);
      }
      if (parsed.invalidLines.length > 0) {
        notices.push(`ignored invalid lines: ${parsed.invalidLines.join(', ')}`);
      }
      if (failed.length > 0) {
        notices.push(`failed to save: ${failed.join(', ')}`);
      }

      if (added > 0 || updated > 0) {
        const summary = [
          added > 0 ? `added ${added}` : null,
          updated > 0 ? `updated ${updated}` : null,
        ].filter(Boolean).join(', ');
        // A coin pasted twice is not a failure: say which address won, in the success line.
        const dupes = parsed.duplicateCryptocurrencies.length > 0
          ? ` Listed twice, kept the last address: ${parsed.duplicateCryptocurrencies.join(', ')}.`
          : '';
        setSuccess(`Wallet import complete: ${summary}.${dupes}`);
        fetchWallets();
      }

      if (notices.length > 0) {
        setError(notices.join(' | '));
      } else if (added > 0 || updated > 0) {
        setPastedWalletText('');
      }

      if (added === 0 && updated === 0 && failed.length === 0) {
        setError('Nothing changed from the pasted wallet list.');
      }
    } catch (err) {
      setError('Failed to import pasted wallets');
    } finally {
      setBulkImporting(false);
    }
  };

  const copyToClipboard = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setSuccess(`${label} copied to clipboard!`);
      setTimeout(() => setSuccess(''), 2000);
    } catch (err) {
      setError('Failed to copy to clipboard');
    }
  };

  // Get available cryptocurrencies (not already added)
  const availableCryptos = SUPPORTED_CRYPTOS.filter(
    (crypto) => !wallets.some((w) => w.cryptocurrency === crypto.value)
  );

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-purple-600 mx-auto"></div>
          <p className="mt-4 text-gray-600 dark:text-gray-300">Loading wallets...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-4xl mx-auto">
        {/* Header */}
        <div className="mb-8">
          <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400 mb-2">
            <Link href="/settings" className="hover:text-purple-600 dark:hover:text-purple-400">
              Settings
            </Link>
            <span>/</span>
            <span className="text-gray-900 dark:text-white">Global Wallets</span>
          </div>
          <h1 className="text-3xl font-bold text-gray-900 dark:text-white">Wallets</h1>
          <p className="mt-2 text-gray-600 dark:text-gray-300">
            Connect a web wallet or define addresses once, and CoinPay will use them as the payee on
            your invoices and proposals.
          </p>
        </div>

        {landingReason && (
          <div className="mb-6 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200 px-4 py-3 rounded-lg">
            {landingReason === 'no_wallets' ? (
              <>
                <p className="font-medium">Set up a payee wallet to start invoicing</p>
                <p className="mt-1 text-sm">
                  Your account has no wallet on file yet, so every invoice would need an address
                  typed in by hand. Connect a web wallet or add an address below.
                </p>
              </>
            ) : (
              <>
                <p className="font-medium">Welcome back — worth a quick check</p>
                <p className="mt-1 text-sm">
                  It has been a while. Confirm these are still the addresses you want to be paid at
                  before sending new invoices.
                </p>
              </>
            )}
          </div>
        )}

        {/* Connecting a web wallet is the fastest way to get a payee on file, so
            it leads. Manually-entered global wallets follow below. */}
        <ConnectedWebWallets onImported={fetchWallets} />

        {/* Error Message */}
        {error && (
          <div className="mb-6 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 px-4 py-3 rounded-lg">
            {error}
          </div>
        )}

        {/* Success Message */}
        {success && (
          <div className="mb-6 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 text-green-700 dark:text-green-300 px-4 py-3 rounded-lg">
            {success}
          </div>
        )}

        {/* Main Card */}
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md overflow-hidden">
          {/* Card Header */}
          <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
            <h2 className="text-xl font-semibold text-gray-900 dark:text-white">Your Wallets</h2>
            <div className="flex items-center space-x-3">
            {wallets.length > 0 && (
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300 whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={includeAllFields}
                    onChange={(e) => setIncludeAllFields(e.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                  />
                  Include all fields
                </label>
                <button
                  onClick={() => {
                    const text = formatWalletAddressCopyText(wallets, includeAllFields);
                    copyToClipboard(text, 'All wallet addresses');
                  }}
                  className="inline-flex items-center px-4 py-2 border border-gray-300 dark:border-gray-600 shadow-sm text-sm font-medium rounded-md text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700"
                >
                  <svg
                    className="h-5 w-5 mr-2 text-gray-500 dark:text-gray-400"
                    fill="none"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path>
                  </svg>
                  Copy All Addresses
                </button>
              </div>
            )}
            {availableCryptos.length > 0 && (
              <button
                onClick={() => setShowAddWallet(true)}
                className="inline-flex items-center px-4 py-2 border border-transparent shadow-sm text-sm font-medium rounded-md text-white bg-purple-600 hover:bg-purple-500"
              >
                <svg
                  className="h-5 w-5 mr-2"
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path d="M12 4v16m8-8H4"></path>
                </svg>
                Add Wallet
              </button>
            )}
            </div>
          </div>

          {/* Paste / Mass Import */}
          <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900">
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Paste Wallet Addresses</h3>
              <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">
                Paste lines like <span className="font-mono">BTC: bc1...</span>. Existing wallet symbols will be updated, and new ones will be added.
              </p>
            </div>
            <label htmlFor="global-wallet-paste-input" className="sr-only">
              Paste wallet addresses
            </label>
            <textarea
              id="global-wallet-paste-input"
              value={pastedWalletText}
              onChange={(e) => setPastedWalletText(e.target.value)}
              rows={8}
              className="mt-4 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 py-3 font-mono text-sm text-gray-900 dark:text-white focus:border-transparent focus:ring-2 focus:ring-purple-500"
              placeholder={'BTC: bc1...\nETH: 0x...\nSOL: ...'}
            />
            <div className="mt-3 flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  void handlePasteImport();
                }}
                disabled={bulkImporting || !pastedWalletText.trim()}
                className="inline-flex items-center rounded-lg bg-purple-600 px-4 py-2 text-sm font-medium text-white hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {bulkImporting ? 'Importing...' : 'Import Pasted Wallets'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPastedWalletText('');
                  setError('');
                }}
                disabled={bulkImporting || !pastedWalletText}
                className="text-sm font-medium text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                Clear
              </button>
            </div>
          </div>

          {/* Add Wallet Form */}
          {showAddWallet && (
            <form onSubmit={handleSubmit} className="p-6 bg-gray-50 dark:bg-gray-900 border-b border-gray-200 dark:border-gray-700 space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                    Cryptocurrency *
                  </label>
                  <select
                    required
                    value={formData.cryptocurrency}
                    onChange={(e) => setFormData({ ...formData, cryptocurrency: e.target.value })}
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                  >
                    <option value="">Select cryptocurrency</option>
                    {availableCryptos.map((crypto) => (
                      <option key={crypto.value} value={crypto.value}>
                        {crypto.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                    Label (optional)
                  </label>
                  <input
                    type="text"
                    value={formData.label}
                    onChange={(e) => setFormData({ ...formData, label: e.target.value })}
                    className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                    placeholder="e.g., Main ETH Wallet"
                    maxLength={100}
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Wallet Address *
                </label>
                <input
                  type="text"
                  required
                  value={formData.wallet_address}
                  onChange={(e) => setFormData({ ...formData, wallet_address: e.target.value })}
                  className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-transparent font-mono text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                  placeholder="Enter wallet address"
                />
              </div>

              <div className="flex items-center space-x-3">
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-purple-600 text-white text-sm font-medium rounded-lg hover:bg-purple-500 disabled:opacity-50"
                >
                  {saving ? 'Adding...' : 'Add Wallet'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowAddWallet(false);
                    setFormData({ cryptocurrency: '', wallet_address: '', label: '' });
                    setError('');
                  }}
                  className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {/* Wallets List */}
          <div className="p-6">
            {wallets.length === 0 ? (
              <div className="text-center py-12">
                <svg
                  className="mx-auto h-12 w-12 text-gray-400 dark:text-gray-500"
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"></path>
                </svg>
                <h3 className="mt-2 text-sm font-medium text-gray-900 dark:text-white">No global wallets</h3>
                <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                  Add wallet addresses here and import them into your businesses.
                </p>
                {!showAddWallet && (
                  <button
                    onClick={() => setShowAddWallet(true)}
                    className="mt-4 inline-flex items-center px-4 py-2 border border-transparent shadow-sm text-sm font-medium rounded-md text-white bg-purple-600 hover:bg-purple-500"
                  >
                    <svg
                      className="h-5 w-5 mr-2"
                      fill="none"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="2"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path d="M12 4v16m8-8H4"></path>
                    </svg>
                    Add Your First Wallet
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                {wallets.map((wallet) => (
                  <div
                    key={wallet.id}
                    className="flex items-center justify-between p-4 bg-gray-50 dark:bg-gray-900 rounded-lg"
                  >
                    <div className="flex-1">
                      <div className="flex items-center space-x-2 mb-1">
                        <span className="font-semibold text-gray-900 dark:text-white">{wallet.cryptocurrency}</span>
                        {wallet.label && (
                          <span className="px-2 py-1 text-xs font-medium text-purple-700 dark:text-purple-300 bg-purple-100 dark:bg-purple-900/30 rounded">
                            {wallet.label}
                          </span>
                        )}
                        {wallet.is_active && (
                          <span className="px-2 py-1 text-xs font-medium text-green-700 dark:text-green-300 bg-green-100 dark:bg-green-900/30 rounded">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="flex items-center space-x-2">
                        <p className="text-sm text-gray-600 dark:text-gray-300 font-mono break-all">
                          {wallet.wallet_address}
                        </p>
                        <button
                          onClick={() =>
                            copyToClipboard(wallet.wallet_address, `${wallet.cryptocurrency} wallet address`)
                          }
                          className="text-purple-600 dark:text-purple-400 hover:text-purple-500 dark:hover:text-purple-300 flex-shrink-0"
                          title="Copy to clipboard"
                        >
                          <svg
                            className="h-4 w-4"
                            fill="none"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth="2"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                          >
                            <path d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path>
                          </svg>
                        </button>
                      </div>
                    </div>
                    <button
                      onClick={() => handleDelete(wallet.cryptocurrency)}
                      className="ml-4 text-sm font-medium text-red-600 dark:text-red-400 hover:text-red-500 dark:hover:text-red-300"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Info Section */}
          <div className="px-6 py-4 bg-gray-50 dark:bg-gray-900 border-t border-gray-200 dark:border-gray-700">
            <div className="flex items-start space-x-3">
              <svg
                className="h-5 w-5 text-blue-500 dark:text-blue-400 mt-0.5 flex-shrink-0"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
              </svg>
              <div className="text-sm text-gray-600 dark:text-gray-300">
                <p className="font-medium text-gray-900 dark:text-white mb-1">How to use global wallets</p>
                <p>
                  Once you add wallet addresses here, go to any of your businesses and click
                  "Import Global Wallets" to quickly add them without re-entering the addresses.
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Back Link */}
        <div className="mt-6">
          <Link
            href="/settings"
            className="text-purple-600 dark:text-purple-400 hover:text-purple-500 dark:hover:text-purple-300 text-sm font-medium"
          >
            &larr; Back to Settings
          </Link>
        </div>
      </div>
    </div>
  );
}
