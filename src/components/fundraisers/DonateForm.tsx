'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

const PRESETS = [10, 25, 50, 100, 250];

/**
 * Donate box. Posts to /api/fundraisers/:slug/donate and sends the donor to
 * hosted checkout, where they pick any coin the organizer receives, or PayPal.
 */
export default function DonateForm({ slug, disabled }: { slug: string; disabled?: boolean }) {
  const router = useRouter();
  const [amount, setAmount] = useState<string>('25');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const [anonymous, setAnonymous] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await fetch(`/api/fundraisers/${encodeURIComponent(slug)}/donate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount,
          donor_email: email,
          donor_name: name || null,
          message: message || null,
          is_anonymous: anonymous,
        }),
      });
      const data = await res.json().catch(() => ({}));
      const sessionId = typeof data.session_id === 'string' && /^cs_[A-Za-z0-9]{16,64}$/.test(data.session_id) ? data.session_id : null;
      if (!res.ok || !sessionId) {
        setError(data.error || 'Could not start the donation. Please try again.');
        setBusy(false);
        return;
      }
      // Same-origin hosted checkout only; never follow a URL from the response.
      router.push(`/checkout/${sessionId}`);
    } catch {
      setError('Network error. Please try again.');
      setBusy(false);
    }
  }

  if (disabled) {
    return (
      <div className="rounded-xl bg-gray-900/60 border border-gray-700 p-4 text-center text-gray-300" data-testid="donate-closed">
        This fundraiser is not accepting donations right now.
      </div>
    );
  }

  const input =
    'w-full rounded-lg bg-gray-900 border border-gray-600 px-3 py-2 text-white placeholder-gray-500 focus:border-purple-500 focus:outline-none';

  return (
    <form onSubmit={submit} className="space-y-3" data-testid="donate-form">
      <div className="grid grid-cols-5 gap-2">
        {PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => setAmount(String(p))}
            className={`rounded-lg py-2 text-sm font-medium border transition-colors ${
              Number(amount) === p
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-gray-900 border-gray-600 text-gray-200 hover:border-purple-500'
            }`}
          >
            ${p}
          </button>
        ))}
      </div>
      <label className="block">
        <span className="sr-only">Amount in US dollars</span>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
          <input
            type="number"
            min={1}
            max={100000}
            step="0.01"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className={`${input} pl-7 text-lg font-semibold`}
            aria-label="Amount in US dollars"
            data-testid="donate-amount"
          />
        </div>
      </label>
      <input
        type="email"
        required
        placeholder="Email (for your receipt, never shown)"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        className={input}
        autoComplete="email"
        data-testid="donate-email"
      />
      <input
        type="text"
        maxLength={80}
        placeholder="Your name (optional)"
        value={name}
        onChange={(e) => setName(e.target.value)}
        className={input}
        autoComplete="name"
        disabled={anonymous}
      />
      <textarea
        maxLength={500}
        rows={2}
        placeholder="Leave a message of support (optional)"
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        className={input}
      />
      <label className="flex items-center gap-2 text-sm text-gray-300">
        <input type="checkbox" checked={anonymous} onChange={(e) => setAnonymous(e.target.checked)} className="accent-purple-500" />
        Donate anonymously
      </label>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy}
        className="w-full py-3 rounded-xl bg-gradient-to-r from-emerald-500 to-green-600 hover:from-emerald-400 hover:to-green-500 text-white font-semibold text-lg disabled:opacity-60"
        data-testid="donate-submit"
      >
        {busy ? 'Starting checkout…' : 'Donate now'}
      </button>
      <p className="text-xs text-gray-500 text-center">Pay with crypto (BTC, ETH, SOL, USDC and more) or PayPal.</p>
    </form>
  );
}
