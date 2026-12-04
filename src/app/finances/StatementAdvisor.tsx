'use client';
import { useState } from 'react';
import type { Packet } from '@/lib/finances/statement-advisor';

type Row = { id: string; periodStart: string; accountId: string };
export function StatementAdvisor({
  statements,
  accountName,
  authHeaders,
}: {
  statements: Row[];
  accountName: (id: string) => string;
  authHeaders: (extra?: HeadersInit) => HeadersInit;
}) {
  const [ids, setIds] = useState<string[]>([]),
    [review, setReview] = useState<{ packet: Packet; digest: string; approvalId: string } | null>(
      null
    ),
    [key, setKey] = useState(''),
    [answer, setAnswer] = useState(''),
    [err, setErr] = useState(''),
    [busy, setBusy] = useState(false);
  async function run(action: 'preview' | 'analyze') {
    setErr('');
    setBusy(true);
    setAnswer('');
    try {
      const headers = new Headers(authHeaders({ 'Content-Type': 'application/json' }));
      if (action === 'analyze') headers.set('x-c0mpute-key', key);
      const r = await fetch('/api/finances/statement-advisor', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ids,
          action,
          ...(action === 'analyze'
            ? { digest: review?.digest, approvalId: review?.approvalId, consent: true }
            : {}),
        }),
      });
      const b = await r.json();
      if (!r.ok)
        throw Error(
          typeof b.error === 'string'
            ? b.error
            : (b.error?.message ?? b.message ?? 'Request failed.')
        );
      if (action === 'preview') setReview(b);
      else {
        setAnswer(b.analysis);
        setKey('');
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }
  if (!statements.length) return null;
  return (
    <details className="mt-4 rounded border border-slate-700 p-4 text-sm text-gray-200">
      <summary className="cursor-pointer font-semibold">Analyze statements with c0mpute</summary>
      <p className="my-2">
        Select up to 12 PDFs. CoinPay looks for labeled summary amounts on the first four pages and
        shows exactly which figures can be shared.
      </p>
      <fieldset disabled={busy} className="max-h-48 overflow-auto">
        {statements.map((s) => (
          <label key={s.id} className="block">
            <input
              type="checkbox"
              checked={ids.includes(s.id)}
              disabled={!ids.includes(s.id) && ids.length >= 12}
              onChange={() => {
                setReview(null);
                setAnswer('');
                setErr('');
                setIds(ids.includes(s.id) ? ids.filter((i) => i !== s.id) : [...ids, s.id]);
              }}
            />{' '}
            {accountName(s.accountId)} · {s.periodStart}
          </label>
        ))}
      </fieldset>
      <button
        className="my-2 rounded border px-3 py-1"
        disabled={!ids.length || busy}
        onClick={() => run('preview')}
      >
        Preview locally extracted figures
      </button>
      {review && (
        <div>
          <pre className="max-h-64 overflow-auto text-xs">
            {JSON.stringify(review.packet, null, 2)}
          </pre>
          <p className="my-2">
            Empty figures mean the layout or scan could not be read. Only these amounts, page
            references, period, currency and anonymous labels go to Profullstack-operated c0mpute
            nodes. Your c0mpute account pays for this request.
          </p>
          <label>
            c0mpute inference key{' '}
            <input
              type="password"
              autoComplete="off"
              className="rounded bg-slate-800"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
          <button
            className="ml-2 rounded border px-3 py-1"
            disabled={busy || !key.trim() || !review.packet.some((s) => s.facts.length)}
            onClick={() => run('analyze')}
          >
            Send figures for paid analysis
          </button>
        </div>
      )}
      {busy && <p role="status">Working…</p>}
      {err && <p role="alert">{err}</p>}
      {answer && <div className="mt-3 whitespace-pre-wrap">{answer}</div>}
    </details>
  );
}
