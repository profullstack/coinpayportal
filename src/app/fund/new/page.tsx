'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { authFetch, getAuthToken } from '@/lib/auth/client';
import FundraiserForm, { EMPTY_FORM, formToBody, inputClass } from '@/components/fundraisers/FundraiserForm';

interface Business {
  id: string;
  name: string;
}

export default function NewFundraiserPage() {
  const router = useRouter();
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [businessId, setBusinessId] = useState('');
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    if (!getAuthToken()) {
      router.push('/login?redirect=/fund/new');
      return;
    }
    (async () => {
      const r = await authFetch('/api/businesses', {}, router);
      if (!r) return;
      if (!r.response.ok || !r.data.success) {
        setLoadError(r.data.error || 'Could not load your businesses');
        setBusinesses([]);
        return;
      }
      const list = (r.data.businesses ?? []) as Business[];
      setBusinesses(list);
      if (list[0]) setBusinessId(list[0].id);
    })();
  }, [router]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 py-10 px-4">
      <div className="max-w-2xl mx-auto">
        <Link href="/fund" className="text-sm text-purple-300 hover:text-purple-200">← Fundraisers</Link>
        <h1 className="mt-3 text-3xl font-bold text-white">Start a fundraiser</h1>
        <p className="mt-2 text-gray-400">
          Donations are paid to one of your CoinPay businesses, in any coin it has a wallet for (or PayPal, if connected).
          Every fundraiser is reviewed before it goes public, usually within a day.
        </p>

        <div className="mt-8 rounded-2xl bg-gray-800/60 border border-gray-700 p-6">
          {businesses === null ? (
            <div className="flex justify-center py-10">
              <div className="animate-spin rounded-full h-8 w-8 border-2 border-purple-400 border-t-transparent" />
            </div>
          ) : businesses.length === 0 ? (
            <div className="text-center text-gray-300 py-6">
              <p>{loadError || 'You need a business with at least one wallet to receive donations.'}</p>
              <Link href="/businesses" className="mt-3 inline-block text-purple-300 hover:text-purple-200">Create a business →</Link>
            </div>
          ) : (
            <FundraiserForm
              initial={EMPTY_FORM}
              submitLabel="Submit for review"
              onSubmit={async (v) => {
                const r = await authFetch(
                  '/api/fundraisers',
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...formToBody(v), business_id: businessId }),
                  },
                  router
                );
                if (!r) return 'Please sign in again';
                if (!r.response.ok || !r.data.success) {
                  if (r.data.code === 'NO_PAYMENT_METHODS') {
                    return `${r.data.error}. Add one under Businesses → Wallets.`;
                  }
                  return r.data.error || 'Could not create the fundraiser';
                }
                router.push(`/fund/${r.data.fundraiser.slug}/manage?created=1`);
                return null;
              }}
            >
              <div>
                <label className="block text-sm font-medium text-gray-200 mb-1" htmlFor="f-biz">Receive donations to</label>
                <select id="f-biz" value={businessId} onChange={(e) => setBusinessId(e.target.value)} className={inputClass}>
                  {businesses.map((b) => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
                <p className="mt-1 text-xs text-gray-500">The business name is shown as the organizer.</p>
              </div>
            </FundraiserForm>
          )}
        </div>
      </div>
    </div>
  );
}
