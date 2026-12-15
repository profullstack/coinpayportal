'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { authFetch, getAuthToken } from '@/lib/auth/client';
import { ProgressBar, formatUsd } from '@/components/fundraisers/FundraiserCard';
import type { ManagerFundraiser } from '@/lib/fundraisers/service';

const STATUS_LABELS: Record<string, string> = {
  pending_review: 'in review',
  active: 'live',
  paused: 'paused',
  closed: 'ended',
  rejected: 'changes needed',
  removed: 'removed',
};

export default function MyFundraisersPage() {
  const router = useRouter();
  const [rows, setRows] = useState<ManagerFundraiser[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!getAuthToken()) {
      router.push('/login?redirect=/fund/mine');
      return;
    }
    (async () => {
      const r = await authFetch('/api/fundraisers?mine=1&limit=60', {}, router);
      if (!r) return;
      if (!r.response.ok || !r.data.success) {
        setError(r.data.error || 'Could not load your fundraisers');
        setRows([]);
        return;
      }
      setRows(r.data.fundraisers);
    })();
  }, [router]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 py-10 px-4">
      <div className="max-w-4xl mx-auto">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-3xl font-bold text-white">My fundraisers</h1>
          <Link href="/fund/new" className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-green-600 text-white font-semibold">
            New fundraiser
          </Link>
        </div>
        {error && <p className="mt-4 text-red-400">{error}</p>}
        {rows === null ? (
          <div className="flex justify-center py-16">
            <div className="animate-spin rounded-full h-8 w-8 border-2 border-purple-400 border-t-transparent" />
          </div>
        ) : rows.length === 0 ? (
          <p className="mt-10 text-gray-300">
            You have not started a fundraiser yet. <Link href="/fund/new" className="text-purple-300">Start one →</Link>
          </p>
        ) : (
          <ul className="mt-8 space-y-4">
            {rows.map((f) => (
              <li key={f.slug} className="rounded-2xl bg-gray-800/60 border border-gray-700 p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <Link href={['active', 'paused', 'closed'].includes(f.status) ? `/fund/${f.slug}` : `/fund/${f.slug}/manage`} className="text-lg font-semibold text-white hover:text-purple-200">{f.title}</Link>
                    <p className="text-sm text-gray-400">
                      {formatUsd(f.raised_usd)} of {formatUsd(f.goal_usd)} · {f.donation_count} donations ·{' '}
                      <span className={f.status === 'active' ? 'text-emerald-300' : 'text-yellow-300'}>{STATUS_LABELS[f.status] ?? f.status}</span>
                    </p>
                  </div>
                  <Link href={`/fund/${f.slug}/manage`} className="px-3 py-1.5 rounded-lg border border-gray-600 text-gray-200 hover:border-purple-500 text-sm">
                    Manage
                  </Link>
                </div>
                <ProgressBar percent={f.percent} className="mt-3" />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
