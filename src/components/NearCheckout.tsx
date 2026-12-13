'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { isNearAsset, labels, type NearAsset } from '@/lib/exchange/near-assets';

type Target = { id: string; blockchain: string; crypto_amount: string };
type Quote = {
  from: NearAsset;
  to: NearAsset;
  deposit?: string;
  amountIn: string;
  amountOut: string;
  expiresAt: number;
  eta: number | null;
};
const field = 'mt-2 w-full rounded-xl border border-white/15 bg-gray-950 p-3 text-white';
const button =
  'w-full rounded-xl bg-teal-300 px-4 py-3 font-semibold text-gray-950 hover:bg-teal-200 disabled:opacity-50';
const assets = Object.keys(labels) as NearAsset[];

async function call(body: object) {
  const response = await fetch('/api/intents/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || !result.success) throw new Error(result.error?.message || 'Could not get a quote.');
  return result.data;
}

export function NearCheckout({ payment, children }: { payment?: Target; children?: ReactNode }) {
  const [active, setActive] = useState(!payment);
  const [from, setFrom] = useState<NearAsset>('ETH');
  const [to, setTo] = useState<NearAsset>('USDC_BASE');
  const [amount, setAmount] = useState('100');
  const [refund, setRefund] = useState('');
  const [quote, setQuote] = useState<Quote>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('PENDING_DEPOSIT');
  const [now, setNow] = useState(0);
  const target = payment?.blockchain ?? to;
  const paymentId = payment?.id;
  const deposit = quote?.deposit;
  useEffect(() => {
    if (!quote) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [quote]);
  useEffect(() => {
    if (!deposit || !paymentId) return;
    const timer = setInterval(async () => {
      try {
        const result = await call({ action: 'status', deposit, paymentId, from });
        setStatus(result.status);
        if (['REFUNDED', 'SUCCESS', 'FAILED'].includes(result.status)) clearInterval(timer);
      } catch {
        setStatus('STATUS_UNAVAILABLE');
      }
    }, 10000);
    return () => clearInterval(timer);
  }, [deposit, paymentId, from]);

  if (!isNearAsset(target) || !target.startsWith('USDC_')) return <>{children}</>;
  if (!active)
    return (
      <>
        <button
          type="button"
          onClick={() => setActive(true)}
          className="w-full rounded-xl border border-teal-400/40 bg-teal-400/10 p-3 text-teal-200"
        >
          Pay from another network with NEAR Intents →
        </button>
        {children}
      </>
    );
  async function request(depositMode: boolean) {
    setBusy(true);
    setError('');
    try {
      const data = await call({
        action: depositMode ? 'deposit' : 'preview',
        paymentId,
        from,
        to,
        amount,
        ...(depositMode && { refundAddress: refund.trim(), maxAmountIn: quote?.amountIn }),
      });
      setNow(Date.now());
      setQuote(data);
    } catch (e) {
      setQuote(undefined);
      setError(e instanceof Error ? e.message : 'Route unavailable.');
    } finally {
      setBusy(false);
    }
  }
  const remaining = quote ? Math.max(0, Math.floor((quote.expiresAt - now) / 1000)) : 0;
  const ready = payment && quote && remaining > 0;
  return (
    <section className="space-y-4 rounded-2xl border border-teal-300/25 bg-gray-900 p-5 text-left text-sm text-gray-300">
      <h2 className="text-lg font-semibold text-white">
        NEAR Intents · {payment ? 'Cross-chain payment' : 'Live estimate'}
      </h2>
      {!deposit && (
        <>
          <label className="block">
            Pay with
            <select
              className={field}
              disabled={busy}
              value={from}
              onChange={(e) => {
                setFrom(e.target.value as NearAsset);
                setQuote(undefined);
                setRefund('');
                setError('');
              }}
            >
              {assets
                .filter((a) => a !== target)
                .map((a) => (
                  <option key={a} value={a}>
                    {labels[a]}
                  </option>
                ))}
            </select>
          </label>
          {payment ? (
            <p>
              Invoice requires {payment.crypto_amount} {labels[target]}
            </p>
          ) : (
            <>
              <label className="block">
                Invoice amount in USDC
                <input
                  className={field}
                  disabled={busy}
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setQuote(undefined);
                  }}
                />
              </label>
              <label className="block">
                Settle on
                <select
                  className={field}
                  value={to}
                  disabled={busy}
                  onChange={(e) => {
                    setTo(e.target.value as NearAsset);
                    setQuote(undefined);
                  }}
                >
                  {assets
                    .filter((a) => a.startsWith('USDC_') && a !== from)
                    .map((a) => (
                      <option key={a} value={a}>
                        {labels[a]}
                      </option>
                    ))}
                </select>
              </label>
            </>
          )}
        </>
      )}
      {quote && (
        <div aria-live="polite" className="space-y-2 rounded-xl bg-black/20 p-4">
          {(!deposit || (remaining > 0 && status === 'PENDING_DEPOSIT')) && (
            <>
              <p className="text-teal-200">{deposit ? 'Send exactly once' : 'Estimated deposit'}</p>
              <p className="break-all text-xl font-semibold text-white">
                {quote.amountIn} {labels[quote.from]}
              </p>
              <p>
                For {quote.amountOut} {labels[quote.to]}
              </p>
              <p>
                {remaining ? remaining + 's left' : 'Estimate expired'}{' '}
                {quote.eta != null && ' · Estimated transfer ' + quote.eta + 's'}
              </p>
            </>
          )}
          {deposit && (
            <>
              {remaining > 0 && status === 'PENDING_DEPOSIT' ? (
                <>
                  <p>One-time 1Click deposit address</p>
                  <code className="block break-all text-white">{deposit}</code>
                  <button
                    type="button"
                    className="text-teal-300 underline"
                    onClick={() =>
                      navigator.clipboard
                        .writeText(deposit)
                        .catch(() => setError('Select the address and copy it manually.'))
                    }
                  >
                    Copy deposit address
                  </button>
                </>
              ) : (
                <p>
                  Do not send funds to this quote. If you already sent funds, wait for confirmation or contact
                  support.
                </p>
              )}
              <p>Provider status · {status.replaceAll('_', ' ')}</p>
              <p>Save your transaction ID. Only CoinPay confirmation completes payment. Never pay twice.</p>
            </>
          )}
        </div>
      )}
      {!deposit && (
        <>
          <p>
            1Click handles the transfer. Estimates include provider fees and a 0.5% price buffer. Your wallet
            pays network gas separately. Refund fees may apply.
          </p>
          {ready && (
            <label className="block">
              Your refund address for {labels[from]}
              <input
                className={field}
                value={refund}
                autoComplete="off"
                disabled={busy}
                onChange={(e) => setRefund(e.target.value)}
              />
              Use a wallet you control on the sending network. Check it carefully.
            </label>
          )}
          <button
            type="button"
            className={button}
            disabled={busy || (!!ready && !refund.trim())}
            onClick={() => request(!!ready)}
          >
            {busy ? 'Checking route…' : ready ? 'Get one-time deposit address' : 'Get live estimate'}
          </button>
          {payment && (
            <button
              type="button"
              disabled={busy}
              className="text-teal-300 underline"
              onClick={() => {
                setActive(false);
                setQuote(undefined);
                setError('');
              }}
            >
              Back to direct USDC payment
            </button>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-amber-300">
          {error}
        </p>
      )}
    </section>
  );
}
