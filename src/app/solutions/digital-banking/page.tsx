import type { Metadata } from 'next';
import { MemberPreview } from './MemberPreview';

const path = '/solutions/digital-banking';
const title = 'CoinPay Digital Banking | Open-source member portals';
const description = 'Explore a white-label account portal for banks, credit unions and crypto holders. Try the read-only demo or run the open-source backend locally.';
export const metadata: Metadata = {
  title, description, alternates: { canonical: path },
  openGraph: { title, description, url: path, type: 'website' },
};

export default function DigitalBankingPage() {
  return (
    <article className="mx-auto max-w-5xl space-y-12 px-5 py-14 text-slate-100">
      <header className="max-w-3xl">
        <p className="font-semibold text-teal-300">CoinPay Digital Banking · Developer preview</p>
        <h1 className="mt-3 text-4xl font-bold tracking-tight sm:text-5xl">Your member portal for bank accounts and crypto holdings</h1>
        <p className="mt-5 text-lg leading-relaxed text-slate-300">
          Give members one place to check deposit balances, recent activity and watch-only wallets under your brand.
          Your institution keeps its core ledger. Wallet holders keep their keys.
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-5">
          <a href="#preview" className="rounded-lg bg-teal-300 px-5 py-3 font-semibold text-slate-950">Explore the demo</a>
          <a href="mailto:support@coinpayportal.com?subject=Digital%20Banking%20pilot" className="text-teal-300 underline">Discuss a pilot</a>
        </div>
      </header>
      <MemberPreview />
      <section className="grid gap-8 sm:grid-cols-2" aria-label="Implementation options">
        <div>
          <h2 className="text-xl font-semibold">Run the open-source backend</h2>
          <p className="my-3 leading-relaxed text-slate-300">The MIT-licensed starter serves one member snapshot from a local JSON file. It runs without a bank connection, wallet credentials or a CoinPay subscription.</p>
          <a href="https://github.com/profullstack/coinpayportal/tree/master/scripts/digital-banking" className="text-teal-300 underline">Get the starter and setup guide</a>
        </div>
        <div>
          <h2 className="text-xl font-semibold">Pilot with your institution</h2>
          <p className="my-3 leading-relaxed text-slate-300">Start with your branding and an approved, de-identified export. Live core connections, member sign-in and managed hosting are proposed pilot work. The preview cannot move money, open accounts or sign transactions.</p>
        </div>
      </section>
    </article>
  );
}
