import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import DonateForm from '@/components/fundraisers/DonateForm';
import ShareButtons from '@/components/fundraisers/ShareButtons';
import { CATEGORY_LABELS, ProgressBar, formatUsd } from '@/components/fundraisers/FundraiserCard';
import { getFundraiserPage } from '@/lib/fundraisers/page-data';
import { isValidSlug } from '@/lib/fundraisers/validate';
import { serializeJsonLd } from '@/lib/seo/json-ld';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ thanks?: string }>;
};

function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  if (!isValidSlug(slug)) return { title: 'Fundraiser not found — CoinPay' };
  const page = await getFundraiserPage(slug);
  if (!page) return { title: 'Fundraiser not found — CoinPay' };
  const f = page.fundraiser;
  const description =
    f.summary || `${formatUsd(f.raised_usd)} raised of ${formatUsd(f.goal_usd)}. Donate in crypto or PayPal.`;
  const images = f.image_url ? [f.image_url] : ['/logo.svg'];
  return {
    title: `${f.title} — CoinPay Fundraiser`,
    description,
    alternates: { canonical: `/fund/${f.slug}` },
    openGraph: { title: f.title, description, url: `/fund/${f.slug}`, type: 'website', images },
    twitter: { card: f.image_url ? 'summary_large_image' : 'summary', title: f.title, description, images },
  };
}

export default async function FundraiserPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { thanks } = await searchParams;
  if (!isValidSlug(slug)) notFound();
  const page = await getFundraiserPage(slug, thanks ?? null);
  if (!page) notFound();
  const { fundraiser: f, donations, updates } = page;

  const paragraphs = f.story
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const ldJson = {
    '@context': 'https://schema.org',
    '@type': 'DonateAction',
    name: f.title,
    description: f.summary || undefined,
    url: f.url,
    recipient: f.organizer ? { '@type': 'Organization', name: f.organizer } : undefined,
  };

  const stats = (
    <div>
      <p className="text-3xl font-bold text-white" data-testid="raised">
        {formatUsd(f.raised_usd)}
      </p>
      <p className="text-gray-400">raised of {formatUsd(f.goal_usd)} goal</p>
      <ProgressBar percent={f.percent} className="mt-3" />
      <p className="mt-2 text-sm text-gray-400">
        {f.donation_count} {f.donation_count === 1 ? 'donation' : 'donations'} · {f.percent}% funded
        {f.ends_at ? ` · ends ${new Date(f.ends_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}
      </p>
    </div>
  );

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 py-10 px-4">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(ldJson) }} />
      <div className="max-w-6xl mx-auto">
        <Link href="/fund" className="text-sm text-purple-300 hover:text-purple-200">
          ← All fundraisers
        </Link>

        {thanks && (
          <div className="mt-4 rounded-xl border border-emerald-500/50 bg-emerald-900/30 p-4 text-emerald-100" data-testid="thanks-banner">
            Thank you for your donation! It shows on this page as soon as the payment confirms.
          </div>
        )}
        {f.status !== 'active' && (
          <div className="mt-4 rounded-xl border border-yellow-500/40 bg-yellow-900/20 p-4 text-yellow-100">
            {f.status === 'closed' ? 'This fundraiser has ended.' : 'This fundraiser is paused by the organizer.'}
          </div>
        )}

        <h1 className="mt-4 text-3xl md:text-4xl font-bold text-white" data-testid="fundraiser-title">
          {f.title}
        </h1>

        <div className="mt-6 grid lg:grid-cols-[1fr_380px] gap-8 items-start">
          <main className="min-w-0">
            {f.image_url && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={f.image_url} alt="" className="w-full aspect-[16/9] object-cover rounded-2xl border border-gray-700" />
            )}
            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-400">
              {f.organizer && (
                <span>
                  Organized by <span className="text-gray-200">{f.organizer}</span>
                </span>
              )}
              {f.beneficiary && (
                <span>
                  for <span className="text-gray-200">{f.beneficiary}</span>
                </span>
              )}
              <span className="px-2 py-0.5 rounded-full bg-purple-900/60 text-purple-200 text-xs">
                {CATEGORY_LABELS[f.category] ?? f.category}
              </span>
              <span>Created {timeAgo(f.created_at)}</span>
            </div>

            <div className="lg:hidden mt-6 rounded-2xl bg-gray-800/60 border border-gray-700 p-5">{stats}</div>

            <article className="mt-6 space-y-4 text-gray-200 leading-relaxed" data-testid="story">
              {f.summary && <p className="text-lg text-white">{f.summary}</p>}
              {paragraphs.map((p, i) => (
                <p key={i} className="whitespace-pre-line">
                  {p}
                </p>
              ))}
            </article>

            {updates.length > 0 && (
              <section className="mt-10">
                <h2 className="text-xl font-semibold text-white">Updates ({updates.length})</h2>
                <ol className="mt-4 space-y-4">
                  {updates.map((u) => (
                    <li key={u.id} className="rounded-xl bg-gray-800/50 border border-gray-700 p-4">
                      <p className="text-xs text-gray-500">{timeAgo(u.created_at)}</p>
                      <p className="mt-1 text-gray-200 whitespace-pre-line">{u.body}</p>
                    </li>
                  ))}
                </ol>
              </section>
            )}

            <section className="mt-10">
              <h2 className="text-xl font-semibold text-white">Words of support</h2>
              {donations.length === 0 ? (
                <p className="mt-3 text-gray-400">No donations yet. Be the first to give.</p>
              ) : (
                <ul className="mt-4 divide-y divide-gray-700" data-testid="donor-wall">
                  {donations.map((d, i) => (
                    <li key={i} className="py-3 flex gap-3">
                      <div className="h-9 w-9 shrink-0 rounded-full bg-purple-700 flex items-center justify-center text-white font-semibold">
                        {d.name.charAt(0).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <p className="text-gray-200">
                          <span className="font-medium text-white">{d.name}</span> · {formatUsd(d.amount_usd, true)} ·{' '}
                          <span className="text-gray-500 text-sm">{timeAgo(d.paid_at)}</span>
                        </p>
                        {d.message && <p className="text-gray-400 text-sm mt-0.5 break-words">{d.message}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </main>

          <aside className="lg:sticky lg:top-6 rounded-2xl bg-gray-800/60 border border-gray-700 p-5 space-y-5">
            <div className="hidden lg:block">{stats}</div>
            <DonateForm slug={f.slug} disabled={!f.accepting_donations} />
            <ShareButtons url={f.url} title={f.title} />
            <p className="text-xs text-gray-500">
              Donations go directly to the organizer through CoinPay. CoinPay does not verify fundraiser claims.{' '}
              <a href={`mailto:support@coinpayportal.com?subject=${encodeURIComponent('Report fundraiser ' + f.slug)}`} className="underline hover:text-gray-300">
                Report this fundraiser
              </a>
            </p>
          </aside>
        </div>
      </div>
    </div>
  );
}
