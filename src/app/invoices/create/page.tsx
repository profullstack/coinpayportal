'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { authFetch } from '@/lib/auth/client';
import LineItemsEditor, {
  emptyLine, previewTotals, toApiLines,
  type CatalogItem, type DraftDiscount, type DraftLine, type TaxRate,
} from '@/components/invoices/LineItemsEditor';

interface Business {
  id: string;
  name: string;
}

interface Client {
  id: string;
  name: string;
  email: string;
  company_name: string;
}

interface Wallet {
  id: string;
  cryptocurrency: string;
  wallet_address: string;
}

/**
 * Every coin an invoice can be denominated in. The picker always offers the full
 * list — a business is allowed to invoice in a coin it has no stored wallet for,
 * as long as the payee address is typed in by hand.
 */
const ALL_CRYPTOS = [
  'BTC', 'BCH', 'ETH', 'POL', 'SOL', 'DOGE', 'XRP', 'ADA', 'BNB', 'NANO',
  'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL',
  'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL',
];

export default function CreateInvoicePage() {
  const router = useRouter();
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // null = unknown/loading; true/false = whether the business can accept cards
  // via Stripe Connect. Card payments are attached automatically on send.
  const [cardsEnabled, setCardsEnabled] = useState<boolean | null>(null);

  const [form, setForm] = useState({
    business_id: '',
    client_id: '',
    amount: '',
    currency: 'USD',
    crypto_currency: '',
    due_date: '',
    notes: '',
    merchant_wallet_address: '',
    // New client fields
    new_client_email: '',
    new_client_name: '',
    new_client_company: '',
    // Recurring schedule
    recurring: false,
    recurrence: 'monthly',
    custom_interval_days: '',
    max_occurrences: '',
    schedule_end_date: '',
  });

  const [showNewClient, setShowNewClient] = useState(false);

  // Itemised by default; "single amount" keeps the old one-number invoice.
  const [itemised, setItemised] = useState(true);
  const [lines, setLines] = useState<DraftLine[]>([emptyLine()]);
  const [discount, setDiscount] = useState<DraftDiscount>({ type: 'percent', value: '' });
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);

  useEffect(() => {
    fetchData();
  }, []);

  useEffect(() => {
    if (form.business_id) {
      fetchClients(form.business_id);
      fetchPaymentMethods(form.business_id);
      fetchCatalog(form.business_id);
    } else {
      setWallets([]);
      setCardsEnabled(null);
    }
  }, [form.business_id]);

  const fetchData = async () => {
    const result = await authFetch('/api/businesses', {}, router);
    if (!result) return;
    if (result.data.success) {
      setBusinesses(result.data.businesses);
      if (result.data.businesses.length === 1) {
        setForm(f => ({ ...f, business_id: result.data.businesses[0].id }));
      }
    }
    setLoading(false);
  };

  const fetchClients = async (businessId: string) => {
    const result = await authFetch(`/api/clients?business_id=${businessId}`, {}, router);
    if (result?.data.success) setClients(result.data.clients);
  };

  const fetchCatalog = async (businessId: string) => {
    const [rates, items] = await Promise.all([
      authFetch(`/api/tax-rates?business_id=${businessId}`, {}, router),
      authFetch(`/api/invoice-items?business_id=${businessId}`, {}, router),
    ]);
    const loadedRates: TaxRate[] = rates?.data.success ? rates.data.tax_rates ?? [] : [];
    setTaxRates(loadedRates);
    setCatalog(items?.data.success ? items.data.invoice_items ?? [] : []);
    // Pre-select the default tax on rows nobody has touched yet.
    const fallback = loadedRates.find(t => t.is_default)?.id ?? '';
    setLines(ls => ls.map(l => (!l.description && !l.unit_price ? { ...l, tax_rate_id: fallback } : l)));
  };

  // Load every accepted payment method for the business (crypto wallets + card
  // availability) from one endpoint, so the invoice reflects exactly what the
  // payer will be able to use.
  const fetchPaymentMethods = async (businessId: string) => {
    const result = await authFetch(`/api/businesses/${businessId}/payment-methods`, {}, router);
    if (result?.data.success) {
      const crypto = Array.isArray(result.data.crypto) ? result.data.crypto : [];
      // Map to the Wallet shape the crypto dropdown expects.
      setWallets(crypto.map((c: { cryptocurrency: string; wallet_address: string }, i: number) => ({
        id: `${c.cryptocurrency}-${i}`,
        cryptocurrency: c.cryptocurrency,
        wallet_address: c.wallet_address,
      })));
      setCardsEnabled(!!result.data.card?.enabled);
    } else {
      setWallets([]);
      setCardsEnabled(false);
    }
  };

  const walletFor = (crypto: string) => wallets.find(w => w.cryptocurrency === crypto);
  // The wallet the account can supply for the chosen coin, if any. Drives whether
  // the payee field reads as "your saved wallet" or "type one in".
  const resolvedWallet = form.crypto_currency ? walletFor(form.crypto_currency) : undefined;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    // Mirror the server rule client-side so the failure is inline rather than a
    // round-trip: a coin without a payee is never a valid invoice.
    if (form.crypto_currency && !form.merchant_wallet_address.trim()) {
      setError(`Enter the ${form.crypto_currency} payee address this invoice should be paid to.`);
      return;
    }

    if (itemised) {
      const { error: lineError } = previewTotals(lines, taxRates, discount);
      if (lineError) {
        setError(lineError);
        return;
      }
    }

    setSaving(true);

    try {
      let clientId = form.client_id;

      // Create new client if needed
      if (showNewClient && form.new_client_email) {
        const clientResult = await authFetch('/api/clients', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            business_id: form.business_id,
            email: form.new_client_email,
            name: form.new_client_name,
            company_name: form.new_client_company,
          }),
        }, router);

        if (!clientResult?.data.success) {
          setError(clientResult?.data.error || 'Failed to create client');
          setSaving(false);
          return;
        }
        clientId = clientResult.data.client.id;
      }

      const invoiceData: Record<string, unknown> = {
        business_id: form.business_id,
        client_id: clientId || undefined,
        ...(itemised
          ? toApiLines(lines, taxRates, discount)
          : { amount: parseFloat(form.amount) }),
        currency: form.currency,
        crypto_currency: form.crypto_currency || undefined,
        due_date: form.due_date || undefined,
        notes: form.notes || undefined,
        // Whatever is in the field wins — it is prefilled from the saved wallet
        // but the user may have replaced it to pay a third party.
        merchant_wallet_address: form.merchant_wallet_address.trim() || undefined,
      };

      if (form.recurring) {
        invoiceData.schedule = {
          recurrence: form.recurrence,
          custom_interval_days: form.recurrence === 'custom' ? parseInt(form.custom_interval_days) : undefined,
          max_occurrences: form.max_occurrences ? parseInt(form.max_occurrences) : undefined,
          end_date: form.schedule_end_date || undefined,
        };
      }

      const result = await authFetch('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(invoiceData),
      }, router);

      if (!result?.data.success) {
        setError(result?.data.error || 'Failed to create invoice');
        setSaving(false);
        return;
      }

      router.push(`/invoices/${result.data.invoice.id}`);
    } catch {
      setError('Failed to create invoice');
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-purple-400"></div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-900 py-8 px-4 sm:px-6 lg:px-8">
      <div className="max-w-2xl mx-auto">
        <div className="mb-8">
          <Link href="/invoices" className="text-purple-400 hover:text-purple-300 text-sm mb-4 inline-block">
            ← Back to Invoices
          </Link>
          <h1 className="text-3xl font-bold text-white">Create Invoice</h1>
        </div>

        {error && (
          <div className="mb-6 bg-red-500/10 border border-red-500/30 text-red-400 px-4 py-3 rounded-lg">{error}</div>
        )}

        <form onSubmit={handleSubmit} className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6 space-y-6">
          {/* Business */}
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-2">Business *</label>
            <select
              required
              value={form.business_id}
              onChange={e => setForm({ ...form, business_id: e.target.value })}
              className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white focus:ring-2 focus:ring-purple-500"
            >
              <option value="">Select business</option>
              {businesses.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>

          {/* Client */}
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-2">Client</label>
            {!showNewClient ? (
              <div className="space-y-2">
                <select
                  value={form.client_id}
                  onChange={e => setForm({ ...form, client_id: e.target.value })}
                  className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white focus:ring-2 focus:ring-purple-500"
                >
                  <option value="">Select client (optional)</option>
                  {clients.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.company_name || c.name || c.email}
                    </option>
                  ))}
                </select>
                <button type="button" onClick={() => setShowNewClient(true)} className="text-sm text-purple-400 hover:text-purple-300">
                  + Create new client
                </button>
              </div>
            ) : (
              <div className="space-y-3 bg-gray-700/50 p-4 rounded-lg">
                <input
                  type="email"
                  placeholder="Client email *"
                  value={form.new_client_email}
                  onChange={e => setForm({ ...form, new_client_email: e.target.value })}
                  className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
                  required={showNewClient}
                />
                <input
                  type="text"
                  placeholder="Client name"
                  value={form.new_client_name}
                  onChange={e => setForm({ ...form, new_client_name: e.target.value })}
                  className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
                />
                <input
                  type="text"
                  placeholder="Company name"
                  value={form.new_client_company}
                  onChange={e => setForm({ ...form, new_client_company: e.target.value })}
                  className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
                />
                <button type="button" onClick={() => setShowNewClient(false)} className="text-sm text-gray-400 hover:text-gray-300">
                  ← Select existing client
                </button>
              </div>
            )}
          </div>

          {/* Line items or a single amount, then currency */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="block text-sm font-medium text-gray-300">
                {itemised ? 'Line Items *' : 'Amount *'}
              </label>
              <button
                type="button"
                onClick={() => setItemised(!itemised)}
                className="text-xs text-purple-400 hover:text-purple-300"
              >
                {itemised ? 'Use a single amount instead' : 'Itemise this invoice'}
              </button>
            </div>
            {itemised && (
              <LineItemsEditor
                lines={lines}
                onLinesChange={setLines}
                discount={discount}
                onDiscountChange={setDiscount}
                taxRates={taxRates}
                catalog={catalog}
                currency={form.currency}
              />
            )}
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className={itemised ? 'hidden' : ''}>
              <label className="block text-sm font-medium text-gray-300 mb-2">Amount *</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required={!itemised}
                value={form.amount}
                onChange={e => setForm({ ...form, amount: e.target.value })}
                className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
                placeholder="0.00"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-300 mb-2">Currency</label>
              <select
                value={form.currency}
                onChange={e => setForm({ ...form, currency: e.target.value })}
                className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
              >
                <option value="USD">USD</option>
                <option value="EUR">EUR</option>
                <option value="GBP">GBP</option>
              </select>
            </div>
          </div>

          {/* Payment Methods — every method the payer will be offered */}
          <div className="border border-gray-700 rounded-xl p-4 space-y-4">
            <label className="block text-sm font-semibold text-gray-200">Payment Methods</label>
            <p className="text-xs text-gray-500">These are the methods your client will be able to pay with for this business.</p>

            {/* Crypto */}
            <div>
              <label className="block text-xs font-medium text-gray-400 mb-1">Crypto</label>
              <select
                aria-label="Invoice crypto"
                value={form.crypto_currency}
                onChange={e => {
                  const wallet = wallets.find(w => w.cryptocurrency === e.target.value);
                  setForm({ ...form, crypto_currency: e.target.value, merchant_wallet_address: wallet?.wallet_address || '' });
                }}
                className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
              >
                <option value="">Select crypto (set before sending)</option>
                {ALL_CRYPTOS.map(c => (
                  <option key={c} value={c}>
                    {c}
                    {walletFor(c) ? '' : ' — no wallet on file'}
                  </option>
                ))}
              </select>
              {wallets.length === 0 && form.business_id && (
                <p className="text-xs text-yellow-400 mt-1">No wallets configured for this business. Add wallets in business settings.</p>
              )}
            </div>

            {/* Payee — where the money actually lands. Always shown once a coin
                is picked: prefilled and read-only when the account already knows
                a wallet, required manual entry when it does not. */}
            {form.crypto_currency && (
              <div>
                <label className="block text-xs font-medium text-gray-400 mb-1">
                  Payee wallet address * <span className="text-gray-500">({form.crypto_currency})</span>
                </label>
                <input
                  type="text"
                  required
                  value={form.merchant_wallet_address}
                  onChange={e => setForm({ ...form, merchant_wallet_address: e.target.value })}
                  className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white font-mono text-sm"
                  placeholder={`Enter the ${form.crypto_currency} address to be paid`}
                />
                {resolvedWallet ? (
                  <p className="text-xs text-green-400 mt-1">
                    Using your saved {form.crypto_currency} wallet. Edit it to pay someone else on this invoice.
                  </p>
                ) : (
                  <p className="text-xs text-yellow-400 mt-1">
                    No {form.crypto_currency} wallet could be determined from your account — enter the recipient address
                    manually, or{' '}
                    <Link href="/settings/wallets" className="underline hover:text-yellow-300">
                      connect a wallet
                    </Link>
                    .
                  </p>
                )}
              </div>
            )}

            {/* Credit card via Stripe Connect */}
            <div>
              <label className="block text-xs font-medium text-gray-400 mb-1">Credit / Debit Card</label>
              {cardsEnabled === true ? (
                <div className="flex items-center gap-2 text-sm text-green-400 bg-green-900/20 border border-green-800 rounded-lg px-3 py-2">
                  <span>✓</span>
                  <span>Card payments enabled (Stripe Connect) — offered automatically when you send this invoice.</span>
                </div>
              ) : cardsEnabled === false ? (
                <div className="text-sm text-yellow-300 bg-yellow-900/20 border border-yellow-800 rounded-lg px-3 py-2">
                  Card payments are off for this business. Connect Stripe to also accept cards.
                  {form.business_id && (
                    <Link href={`/businesses/${form.business_id}`} className="block mt-1 text-yellow-200 underline hover:text-yellow-100">
                      Connect Stripe →
                    </Link>
                  )}
                </div>
              ) : (
                <p className="text-xs text-gray-500">Select a business to see card availability.</p>
              )}
            </div>
          </div>

          {/* Due Date */}
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-2">Due Date</label>
            <input
              type="date"
              value={form.due_date}
              onChange={e => setForm({ ...form, due_date: e.target.value })}
              className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
            />
          </div>

          {/* Notes */}
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-2">Notes</label>
            <textarea
              value={form.notes}
              onChange={e => setForm({ ...form, notes: e.target.value })}
              className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white"
              rows={3}
              placeholder="Optional notes for the client"
            />
          </div>

          {/* Recurring Schedule */}
          <div className="border-t border-gray-700 pt-4">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.recurring}
                onChange={e => setForm({ ...form, recurring: e.target.checked })}
                className="rounded bg-gray-700 border-gray-600 text-purple-500"
              />
              <span className="text-sm font-medium text-gray-300">Make this a recurring invoice</span>
            </label>

            {form.recurring && (
              <div className="mt-4 space-y-3 bg-gray-700/50 p-4 rounded-lg">
                <div>
                  <label className="block text-xs text-gray-400 mb-1">Frequency</label>
                  <select
                    value={form.recurrence}
                    onChange={e => setForm({ ...form, recurrence: e.target.value })}
                    className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white text-sm"
                  >
                    {['daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom'].map(r => (
                      <option key={r} value={r}>{r.charAt(0).toUpperCase() + r.slice(1)}</option>
                    ))}
                  </select>
                </div>
                {form.recurrence === 'custom' && (
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Custom interval (days)</label>
                    <input
                      type="number"
                      min="1"
                      value={form.custom_interval_days}
                      onChange={e => setForm({ ...form, custom_interval_days: e.target.value })}
                      className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white text-sm"
                    />
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Max occurrences</label>
                    <input
                      type="number"
                      min="1"
                      value={form.max_occurrences}
                      onChange={e => setForm({ ...form, max_occurrences: e.target.value })}
                      className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white text-sm"
                      placeholder="Unlimited"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">End date</label>
                    <input
                      type="date"
                      value={form.schedule_end_date}
                      onChange={e => setForm({ ...form, schedule_end_date: e.target.value })}
                      className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white text-sm"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Submit */}
          <div className="flex justify-end gap-3 pt-4">
            <Link href="/invoices" className="px-4 py-2 text-gray-400 hover:text-white transition-colors">
              Cancel
            </Link>
            <button
              type="submit"
              disabled={saving}
              className="px-6 py-2 bg-purple-600 hover:bg-purple-500 text-white font-medium rounded-lg disabled:opacity-50 transition-colors"
            >
              {saving ? 'Creating...' : 'Create Invoice'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
