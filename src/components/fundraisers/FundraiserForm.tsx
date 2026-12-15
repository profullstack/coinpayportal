'use client';

import { useState } from 'react';
import { CATEGORY_LABELS } from './FundraiserCard';
import { FUNDRAISER_CATEGORIES } from '@/lib/fundraisers/validate';

export interface FundraiserFormValues {
  title: string;
  goal_usd: string;
  summary: string;
  story: string;
  beneficiary: string;
  category: string;
  image_url: string;
  ends_at: string;
}

export const EMPTY_FORM: FundraiserFormValues = {
  title: '',
  goal_usd: '',
  summary: '',
  story: '',
  beneficiary: '',
  category: 'other',
  image_url: '',
  ends_at: '',
};

export const inputClass =
  'w-full rounded-lg bg-gray-900 border border-gray-600 px-3 py-2 text-white placeholder-gray-500 focus:border-purple-500 focus:outline-none';

/** Turn form strings into an API body: blanks become null. */
export function formToBody(v: FundraiserFormValues): Record<string, unknown> {
  return {
    title: v.title,
    goal_usd: v.goal_usd,
    summary: v.summary || null,
    story: v.story,
    beneficiary: v.beneficiary || null,
    category: v.category,
    image_url: v.image_url || null,
    ends_at: v.ends_at ? new Date(`${v.ends_at}T23:59:59`).toISOString() : null,
  };
}

export default function FundraiserForm({
  initial,
  submitLabel,
  onSubmit,
  children,
}: {
  initial: FundraiserFormValues;
  submitLabel: string;
  onSubmit: (v: FundraiserFormValues) => Promise<string | null>;
  children?: React.ReactNode;
}) {
  const [v, setV] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k: keyof FundraiserFormValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setV({ ...v, [k]: e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const err = await onSubmit(v);
    if (err) setError(err);
    setBusy(false);
  }

  const label = 'block text-sm font-medium text-gray-200 mb-1';
  return (
    <form onSubmit={submit} className="space-y-5" data-testid="fundraiser-form">
      {children}
      <div>
        <label className={label} htmlFor="f-title">Title</label>
        <input id="f-title" required minLength={3} maxLength={120} value={v.title} onChange={set('title')} className={inputClass} placeholder="Help Maria rebuild after the flood" />
      </div>
      <div className="grid sm:grid-cols-2 gap-4">
        <div>
          <label className={label} htmlFor="f-goal">Goal (USD)</label>
          <input id="f-goal" type="number" required min={1} step="1" value={v.goal_usd} onChange={set('goal_usd')} className={inputClass} placeholder="5000" />
        </div>
        <div>
          <label className={label} htmlFor="f-cat">Category</label>
          <select id="f-cat" value={v.category} onChange={set('category')} className={inputClass}>
            {FUNDRAISER_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABELS[c] ?? c}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <label className={label} htmlFor="f-summary">Short summary <span className="text-gray-500">(shown on cards and link previews)</span></label>
        <input id="f-summary" maxLength={280} value={v.summary} onChange={set('summary')} className={inputClass} />
      </div>
      <div>
        <label className={label} htmlFor="f-story">Your story</label>
        <textarea id="f-story" rows={10} maxLength={20000} value={v.story} onChange={set('story')} className={inputClass} placeholder="Who is this for, what happened, and how will the money be used? Leave a blank line between paragraphs." />
      </div>
      <div className="grid sm:grid-cols-2 gap-4">
        <div>
          <label className={label} htmlFor="f-ben">Beneficiary <span className="text-gray-500">(optional)</span></label>
          <input id="f-ben" maxLength={120} value={v.beneficiary} onChange={set('beneficiary')} className={inputClass} placeholder="Maria Lopez" />
        </div>
        <div>
          <label className={label} htmlFor="f-ends">End date <span className="text-gray-500">(optional)</span></label>
          <input id="f-ends" type="date" value={v.ends_at} onChange={set('ends_at')} className={inputClass} />
        </div>
      </div>
      <div>
        <label className={label} htmlFor="f-img">Cover image URL <span className="text-gray-500">(https, optional)</span></label>
        <input id="f-img" type="url" maxLength={1000} value={v.image_url} onChange={set('image_url')} className={inputClass} placeholder="https://..." />
      </div>
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      <button type="submit" disabled={busy} className="w-full py-3 rounded-xl bg-gradient-to-r from-emerald-500 to-green-600 hover:from-emerald-400 hover:to-green-500 text-white font-semibold disabled:opacity-60">
        {busy ? 'Saving…' : submitLabel}
      </button>
    </form>
  );
}
