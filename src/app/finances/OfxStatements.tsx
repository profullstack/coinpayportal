'use client';

import { useRef, useState, type FormEvent } from 'react';
import type { OfxBatch, OfxDecisions, OfxPreview, OfxReceipt, OfxReviewRow } from '@/lib/finances/ofx-contract';

const route = '/api/finances/ofx';
const control = 'min-w-0 rounded-md border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white';
const button = 'rounded-md border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800 disabled:opacity-50';
const primary = 'rounded-md bg-purple-600 px-4 py-2 text-sm font-semibold text-white hover:bg-purple-500 disabled:opacity-50';

type LedgerAccount = { id: string; name: string; currency: string; effective_kind: string };

function amount(value: string, currency: string) {
  return `${value} ${currency}`;
}

function ReviewRow({ row, choice, onChoice, currency }: {
  row: OfxReviewRow;
  choice?: OfxDecisions[number];
  onChoice: (number: number, choice: OfxDecisions[number]) => void;
  currency: string;
}) {
  return (
    <li className="min-w-0 border-t border-slate-700 py-3">
      <p className="break-words font-medium text-white">{row.payee || 'Unnamed transaction'} · {amount(row.amount, currency)}</p>
      <p className="mt-1 text-sm text-slate-300">{row.date} · {row.state === 'repeated' ? 'Repeated' : row.state === 'new' ? 'New' : 'Review'} · {row.reason}</p>
      {row.candidates.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm text-slate-300">
          {row.candidates.map((candidate) => (
            <li key={candidate.id} className="break-words">
              {candidate.reason} · {candidate.date} · {candidate.payee || 'Unnamed transaction'}
            </li>
          ))}
        </ul>
      )}
      {row.state === 'uncertain' && (
        <label className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          Decision for transaction {row.number}
          <select className={control} value={choice ?? ''} onChange={(event) => {
            const value = event.target.value;
            if (value === 'import' || value === 'skip') onChoice(row.number, value);
          }}>
            <option value="" disabled>Choose an action</option>
            {!row.skipOnly && <option value="import">Import this row</option>}
            <option value="skip">Skip this row</option>
          </select>
        </label>
      )}
    </li>
  );
}

