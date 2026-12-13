import type { Metadata } from 'next';
import Link from 'next/link';

const title = 'CoinPay Finance | Bank accounts, cards and spending';
const description = 'See balances and spending across bank accounts and credit cards. Explore a sample month, then import a statement or connect a supported bank feed.';
const url = 'https://coinpayportal.com/finance';

export const metadata: Metadata = {
  title, description,
  alternates: { canonical: url },
  openGraph: { title, description, url, type: 'website' },
  twitter: { card: 'summary', title, description },
};

const groups: { label: string; items: [string, number][] }[] = [
  { label: 'Housing', items: [['Rent', 1650]] },
  { label: 'Food', items: [['Groceries', 380], ['Dining out', 170]] },
  { label: 'Transport', items: [['Train pass', 125], ['Fuel', 75]] },
  { label: 'Subscriptions', items: [['Software', 65], ['Streaming', 35]] },
];
const income = 4200;
const totals = groups.map(group => group.items.reduce<number>((sum, item) => sum + item[1], 0));
const spending = totals.reduce((sum, amount) => sum + amount, 0);
const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 0,
});

export default function FinancePage() {
  return (
    <div className="bg-slate-950 text-white">
      <div className="mx-auto max-w-6xl px-5 py-14 sm:py-24">
        <section className="grid items-center gap-12 lg:grid-cols-2">
          <div>
            <p className="mb-5 font-semibold tracking-widest text-emerald-300">COINPAY FINANCE</p>
            <h1 className="text-5xl font-bold tracking-tight sm:text-6xl">Where did your money go this month?</h1>
            <p className="mt-6 max-w-lg text-lg leading-8 text-slate-300">
              See your bank accounts and credit cards together. Check what came in,
              what went out and which purchases added up.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-5">
              <Link href="/finances" className="rounded-full bg-emerald-300 px-6 py-3 font-semibold text-slate-950 hover:bg-emerald-200">Open Finance →</Link>
              <a className="underline underline-offset-4" href="#sample">Explore a sample month</a>
            </div>
            <p className="mt-5 text-sm text-slate-400">Read-only bank access through SimpleFIN Bridge, a separate paid service. The sample needs no login.</p>
          </div>
          <section id="sample" aria-label="Sample monthly spending" className="scroll-mt-24 rounded-3xl border border-white/15 bg-slate-900 p-5 shadow-xl sm:p-8">
            <div className="flex items-center justify-between text-sm text-slate-300">
              <h2>October · Sample data</h2><span>USD</span>
            </div>
            <p className="mt-7 text-4xl font-semibold tracking-tight text-emerald-300">{dollars.format(income - spending)} left</p>
            <p className="mt-2 text-slate-300">{dollars.format(income)} in − {dollars.format(spending)} out</p>
            <div className="my-6 flex h-3 overflow-hidden rounded-full bg-emerald-300" aria-hidden="true">
              <div className="bg-violet-400" style={{ width: (100 * spending / income) + '%' }} />
            </div>
            <p className="mb-2 text-sm text-slate-400">Select a category to see the purchases.</p>
            {groups.map(({ label, items }, i) => (
              <details key={label} className="group border-t border-white/10">
                <summary className="flex cursor-pointer list-none items-center justify-between py-4 hover:text-emerald-300">
                  <span><span aria-hidden="true" className="mr-3 inline-block text-violet-300 group-open:rotate-90">›</span>{label}</span>
                  <span className="tabular-nums">{dollars.format(totals[i])}</span>
                </summary>
                <ul className="space-y-2 pb-4 pl-5 text-sm text-slate-300">
                  {items.map(([name, amount]) => <li className="flex justify-between" key={name}><span>{name}</span><span>{dollars.format(amount)}</span></li>)}
                </ul>
              </details>
            ))}
            <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2 border-t border-white/10 pt-4 text-sm">
              <a href="/finance-sample.ofx" download className="text-emerald-300 underline">Download sample OFX</a>
              <a href="/finance/open" className="text-emerald-300 underline">Open Statement files</a>
            </div>
          </section>
        </section>
        <section className="mt-20 border-t border-white/15 pt-12">
          <h2 className="text-3xl font-semibold">Your first monthly review</h2>
          <ol className="mt-8 grid gap-8 md:grid-cols-3">
            {[
              ['01', 'Choose your accounts', 'Sign in to CoinPay. Connect supported accounts through SimpleFIN Bridge using a setup token. Finance cannot move money.'],
              ['02', 'Sync when ready', 'Select Sync now to bring in balances and recent transactions. Check the balance date on each account.'],
              ['03', 'Follow the spending', 'Pick a time window, review spending by category and look up individual charges in the transaction list.'],
            ].map(([step, heading, body]) => (
              <li key={step}>
                <span className="text-emerald-300">{step}</span>
                <h3 className="my-2 text-xl font-semibold">{heading}</h3>
                <p className="leading-7 text-slate-300">{body}</p>
              </li>
            ))}
          </ol>
        </section>
        <section className="mt-14 rounded-3xl bg-violet-950/50 p-7 sm:p-10">
          <p className="text-sm font-semibold uppercase tracking-widest text-violet-300">OFX and QFX statement files</p>
          <h2 className="mt-3 text-3xl font-semibold">Prefer downloading statements?</h2>
          <p className="my-5 max-w-2xl leading-7 text-slate-300">
            Import a bank or card statement in the signed-in ledger. Review possible matches before saving and undo a batch from Recent imports. Export a date range as OFX for GnuCash or KMyMoney.
          </p>
          <Link className="underline underline-offset-4" href="/finance/import-guide">Statement migration walkthrough →</Link>
        </section>
      </div>
    </div>
  );
}
