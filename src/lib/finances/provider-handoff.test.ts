import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
vi.mock('../supabase/server', () => ({ getSupabaseAdmin: () => ({}) }));
const { planHandoff, relinkGoal } = await import('./provider-handoff');

const acct = (id: string, balance_date: string | null, is_hidden: boolean, org_name = 'Digital Federal Credit Union') => ({ id, connection_id: 'c', org_name, name: id, is_hidden, balance_date });
const frozen = [acct('p1', '2026-10-25T12:00:00Z', false), acct('p2', '2026-10-25T12:00:00Z', false)];

describe('relinkGoal', () => {
  const named = (id: string, name: string) => ({ ...acct(id, null, false), name });
  const old = [named('p1', 'Free Checking-002'), named('p2', 'Primary Savings-001'), named('p3', 'Primary Savings-001')];
  const now = [named('s1', 'Free Checking (0849)'), named('s2', 'Primary Savings (3444)'), named('s3', 'Primary Savings (6266)')];
  const hide = ['p1', 'p2', 'p3'];
  it('pairs accounts by name and keeps unrelated links', () => {
    expect(relinkGoal(['other', 'p1', 'p2', 'p3'], old, now, hide)).toEqual(['other', 's1', 's2', 's3']);
  });
  it('does not guess between two accounts with one name', () => {
    expect(relinkGoal(['p2'], old, now, hide)).toEqual(['p2']);
  });
});

describe('planHandoff', () => {
  it('leaves everything alone while the live feed is older', () => {
    expect(planHandoff([acct('s1', '2026-08-24T00:00:00Z', true), acct('s2', null, true)], frozen)).toEqual({ show: [], hide: [] });
  });
  it('switches the bank over once the live feed is newer', () => {
    expect(planHandoff([acct('s1', '2026-12-26T00:00:00Z', true), acct('s2', '2026-12-26T00:00:00Z', false)], frozen)).toEqual({ show: ['s1'], hide: ['p1', 'p2'] });
  });
  it('waits until every account is covered, and only matches the same bank', () => {
    expect(planHandoff([acct('s1', '2026-12-26T00:00:00Z', true), acct('x', '2026-12-26T00:00:00Z', true, 'Chase')], frozen)).toEqual({ show: [], hide: [] });
  });
  it('does not undo a later manual hide', () => {
    expect(planHandoff([acct('s1', '2026-12-26T00:00:00Z', true)], frozen.map((a) => ({ ...a, is_hidden: true })))).toEqual({ show: [], hide: [] });
  });
});