export default function OfxStatements({ accounts, authHeaders, onChange }: {
  accounts: LedgerAccount[];
  authHeaders: (extra?: HeadersInit) => HeadersInit;
  onChange: () => void;
}) {
  const [preview, setPreview] = useState<OfxPreview | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [decisions, setDecisions] = useState<OfxDecisions>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [history, setHistory] = useState<OfxBatch[] | null>(null);
  const [undo, setUndo] = useState<string | null>(null);
  const [activeRows, setActiveRows] = useState<Record<string, number>>({});
  const selectedFile = useRef<HTMLInputElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const ledgerAccounts = accounts.filter((account) => account.effective_kind !== 'investment');
  const unmatched = preview?.accounts.some((account) => (mapping[account.key] ?? 'new') !== (account.accountId ?? 'new'));
  const unresolved = preview?.accounts.some((account) => account.rows.some((row) => row.state === 'uncertain' && !decisions[row.number]));

  function applyPreview(result: OfxPreview) {
    setPreview(result);
    setMapping(Object.fromEntries(result.accounts.map((account) => [account.key, account.accountId ?? 'new'])));
    setDecisions({});
    setActiveRows({});
    requestAnimationFrame(() => previewHeading.current?.focus());
  }

  async function request(url: string, options?: RequestInit) {
    const response = await fetch(url, options);
    const result = await response.json();
    if (!response.ok) {
      if (result.preview) applyPreview(result.preview as OfxPreview);
      throw new Error(result.error?.message ?? (typeof result.error === 'string' ? result.error : 'The statement request failed.'));
    }
    return result;
  }

  function post(data: object) {
    return request(route, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(data) });
  }

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await work();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The statement request failed.');
    } finally {
      setBusy(false);
    }
  }

  function upload(file?: File) {
    if (!file || busy) return;
    return run(async () => {
      setPreview(null);
      if (!/\.(ofx|qfx)$/i.test(file.name) || file.size > 2 * 1024 * 1024) {
        throw new Error('Choose an OFX or QFX file under 2 MiB.');
      }
      const result = await request(`${route}?action=preview`, {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/x-ofx' }), body: file,
      });
      applyPreview(result);
      setStatus('Statement ready for review.');
    });
  }

  async function loadHistory() {
    const result = await request(route, { headers: authHeaders() });
    setHistory(result.batches);
  }

  function save() {
    if (!preview || unmatched || unresolved || preview.warnings.length) return;
    return run(async () => {
      const { id, reviewToken } = preview;
      const result: OfxReceipt = await post({ action: 'commit', id, reviewToken, decisions, confirm: true });
      setPreview(null);
      setStatus(`Saved ${result.added} new, ${result.corrected} corrected and ${result.skipped} skipped or repeated transactions.`);
      onChange();
      await loadHistory();
    });
  }

  function download(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    return run(async () => {
      const query = new URLSearchParams({
        action: 'export', accountId: String(values.get('account')), from: String(values.get('from')), to: String(values.get('to')),
      });
      const response = await fetch(`${route}?${query}`, { headers: authHeaders() });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error?.message ?? 'Could not export the statement.');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'coinpay-statement.ofx';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus('OFX statement downloaded.');
    });
  }

  return (
    <section id="statement-files" aria-labelledby="ofx-heading" className="my-6 space-y-4 rounded-xl border border-slate-700 bg-slate-900 p-4 text-slate-200 sm:p-5">
      <div>
        <h2 id="ofx-heading" className="text-xl font-semibold text-white">Statement files</h2>
        <p className="mt-1 text-sm text-slate-300">Import an OFX or QFX bank or card file, or export a date range as OFX.</p>
      </div>
      <div className="min-w-0 space-y-2 rounded-md border border-dashed border-slate-500 p-3"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          if (event.dataTransfer.files.length > 1) {
            setError('Choose one statement file at a time.');
            return;
          }
          if (selectedFile.current) selectedFile.current.value = '';
          void upload(event.dataTransfer.files[0]);
        }}>
        <label htmlFor="ofx-upload" className="block text-sm font-medium">Choose or drop a statement</label>
        <input id="ofx-upload" ref={selectedFile} type="file" accept=".ofx,.qfx,application/x-ofx,application/x-qfx"
          disabled={busy} className="block w-full text-sm file:mr-3 file:rounded file:border-0 file:bg-slate-700 file:px-3 file:py-2 file:text-white"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            void upload(file);
          }} />
        <p className="text-sm text-slate-400">One file, up to 2 MiB. <a className="underline" href="/finance-sample.ofx" download>Download a sample file</a></p>
      </div>
      {busy && <p role="status" className="text-sm">Working…</p>}
      <p role="status" className={status ? 'text-sm text-emerald-300' : 'sr-only'}>{status}</p>
      {error && <p role="alert" className="break-words text-sm text-red-300">{error}</p>}
      {preview && (
        <div className="space-y-4">
          <h3 ref={previewHeading} tabIndex={-1} className="text-lg font-semibold text-white">Review this statement</h3>
          {preview.warnings.map((warning) => <p key={warning} role="alert" className="text-sm text-amber-200">{warning}</p>)}
          {preview.accounts.map((account) => {
            const uncertain = account.rows.filter((row) => row.state === 'uncertain');
            const others = account.rows.filter((row) => row.state !== 'uncertain');
            const visible = activeRows[account.key] ?? 20;
            const ordered = [...uncertain, ...others];
            return (
              <div key={account.key} className="space-y-3 rounded-lg border border-slate-700 p-3">
                <h4 className="font-semibold text-white">{account.label} · {account.currency}</h4>
                <div className="space-y-1 text-sm">
                  {account.start && account.end && <p>{account.start} through {account.end}</p>}
                  <p>{amount(account.moneyIn, account.currency)} in · {amount(account.moneyOut, account.currency)} out</p>
                  <p>{account.balance !== null ? `Closing balance ${amount(account.balance, account.currency)} on ${account.balanceDate}` : 'No closing balance supplied.'}</p>
                  {account.balanceNote && <p className="text-amber-200">{account.balanceNote}</p>}
                  <p>{account.newCount} new · {account.repeatedCount} repeated · {account.uncertainCount} to review</p>
                </div>
                <label className="flex flex-wrap items-center gap-2 text-sm">
                  Ledger account
                  <select className={control + ' max-w-full'} value={mapping[account.key] ?? 'new'} disabled={busy || account.matched}
                    onChange={(event) => setMapping({ ...mapping, [account.key]: event.target.value })}>
                    <option value="new">Create a file-only account</option>
                    {ledgerAccounts.filter((ledger) => ledger.currency === account.currency).map((ledger) => (
                      <option key={ledger.id} value={ledger.id}>{ledger.name}</option>
                    ))}
                    {account.accountId && !ledgerAccounts.some((ledger) => ledger.id === account.accountId) &&
                      <option value={account.accountId}>Previously matched account</option>}
                  </select>
                </label>
                {ordered.length > 0 && <details open={uncertain.length ? true : undefined}>
                  <summary className="cursor-pointer py-2 text-sm font-medium">Transactions and match reasons</summary>
                  <ul>{ordered.slice(0, visible).map((row) => (
                    <ReviewRow key={row.number} row={row} currency={account.currency} choice={decisions[row.number]}
                      onChoice={(number, choice) => setDecisions({ ...decisions, [number]: choice })} />
                  ))}</ul>
                  {visible < ordered.length && <button type="button" className={button}
                    onClick={() => setActiveRows({ ...activeRows, [account.key]: visible + 20 })}>Show 20 more transactions</button>}
                </details>}
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            {unmatched && <button type="button" className={button} disabled={busy}
              onClick={() => void run(async () => applyPreview(await post({
                action: 'map', id: preview.id, reviewToken: preview.reviewToken, mapping,
              })))}>Check matches</button>}
            <button type="button" className={primary} disabled={busy || unmatched || unresolved || preview.warnings.length > 0}
              onClick={() => void save()}>Confirm and save</button>
            <button type="button" className={button} disabled={busy} onClick={() => setPreview(null)}>Cancel preview</button>
          </div>
        </div>
      )}
      <details>
        <summary className="cursor-pointer py-2 text-sm font-medium text-white">Export OFX</summary>
        <form onSubmit={download} className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4 lg:items-end">
          <label className="flex min-w-0 flex-col gap-1 text-sm">Account
            <select name="account" className={control} required defaultValue="">
              <option value="" disabled>Choose an account</option>
              {ledgerAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-sm">From (inclusive)<input className={control} required name="from" type="date" /></label>
          <label className="flex min-w-0 flex-col gap-1 text-sm">Through (inclusive)<input className={control} required name="to" type="date" /></label>
          <button className={button} disabled={busy || ledgerAccounts.length === 0}>Download OFX</button>
        </form>
      </details>
      {history === null
        ? <button type="button" className={button} disabled={busy} onClick={() => void run(loadHistory)}>Recent imports</button>
        : <div className="space-y-2">
          <h3 className="font-medium text-white">Recent imports</h3>
          {history.length === 0 && <p className="text-sm">No statement files have been saved.</p>}
          {history.map((batch) => (
            <div key={batch.id} className="flex flex-wrap items-center gap-2 border-t border-slate-700 pt-2 text-sm">
              <span>{new Date(batch.committedAt).toLocaleString()} · {batch.added} new · {batch.corrected} corrected</span>
              {batch.undoneAt ? <span>Undone</span> : undo === batch.id
                ? <>
                  <button type="button" className={primary} disabled={busy} onClick={() => void run(async () => {
                    const result = await post({ action: 'undo', id: batch.id, confirm: true });
                    setUndo(null);
                    setStatus(`Undid ${result.undone} transactions. Kept ${result.retained} changed or linked entries.`);
                    onChange();
                    await loadHistory();
                  })}>Confirm undo</button>
                  <button type="button" className={button} onClick={() => setUndo(null)}>Cancel</button>
                </>
                : <button type="button" className={button} disabled={busy} onClick={() => setUndo(batch.id)}>Undo import</button>}
            </div>
          ))}
        </div>}
    </section>
  );
}
