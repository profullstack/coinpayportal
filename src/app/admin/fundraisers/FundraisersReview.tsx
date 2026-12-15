'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { ManagerFundraiser } from '@/lib/fundraisers/service';

type Row = ManagerFundraiser & { owner_email: string | null; owner_since: string | null };

const TABS = [
  { key: 'pending_review', label: 'Needs review' },
  { key: 'active', label: 'Live' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'removed', label: 'Removed' },
  { key: 'all', label: 'All' },
] as const;

function authHeaders(extra?: Record<string, string>): HeadersInit {
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null;
  return { ...(extra ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

export default function FundraisersReview() {
  const [tab, setTab] = useState<string>('pending_review');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async (status: string) => {
    setRows(null);
    setError('');
    const res = await fetch(`/api/admin/fundraisers?status=${status}`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      setError(data.error || 'Could not load fundraisers');
      setRows([]);
      return;
    }
    setRows(data.fundraisers);
    setPending(data.pending_count);
  }, []);

  useEffect(() => {
    load(tab);
  }, [load, tab]);

  async function act(slug: string, action: 'approve' | 'reject' | 'remove' | 'restore') {
    const note = (notes[slug] || '').trim();
    if ((action === 'reject' || action === 'remove') && !note) {
      setError(action === 'reject' ? 'Write a note telling the organizer what to change.' : 'Write a reason for the removal.');
      return;
    }
    setBusy(slug);
    setError('');
    const res = await fetch(`/api/admin/fundraisers/${slug}`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action, note: note || null }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(null);
    if (!res.ok || !data.success) {
      setError(data.error || 'Action failed');
      return;
    }
    load(tab);
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-8">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Fundraiser review</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              New and edited campaigns stay hidden and take no donations until approved. {pending} waiting.
            </p>
          </div>
          <Link href="/admin" className="text-sm font-medium text-purple-600 hover:text-purple-500">← Admin</Link>
        </div>

        <div className="flex flex-wrap gap-2 mb-6" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className={`px-3 py-1.5 rounded-lg text-sm border ${
                tab === t.key
                  ? 'bg-purple-600 border-purple-600 text-white'
                  : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200'
              }`}
            >
              {t.label}
              {t.key === 'pending_review' && pending > 0 ? ` (${pending})` : ''}
            </button>
          ))}
        </div>

        {error && <p className="mb-4 rounded-lg border border-red-300 bg-red-50 dark:bg-red-950 dark:border-red-700 px-4 py-2 text-sm text-red-800 dark:text-red-200">{error}</p>}

        {rows === null ? (
          <p className="text-gray-500">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-gray-500 dark:text-gray-400">Nothing here.</p>
        ) : (
          <ul className="space-y-4" data-testid="review-queue">
            {rows.map((f) => (
              <li key={f.slug} className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs uppercase tracking-wide text-purple-600 dark:text-purple-300">{f.category} · {f.status}</p>
                    <h2 className="text-lg font-semibold text-gray-900 dark:text-white">{f.title}</h2>
                    <p className="text-sm text-gray-600 dark:text-gray-300">
                      Goal {usd(f.goal_usd)} · raised {usd(f.raised_usd)} · {f.organizer ?? 'unknown business'}
                      {f.beneficiary ? ` · for ${f.beneficiary}` : ''}
                    </p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      Owner {f.owner_email ?? '?'}
                      {f.owner_since ? ` (account since ${new Date(f.owner_since).toLocaleDateString()})` : ''} · submitted{' '}
                      {new Date(f.submitted_at).toLocaleString()} · /fund/{f.slug}
                    </p>
                    {f.review_note && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">Last note: {f.review_note}</p>}
                  </div>
                  {f.image_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={f.image_url} alt="" className="h-20 w-32 object-cover rounded-lg border border-gray-200 dark:border-gray-700" />
                  )}
                </div>

                {f.summary && <p className="mt-3 text-gray-800 dark:text-gray-200">{f.summary}</p>}
                <button onClick={() => setOpen(open === f.slug ? null : f.slug)} className="mt-2 text-sm text-purple-600 hover:underline">
                  {open === f.slug ? 'Hide story' : 'Read story'}
                </button>
                {open === f.slug && (
                  <p className="mt-2 whitespace-pre-line text-sm text-gray-700 dark:text-gray-300 max-h-96 overflow-y-auto border-l-2 border-gray-200 dark:border-gray-700 pl-3">
                    {f.story || '(no story)'}
                  </p>
                )}

                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <input
                    value={notes[f.slug] ?? ''}
                    onChange={(e) => setNotes({ ...notes, [f.slug]: e.target.value })}
                    maxLength={1000}
                    placeholder="Note to organizer (required to reject or remove)"
                    className="flex-1 min-w-[16rem] px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm text-gray-900 dark:text-white dark:bg-gray-700"
                  />
                  {f.status === 'pending_review' && (
                    <>
                      <button disabled={busy === f.slug} onClick={() => act(f.slug, 'approve')} className="px-4 py-2 rounded-lg bg-green-600 hover:bg-green-500 text-white text-sm font-medium disabled:opacity-50" data-testid="approve">
                        Approve
                      </button>
                      <button disabled={busy === f.slug} onClick={() => act(f.slug, 'reject')} className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-sm font-medium disabled:opacity-50">
                        Reject
                      </button>
                    </>
                  )}
                  {f.status !== 'removed' ? (
                    <button disabled={busy === f.slug} onClick={() => act(f.slug, 'remove')} className="px-4 py-2 rounded-lg border border-red-500 text-red-600 dark:text-red-300 text-sm disabled:opacity-50">
                      Remove
                    </button>
                  ) : (
                    <button disabled={busy === f.slug} onClick={() => act(f.slug, 'restore')} className="px-4 py-2 rounded-lg border border-gray-400 text-gray-700 dark:text-gray-200 text-sm disabled:opacity-50">
                      Restore to review
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
