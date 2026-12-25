'use client';

import { useState } from 'react';
import Link from 'next/link';
import { bytesToBase64, unwrapDek, wipe, type VaultRecord } from '@/lib/vault/sealed-vault';

const TTL_OPTIONS = [
  { hours: 8, label: '8 hours' },
  { hours: 24, label: '1 day' },
  { hours: 72, label: '3 days' },
  { hours: 168, label: '7 days (max)' },
];
/** Remembers the chosen duration only; nothing secret is stored. */
const TTL_KEY = 'finances_unlock_hours';

function savedTtl(): number {
  const n = typeof window === 'undefined' ? NaN : Number(localStorage.getItem(TTL_KEY));
  return TTL_OPTIONS.some((o) => o.hours === n) ? n : 8;
}

/**
 * Unlock the secrets vault without leaving /finances, then sync.
 * The passphrase is used here in the browser and never sent.
 */
export default function VaultUnlock({ authHeaders, onUnlocked }: { authHeaders: (extra?: HeadersInit) => HeadersInit; onUnlocked: () => Promise<void> }) {
  const [passphrase, setPassphrase] = useState('');
  const [hours, setHours] = useState(savedTtl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passphrase || busy) return;
    setBusy(true);
    setError(null);
    let dek: Uint8Array | null = null;
    try {
      const res = await fetch('/api/vault', { headers: authHeaders() });
      const vault = (await res.json()) as { record: VaultRecord | null; subject_id: string; error?: string };
      if (!res.ok || !vault.record) throw new Error(vault.error || 'Set up your secrets vault first.');
      dek = await unwrapDek(vault.record, passphrase, 'merchant', vault.subject_id);
      const done = await fetch('/api/vault/unlock', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ data_key: bytesToBase64(dek), ttl_hours: hours }),
      });
      if (!done.ok) throw new Error((await done.json().catch(() => null))?.error || 'Unlock failed');
      localStorage.setItem(TTL_KEY, String(hours));
      setPassphrase('');
      await onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unlock failed');
    } finally {
      wipe(dek);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={unlock} className="mb-6 rounded border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
      <p className="mb-2">Bank syncing is paused because your secrets vault is locked. Unlock it to sync now.</p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          autoComplete="current-password"
          aria-label="Vault passphrase"
          placeholder="Vault passphrase"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          className="min-w-48 flex-1 rounded border border-slate-600 bg-slate-950 px-3 py-2 text-white placeholder:text-gray-500"
        />
        <select
          aria-label="Stay unlocked for"
          value={hours}
          onChange={(e) => setHours(Number(e.target.value))}
          className="rounded border border-slate-600 bg-slate-950 px-2 py-2 text-white"
        >
          {TTL_OPTIONS.map((o) => (
            <option key={o.hours} value={o.hours}>
              {o.label}
            </option>
          ))}
        </select>
        <button type="submit" disabled={busy || !passphrase} className="rounded bg-purple-600 px-4 py-2 font-medium text-white hover:bg-purple-500 disabled:opacity-50">
          {busy ? 'Unlocking…' : 'Unlock and sync'}
        </button>
        <Link href="/dashboard/vault" className="underline">
          Forgot it?
        </Link>
      </div>
      {error && <p className="mt-2 text-red-300">{error}</p>}
    </form>
  );
}
