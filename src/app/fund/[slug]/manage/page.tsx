'use client';

import { use, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { authFetch, getAuthToken } from '@/lib/auth/client';
import FundraiserForm, { formToBody, inputClass, type FundraiserFormValues } from '@/components/fundraisers/FundraiserForm';
import { ProgressBar, formatUsd } from '@/components/fundraisers/FundraiserCard';
import type { ManagerFundraiser } from '@/lib/fundraisers/service';

interface Donation {
  id: string;
  amount_usd: number;
  donor_name: string | null;
  donor_email: string;
  message: string | null;
  is_anonymous: boolean;
  status: 'paid' | 'pending';
  paid_method: string | null;
  created_at: string;
  paid_at: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  pending_review: 'In review',
  active: 'Live',
  paused: 'Paused',
  closed: 'Ended',
  rejected: 'Changes needed',
  removed: 'Removed',
};

function toForm(f: ManagerFundraiser): FundraiserFormValues {
  return {
    title: f.title,
    goal_usd: String(f.goal_usd),
    summary: f.summary ?? '',
    story: f.story ?? '',
    beneficiary: f.beneficiary ?? '',
    category: f.category,
    image_url: f.image_url ?? '',
    ends_at: f.ends_at ? f.ends_at.slice(0, 10) : '',
  };
}

export default function ManageFundraiserPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const router = useRouter();
  const created = useSearchParams().get('created') === '1';
  const [f, setF] = useState<ManagerFundraiser | null>(null);
  const [donations, setDonations] = useState<Donation[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(created ? 'Submitted! We will email you once it is approved and public.' : '');
  const [update, setUpdate] = useState('');
  const [copied, setCopied] = useState(false);
  const [formKey, setFormKey] = useState(0);

  const load = useCallback(async () => {
    const r = await authFetch(`/api/fundraisers/${slug}`, {}, router);
    if (!r) return;
    if (!r.response.ok || !r.data.success || !r.data.can_manage) {
      setError(r.data.error || 'You cannot manage this fundraiser');
      return;
    }
    setF(r.data.fundraiser);
    setFormKey((k) => k + 1);
    const d = await authFetch(`/api/fundraisers/${slug}/donations`, {}, router);
    if (d?.data?.success) setDonations(d.data.donations);
  }, [slug, router]);

  useEffect(() => {
    if (!getAuthToken()) {
      router.push(`/login?redirect=/fund/${slug}/manage`);
      return;
    }
    load();
  }, [load, router, slug]);

  async function patch(body: Record<string, unknown>): Promise<string | null> {
    const r = await authFetch(
      `/api/fundraisers/${slug}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      router
    );
    if (!r) return 'Please sign in again';
    if (!r.response.ok || !r.data.success) return r.data.error || 'Update failed';
    setF(r.data.fundraiser);
    setNotice(r.data.message || 'Saved.');
    return null;
  }

  async function postUpdate(e: React.FormEvent) {
    e.preventDefault();
    const r = await authFetch(
      `/api/fundraisers/${slug}/updates`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: update }) },
      router
    );
    if (r?.data?.success) {
      setUpdate('');
      setNotice('Update posted.');
    } else {
      setError(r?.data?.error || 'Could not post update');
    }
  }

  async function downloadCsv() {
    const token = getAuthToken();
    const res = await fetch(`/api/fundraisers/${slug}/donations?format=csv`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return setError('Could not export donations');
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${slug}-donations.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (error && !f) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 py-16 px-4 text-center text-gray-200">
        <p>{error}</p>
        <Link href="/fund/mine" className="mt-3 inline-block text-purple-300">My fundraisers →</Link>
      </div>
    );
  }
  if (!f) {
    return (
      <div className="min-h-screen bg-gray-900 flex justify-center py-20">
        <div className="animate-spin rounded-full h-8 w-8 border-2 border-purple-400 border-t-transparent" />
      </div>
    );
  }

  const paid = donations.filter((d) => d.status === 'paid');
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 py-10 px-4">
      <div className="max-w-4xl mx-auto space-y-6">
        <Link href="/fund/mine" className="text-sm text-purple-300 hover:text-purple-200">← My fundraisers</Link>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-white">{f.title}</h1>
            <p className="text-gray-400 text-sm">Status: <span className="text-gray-200">{STATUS_LABELS[f.status] ?? f.status}</span></p>
          </div>
          {['active', 'paused', 'closed'].includes(f.status) && (
            <Link href={`/fund/${f.slug}`} className="px-4 py-2 rounded-xl border border-gray-600 text-gray-100 hover:border-purple-500">View page</Link>
          )}
        </div>
        {f.status === 'pending_review' && (
          <div className="rounded-xl border border-sky-500/50 bg-sky-900/30 p-4 text-sky-100" data-testid="review-banner">
            <p className="font-semibold">In review</p>
            <p className="text-sm mt-1">
              CoinPay reviews every fundraiser before it goes public, usually within a day. Until then the page is hidden and
              cannot take donations. You will get an email when it is approved.
            </p>
          </div>
        )}
        {f.status === 'rejected' && (
          <div className="rounded-xl border border-amber-500/50 bg-amber-900/30 p-4 text-amber-100" data-testid="rejected-banner">
            <p className="font-semibold">Changes needed</p>
            {f.review_note && <p className="text-sm mt-1">Reviewer note: {f.review_note}</p>}
            <p className="text-sm mt-1">Edit the fundraiser below, then resubmit it for review.</p>
          </div>
        )}
        {f.status === 'removed' && (
          <div className="rounded-xl border border-red-500/50 bg-red-900/30 p-4 text-red-100">
            <p className="font-semibold">Removed by CoinPay</p>
            {f.review_note && <p className="text-sm mt-1">Reason: {f.review_note}</p>}
            <p className="text-sm mt-1">Contact support@coinpayportal.com if you think this is a mistake.</p>
          </div>
        )}
        {notice && <div className="rounded-xl border border-emerald-500/50 bg-emerald-900/30 p-3 text-emerald-100">{notice}</div>}
        {error && <div className="rounded-xl border border-red-500/50 bg-red-900/30 p-3 text-red-100">{error}</div>}

        <section className="rounded-2xl bg-gray-800/60 border border-gray-700 p-5">
          <p className="text-2xl font-bold text-white">{formatUsd(f.raised_usd, true)} <span className="text-base font-normal text-gray-400">of {formatUsd(f.goal_usd)}</span></p>
          <ProgressBar percent={f.percent} className="mt-2" />
          <div className="mt-4 flex gap-2">
            <input readOnly value={f.url} className={inputClass} onFocus={(e) => e.target.select()} aria-label="Fundraiser link" />
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(f.url);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
              className="px-4 rounded-lg bg-purple-600 hover:bg-purple-500 text-white whitespace-nowrap"
            >
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
          {(f.status === 'paused' || f.status === 'closed') && (
            <div className="mt-4 flex flex-wrap gap-2">
              <button onClick={() => patch({ status: 'active' })} className="px-3 py-1.5 rounded-lg border border-emerald-600 text-emerald-200 text-sm">Reopen</button>
            </div>
          )}
          {f.status === 'active' && (
            <div className="mt-4 flex flex-wrap gap-2">
              <button onClick={() => patch({ status: 'paused' })} className="px-3 py-1.5 rounded-lg border border-yellow-600 text-yellow-200 text-sm">Pause donations</button>
              <button
                onClick={() => confirm('End this fundraiser? Donations stop; the page stays up.') && patch({ status: 'closed' })}
                className="px-3 py-1.5 rounded-lg border border-red-700 text-red-200 text-sm"
              >
                End fundraiser
              </button>
            </div>
          )}
          {f.status === 'rejected' && (
            <div className="mt-4 flex flex-wrap gap-2">
              <button onClick={() => patch({ status: 'pending_review' })} className="px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-sm" data-testid="resubmit">
                Resubmit for review
              </button>
            </div>
          )}
          {f.status === 'pending_review' && (
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                onClick={() => confirm('Withdraw this fundraiser from review?') && patch({ status: 'closed' })}
                className="px-3 py-1.5 rounded-lg border border-gray-600 text-gray-300 text-sm"
              >
                Withdraw
              </button>
            </div>
          )}
        </section>

        <section className="rounded-2xl bg-gray-800/60 border border-gray-700 p-5">
          <h2 className="text-lg font-semibold text-white">Post an update</h2>
          <form onSubmit={postUpdate} className="mt-3 space-y-3">
            <textarea required maxLength={5000} rows={3} value={update} onChange={(e) => setUpdate(e.target.value)} className={inputClass} placeholder="Share progress with your donors" />
            <button type="submit" className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white">Post update</button>
          </form>
        </section>

        <section className="rounded-2xl bg-gray-800/60 border border-gray-700 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold text-white">Donations ({paid.length} paid)</h2>
            <button onClick={downloadCsv} className="text-sm text-purple-300 hover:text-purple-200">Export CSV</button>
          </div>
          {donations.length === 0 ? (
            <p className="mt-3 text-gray-400">No donations yet.</p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="text-gray-400">
                  <tr><th className="py-2 pr-3">Date</th><th className="pr-3">Donor</th><th className="pr-3">Amount</th><th className="pr-3">Method</th><th>Status</th></tr>
                </thead>
                <tbody className="text-gray-200 divide-y divide-gray-700">
                  {donations.map((d) => (
                    <tr key={d.id}>
                      <td className="py-2 pr-3 whitespace-nowrap">{new Date(d.paid_at || d.created_at).toLocaleDateString()}</td>
                      <td className="pr-3">
                        {d.donor_name || '—'}{d.is_anonymous ? ' (anon)' : ''}
                        <div className="text-xs text-gray-500">{d.donor_email}</div>
                        {d.message && <div className="text-xs text-gray-400">“{d.message}”</div>}
                      </td>
                      <td className="pr-3">{formatUsd(d.amount_usd, true)}</td>
                      <td className="pr-3">{d.paid_method ?? '—'}</td>
                      <td className={d.status === 'paid' ? 'text-emerald-300' : 'text-gray-500'}>{d.status === 'paid' ? 'paid' : 'started'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {f.status !== 'removed' && (
          <section className="rounded-2xl bg-gray-800/60 border border-gray-700 p-5">
            <h2 className="text-lg font-semibold text-white mb-1">Edit fundraiser</h2>
            {['active', 'paused'].includes(f.status) && (
              <p className="text-sm text-gray-400 mb-4">
                Changing the title, summary, story, beneficiary, category or image sends the fundraiser back to review and hides it
                until it is approved again. Goal and end date changes do not.
              </p>
            )}
            <FundraiserForm key={formKey} initial={toForm(f)} submitLabel="Save changes" onSubmit={(v) => patch(formToBody(v))} />
          </section>
        )}
      </div>
    </div>
  );
}
