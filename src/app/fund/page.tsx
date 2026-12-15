import type { Metadata } from 'next';
import Link from 'next/link';
import FundraiserCard, { CATEGORY_LABELS } from '@/components/fundraisers/FundraiserCard';
import { listPublicFundraisers } from '@/lib/fundraisers/page-data';
import { FUNDRAISER_CATEGORIES } from '@/lib/fundraisers/validate';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Fundraisers: raise money in crypto or PayPal — CoinPay',
  description:
    'Start a fundraiser in minutes and take donations in Bitcoin, Ethereum, Solana, USDC and more, or PayPal. Money goes straight to your own wallets.',
  alternates: { canonical: '/fund' },
  openGraph: {
    title: 'CoinPay Fundraisers',
    description: 'Raise money for anything. Donors give in crypto or PayPal, funds land in your wallets.',
    url: '/fund',
  },
};

type Props = { searchParams: Promise<{ category?: string }> };

export default async function FundPage({ searchParams }: Props) {
  const { category } = await searchParams;
  const active = category && (FUNDRAISER_CATEGORIES as readonly string[]).includes(category) ? category : null;
  const fundraisers = await listPublicFundraisers({ category: active });

  const chip = (href: string, label: string, on: boolean) => (
    <Link
      key={href}
      href={href}
      className={`px-3 py-1.5 rounded-full text-sm border transition-colors ${
        on ? 'bg-purple-600 border-purple-500 text-white' : 'border-gray-600 text-gray-300 hover:border-purple-500'
      }`}
    >
      {label}
    </Link>
  );

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900">
      <section className="max-w-6xl mx-auto px-4 pt-16 pb-10 text-center">
        <h1 className="text-4xl md:text-5xl font-bold text-white">Raise money for what matters</h1>
        <p className="mt-4 text-lg text-gray-300 max-w-2xl mx-auto">
          Start a fundraiser and take donations in Bitcoin, Ethereum, Solana, USDC and a dozen more coins, or PayPal.
          Donations settle straight to your own wallets. No waiting for a payout.
        </p>
        <div className="mt-8 flex flex-wrap gap-3 justify-center">
          <Link
            href="/fund/new"
            className="px-6 py-3 rounded-xl bg-gradient-to-r from-emerald-500 to-green-600 hover:from-emerald-400 hover:to-green-500 text-white font-semibold"
            data-testid="start-fundraiser"
          >
            Start a fundraiser
          </Link>
          <Link href="/fund/mine" className="px-6 py-3 rounded-xl border border-gray-600 text-gray-200 hover:border-purple-500">
            My fundraisers
          </Link>
        </div>
        <ul className="mt-10 grid sm:grid-cols-3 gap-4 text-left max-w-4xl mx-auto">
          {[
            ['Any coin or PayPal', 'Donors pick how to give. You receive in the wallets already on your CoinPay business.'],
            ['Funds go to you', 'Non-custodial: every donation forwards to your own addresses as it confirms.'],
            ['Low fees', 'The same rate as any CoinPay payment: 1%, or 0.5% on Professional. No tip prompts for donors.'],
          ].map(([t, d]) => (
            <li key={t} className="rounded-xl bg-gray-800/50 border border-gray-700 p-4">
              <p className="font-semibold text-white">{t}</p>
              <p className="mt-1 text-sm text-gray-400">{d}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="max-w-6xl mx-auto px-4 pb-20">
        <div className="flex flex-wrap gap-2 mb-6">
          {chip('/fund', 'All', !active)}
          {FUNDRAISER_CATEGORIES.map((c) => chip(`/fund?category=${c}`, CATEGORY_LABELS[c] ?? c, active === c))}
        </div>
        {fundraisers.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-gray-600 p-12 text-center text-gray-300">
            <p>No fundraisers here yet.</p>
            <Link href="/fund/new" className="mt-3 inline-block text-purple-300 hover:text-purple-200">
              Be the first: start one →
            </Link>
          </div>
        ) : (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {fundraisers.map((f) => (
              <FundraiserCard key={f.slug} f={f} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
