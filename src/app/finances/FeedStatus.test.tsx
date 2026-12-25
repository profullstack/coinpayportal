import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import FeedStatus, { describeSync, type FeedConnection } from './FeedStatus';

const feed = (over: Partial<FeedConnection>): FeedConnection => ({
  id: 's', provider: 'simplefin', label: 'SimpleFIN (from environment)', lifecycle_state: 'active', provider_enabled: true,
  last_synced_at: new Date().toISOString(), last_sync_status: 'ok', last_sync_error: null, last_sync_accounts: 41, ...over,
});
const plaid = feed({ id: 'p', provider: 'plaid', label: 'DCU', last_sync_status: 'error', last_sync_error: 'Free usage exhausted' });

describe('bank feed status', () => {
  it('shows a SimpleFIN success beside a Plaid failure', () => {
    const html = renderToStaticMarkup(<FeedStatus connections={[feed({}), plaid]} />);
    expect(html).toContain('sync OK');
    expect(html).toContain('Plaid (DCU)');
    expect(html).toContain('latest sync failed: Free usage exhausted');
  });

  it('says a switched-off provider is off instead of repeating its old error', () => {
    const html = renderToStaticMarkup(<FeedStatus connections={[feed({}), { ...plaid, provider_enabled: false }]} />);
    expect(html).toContain('syncing is turned off');
    expect(html).not.toContain('Free usage exhausted');
  });

  it('lists which banks need attention', () => {
    const html = renderToStaticMarkup(<FeedStatus connections={[feed({ last_sync_status: 'partial', last_sync_error: 'Bank A: auth; Bank B: auth' })]} />);
    expect(html).toContain('<li>Bank A: auth</li><li>Bank B: auth</li>');
  });

  it('reports Sync now per feed', () => {
    const out = describeSync(
      { results: [{ connectionId: 's', accounts: 41, transactionsNew: 3, status: 'ok' }], failures: [{ provider: 'plaid', label: 'DCU', error: 'nope' }] },
      [feed({}), plaid],
    );
    expect(out).toEqual({ notice: 'SimpleFIN synced: 41 accounts · 3 new transactions', error: 'Plaid (DCU) sync failed: nope' });
  });
});
