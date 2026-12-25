import Link from 'next/link';
import { formatRelative } from '@/lib/finances/format';

export type FeedConnection = {
  id: string;
  provider: string;
  label: string | null;
  lifecycle_state?: string;
  /** False when this deployment has switched the provider off. */
  provider_enabled?: boolean;
  last_synced_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
  last_sync_accounts: number | null;
};

const PROVIDER_NAME: Record<string, string> = { simplefin: 'SimpleFIN', plaid: 'Plaid' };

export function providerName(provider: string): string {
  return PROVIDER_NAME[provider] ?? provider;
}

/** Name a feed: SimpleFIN covers many banks, a Plaid connection is one bank. */
export function feedName(c: { provider: string; label: string | null }): string {
  return c.provider === 'plaid' && c.label ? `Plaid (${c.label})` : providerName(c.provider);
}

export type SyncResponse = {
  results?: { connectionId: string; accounts: number; transactionsNew: number; status: string }[];
  failures?: { provider: string; label: string | null; error: string }[];
};

/** What "Sync now" did, feed by feed: successes and failures kept apart. */
export function describeSync(data: SyncResponse, connections: FeedConnection[]): { notice: string | null; error: string | null } {
  const notice = (data.results ?? []).map((r) => {
    const c = connections.find((item) => item.id === r.connectionId);
    return `${c ? feedName(c) : 'Bank feed'} synced: ${r.accounts} account${r.accounts === 1 ? '' : 's'} · ${r.transactionsNew} new transaction${
      r.transactionsNew === 1 ? '' : 's'
    }${r.status === 'partial' ? ' · some banks need attention, see below' : ''}`;
  });
  const error = (data.failures ?? []).map((f) => `${feedName(f)} sync failed: ${f.error}`);
  return { notice: notice.join('\n') || null, error: error.join('\n') || null };
}

/** One status line per bank feed, so one feed's failure cannot stand in for another's. */
export default function FeedStatus({ connections }: { connections: FeedConnection[] }) {
  const feeds = connections.filter((c) => c.provider !== 'ofx' && c.lifecycle_state !== 'disconnected');
  if (feeds.length === 0) return null;
  return (
    <ul className="mb-6 space-y-1 text-xs text-gray-500" aria-label="Bank feed status">
      {feeds.map((c) => {
        const last = c.last_synced_at ? `last synced ${formatRelative(c.last_synced_at)}` : 'not synced yet';
        if (c.provider_enabled === false) {
          return (
            <li key={c.id}>
              <span className="text-gray-300">{feedName(c)}</span>: syncing is turned off. Imported history is kept.
            </li>
          );
        }
        return (
          <li key={c.id}>
            <span className="text-gray-300">{feedName(c)}</span>: {last}
            {c.last_sync_status === 'ok' && <span className="text-emerald-400"> · sync OK</span>}
            {c.last_sync_status === 'partial' && (
              <>
                <span className="text-emerald-400"> · sync OK</span>
                <span className="text-amber-400"> · some banks need attention</span>
                {c.last_sync_error && (
                  <details className="mt-1 text-amber-300">
                    <summary className="cursor-pointer">Which banks</summary>
                    <ul className="mt-1 list-disc space-y-1 pl-5">
                      {c.last_sync_error.split('; ').map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                    {c.provider === 'simplefin' && (
                      <a
                        href="https://beta-bridge.simplefin.org/"
                        target="_blank"
                        rel="noreferrer noopener"
                        className="mt-1 inline-block underline"
                      >
                        Reconnect them at SimpleFIN Bridge
                      </a>
                    )}
                  </details>
                )}
              </>
            )}
            {c.last_sync_status === 'error' && <span className="text-red-400"> · latest sync failed: {c.last_sync_error}</span>}
            {c.last_sync_status === 'locked' && (
              <span className="text-amber-400">
                {' '}· sync paused: your bank credentials are sealed.{' '}
                <Link href="/dashboard/vault" className="underline">
                  Unlock your secrets vault
                </Link>{' '}
                to resume.
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
