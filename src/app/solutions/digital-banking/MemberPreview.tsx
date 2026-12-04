'use client';

import { useState } from 'react';
import { demos, type DemoProfile } from '@/lib/digital-banking/examples';

export function MemberPreview() {
  const [profile, setProfile] = useState<DemoProfile>('credit-union');
  const snapshot = demos[profile];
  return (
    <section aria-labelledby="preview-title" id="preview" className="rounded-2xl border border-slate-700 bg-slate-900 p-5 sm:p-8">
      <p className="text-sm font-medium text-teal-300">Interactive preview · Fictional data</p>
      <h2 id="preview-title" className="mt-2 text-2xl font-semibold">Choose a member experience</h2>
      <div className="my-5 flex flex-wrap gap-2">
        {(['credit-union', 'crypto'] as const).map(key => (
          <button key={key} type="button" aria-pressed={profile === key} onClick={() => setProfile(key)}
            className={`rounded-lg border px-4 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-300 ${profile === key ? 'border-teal-300 bg-teal-300 text-slate-950' : 'border-slate-600 text-slate-200'}`}>
            {key === 'credit-union' ? 'Credit union member' : 'Crypto holder'}
          </button>
        ))}
      </div>
      <h3 className="text-xl font-semibold">{snapshot.institution}</h3>
      <p className="mt-1 text-sm text-slate-300">Sample balances as of {snapshot.asOf.slice(0, 10)} at {snapshot.asOf.slice(11, 16)} UTC</p>
      <ul className="my-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {snapshot.positions.map(p => (
          <li key={p.id} className="rounded-xl border border-slate-700 p-4">
            <p className="text-sm text-slate-300">{p.label}</p>
            <p className="mt-1 font-mono text-lg">{p.balance} {p.asset}</p>
            <p className="mt-2 text-xs text-teal-300">{p.kind === 'deposit' ? 'Institution deposit' : `Watch-only · ${p.network}`}</p>
          </li>
        ))}
      </ul>
      <h4 className="font-semibold">Recent activity</h4>
      <ul className="mt-2 divide-y divide-slate-700">
        {snapshot.activity.map(a => (
          <li key={a.positionId + a.date} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
            <div><p>{a.description}</p><time className="text-slate-400" dateTime={a.date}>{a.date.slice(0, 10)}</time></div>
            <span className="font-mono">{a.change} {snapshot.positions.find(p => p.id === a.positionId)?.asset}</span>
          </li>
        ))}
      </ul>
      <a href={`/api/demo/digital-banking/${profile}`} className="mt-3 inline-block text-teal-300 underline">View this example as JSON</a>
    </section>
  );
}
