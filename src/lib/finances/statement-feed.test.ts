import { beforeEach, afterEach, it, expect, vi } from 'vitest';
type Row = Record<string, string | boolean | null>;
const h = vi.hoisted(() => ({
  db: vi.fn(),
  list: vi.fn(),
  download: vi.fn(),
  refresh: vi.fn(),
  save: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('../supabase/server', () => ({ getSupabaseAdmin: () => ({ from: h.db }) }));
vi.mock('./provider', () => ({ isPlaidEnabled: () => true }));
vi.mock('./sync', () => ({
  getConnection: () => ({ provider: 'plaid', is_active: true }),
  getConnectionCredential: () => ({ credential: 'item' }),
}));
vi.mock('./plaid', () => ({
  listPlaidStatements: h.list,
  downloadPlaidStatement: h.download,
  refreshPlaidStatements: h.refresh,
  PlaidError: class extends Error {},
  StatementSizeLimitError: class extends Error {},
}));
vi.mock('./statements', () => ({
  importStatement: h.save,
  maxStatementBytes: () => 1000,
  StatementError: class extends Error {},
}));
vi.mock('../vault/vault-service', () => ({ isVaultError: () => false }));
import { pollOneStatementFeed, initialRange, nextRange } from './statement-feed';
const feeds = 'finance_plaid_statement_feeds',
  receipts = 'finance_plaid_statement_receipts';
let db: Record<string, Row[]>;
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers().setSystemTime(new Date('2026-12-04T08:00:00Z'));
  vi.stubEnv('FINANCES_PLAID_STATEMENTS_ENABLED', 'true');
  db = {
    [feeds]: [
      {
        connection_id: 'link',
        merchant_id: 'owner',
        consent_at: '2026-12-01',
        next_check: '2026-12-01',
        refreshed_through: '2026-12-01',
        refresh_uncertain: false,
      },
    ],
    finance_accounts: [
      { id: 'local', external_id: 'plaid-checking', connection_id: 'link' },
      { id: 'decoy', external_id: 'plaid-checking', connection_id: 'elsewhere' },
    ],
    [receipts]: [],
  };
  h.db.mockImplementation((table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let patch: Row | null = null;
    const run = () => {
      const rows = db[table].filter((r) => filters.every((f) => f(r)));
      if (patch) rows.forEach((r) => Object.assign(r, patch));
      return rows.map((r) => ({ ...r }));
    };
    const q = {
      select: () => q,
      eq: (k: string, v: string) => {
        filters.push((r) => r[k] === v);
        return q;
      },
      lte: (k: string, v: string) => {
        filters.push((r) => String(r[k]) <= v);
        return q;
      },
      update: (v: Row) => {
        patch = v;
        return q;
      },
      order: () => q,
      limit: () => q,
      maybeSingle: () => ({ data: run()[0] ?? null, error: null }),
      upsert: (row: Row) => {
        db[table].push(row);
        return { error: null };
      },
      then: (res: (v: unknown) => void) => res({ data: run(), error: null }),
    };
    return q;
  });
  const doc = { statement_id: 'issuer-pdf', month: 11, year: 2026 };
  h.list.mockResolvedValue({
    institution_name: 'Example',
    accounts: [
      { account_id: 'plaid-checking', account_type: 'depository', statements: [doc] },
      {
        account_id: 'decoy',
        account_type: 'credit',
        statements: [{ ...doc, statement_id: 'card' }],
      },
    ],
  });
  h.download.mockResolvedValue(Buffer.from('fake'));
  h.save.mockResolvedValue({ statement: { id: 'pdf' } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
it('limits backfill and requests disjoint monthly refresh ranges', () => {
  expect(initialRange()).toEqual({ from: '2024-12-04', through: '2026-12-04' });
  expect(nextRange('2026-12-01')).toBeNull();
  expect(nextRange('2026-10-31')).toEqual({ from: '2026-11-01', through: '2026-12-01' });
});
it('files only exact depository account matches and skips a previously filed or removed PDF', async () => {
  await pollOneStatementFeed();
  expect(h.save).toHaveBeenCalledWith(
    expect.objectContaining({
      merchantId: 'owner',
      accountId: 'local',
      provenance: 'plaid_issuer',
      period: '2026-11',
    })
  );
  expect(db[receipts]).toHaveLength(1);
  db[receipts][0].statement_id = null;
  db[feeds][0].next_check = '2026-12-01';
  await pollOneStatementFeed();
  expect(h.download).toHaveBeenCalledTimes(1);
  expect(h.refresh).not.toHaveBeenCalled();
});
it('does not import if the owner revokes during download', async () => {
  h.download.mockImplementation(async () => {
    db[feeds] = [];
    return Buffer.from('fake');
  });
  await pollOneStatementFeed();
  expect(h.save).not.toHaveBeenCalled();
  expect(db[receipts]).toHaveLength(0);
});
it('does not replay a billed request after an ambiguous timeout', async () => {
  db[feeds][0].refreshed_through = '2026-09-01';
  h.refresh.mockRejectedValue(Error('timeout'));
  await pollOneStatementFeed();
  expect(db[feeds][0].refresh_uncertain).toBe(true);
  db[feeds][0].next_check = '2026-12-01';
  await pollOneStatementFeed();
  expect(h.refresh).toHaveBeenCalledTimes(1);
});

it('does not guess if two local accounts map to the same provider identifier', async () => {
  db.finance_accounts.push({ id: 'second', external_id: 'plaid-checking', connection_id: 'link' });
  await pollOneStatementFeed();
  expect(h.download).not.toHaveBeenCalled();
  expect(db[feeds][0].status).toBe('sync_accounts');
});
