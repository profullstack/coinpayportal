import Link from 'next/link';
import type { PublicFundraiser } from '@/lib/fundraisers/service';

export function formatUsd(n: number, cents = false): string {
  return n.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: cents ? 2 : 0,
    maximumFractionDigits: cents ? 2 : 0,
  });
}

export function ProgressBar({ percent, className = '' }: { percent: number; className?: string }) {
  const p = Math.max(0, Math.min(100, percent));
  return (
    <div
      className={`h-2.5 w-full rounded-full bg-gray-700 overflow-hidden ${className}`}
      role="progressbar"
      aria-valuenow={Math.round(p)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-green-500" style={{ width: `${p}%` }} />
    </div>
  );
}

export const CATEGORY_LABELS: Record<string, string> = {
  medical: 'Medical',
  emergency: 'Emergency',
  memorial: 'Memorial',
  education: 'Education',
  community: 'Community',
  nonprofit: 'Nonprofit',
  'open-source': 'Open source',
  creative: 'Creative',
  business: 'Business',
  animals: 'Animals',
  travel: 'Travel',
  other: 'Other',
};

export default function FundraiserCard({ f }: { f: PublicFundraiser }) {
  return (
    <Link
      href={`/fund/${f.slug}`}
      className="group flex flex-col rounded-2xl overflow-hidden border border-gray-700 bg-gray-800/50 hover:border-purple-500 transition-colors"
      data-testid="fundraiser-card"
    >
      <div className="aspect-[16/9] bg-gradient-to-br from-purple-800 to-gray-900 overflow-hidden">
        {f.image_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={f.image_url} alt="" loading="lazy" className="h-full w-full object-cover group-hover:scale-105 transition-transform" />
        ) : (
          <div className="h-full w-full flex items-center justify-center text-5xl" aria-hidden="true">💜</div>
        )}
      </div>
      <div className="p-4 flex flex-col gap-2 flex-1">
        <span className="text-xs uppercase tracking-wide text-purple-300">{CATEGORY_LABELS[f.category] ?? f.category}</span>
        <h3 className="font-semibold text-white leading-snug line-clamp-2">{f.title}</h3>
        {f.summary && <p className="text-sm text-gray-400 line-clamp-2">{f.summary}</p>}
        <div className="mt-auto pt-2">
          <ProgressBar percent={f.percent} />
          <p className="mt-2 text-sm text-gray-300">
            <span className="font-semibold text-white">{formatUsd(f.raised_usd)}</span> raised of {formatUsd(f.goal_usd)}
          </p>
          <p className="text-xs text-gray-500">
            {f.donation_count} {f.donation_count === 1 ? 'donation' : 'donations'}
            {f.organizer ? ` · by ${f.organizer}` : ''}
          </p>
        </div>
      </div>
    </Link>
  );
}
