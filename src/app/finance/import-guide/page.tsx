import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Move bank and card statements to CoinPay Finance',
  description: 'Walk through an OFX or QFX statement with sample data.',
};

export default function FinanceImportGuide() {
  return (
    <main className="mx-auto max-w-3xl space-y-7 px-5 py-12 text-slate-200">
      <Link href="/finance" className="text-sm text-emerald-300 underline">CoinPay Finance</Link>
      <h1 className="text-4xl font-semibold text-white">Move bank and card statements to CoinPay</h1>
      <p>Use the sample to try the workflow with fictional transactions. For your own data, download an OFX or QFX statement from your bank or card issuer.</p>
      <ol className="list-decimal space-y-4 pl-6">
        <li><a href="/finance-sample.ofx" download className="text-emerald-300 underline">Download the sample statement</a> and open <a href="/finance/open" className="text-emerald-300 underline">Statement files in Finance</a>.</li>
        <li>Choose the file. Check the account suffix, currency, period, money in and out, and closing balance.</li>
        <li>Create a file-only account or pick a ledger account in the same currency. For an existing account, select Check matches, then decide which possible repeats or corrections to keep.</li>
        <li>Select Confirm and save. In the ledger, search by merchant, or open Books to review categories and set rules. The Reports section can create a calendar-month report.</li>
        <li>If you need to reverse an import, open Recent imports and confirm undo. Changes you made after the import stay in the ledger.</li>
        <li>To move data out, choose Export OFX, select one account and enter the inclusive date range. Keep your original bank statements as a record of their reported balances.</li>
      </ol>
    </main>
  );
}
