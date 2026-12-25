import 'server-only';
import { getSupabaseAdmin } from '../supabase/server';
import { isProviderEnabled } from './provider';

/**
 * Move a bank from a switched-off provider's accounts to the live feed's.
 *
 * With Plaid off, a bank it used to supply keeps its last balance on screen.
 * SimpleFIN's copy of the same bank may be hidden from when Plaid was the
 * fresher one. Once SimpleFIN reports newer balances for that bank, its
 * accounts are shown and the frozen ones hidden, so totals neither go stale
 * nor count the bank twice. Hidden accounts keep their transactions, and books
 * still count them.
 *
 * Runs once per bank by construction: it needs a visible account on the
 * switched-off provider, and hides those. An account hidden by hand later
 * stays hidden.
 */

export interface HandoffAccount {
  id: string;
  connection_id: string;
  org_name: string | null;
  name: string;
  is_hidden: boolean;
  balance_date: string | null;
}

const orgKey = (name: string | null) => (name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const at = (date: string | null) => (date ? Date.parse(date) : NaN);

/** Which accounts to show and hide. Pure, so the rule can be tested on its own. */
export function planHandoff(live: HandoffAccount[], frozen: HandoffAccount[]): { show: string[]; hide: string[] } {
  const show: string[] = [];
  const hide: string[] = [];
  const visible = frozen.filter((a) => !a.is_hidden && orgKey(a.org_name));
  for (const org of new Set(visible.map((a) => orgKey(a.org_name)))) {
    const old = visible.filter((a) => orgKey(a.org_name) === org);
    const lastFrozen = Math.max(...old.map((a) => at(a.balance_date) || 0));
    const fresh = live.filter((a) => orgKey(a.org_name) === org && at(a.balance_date) > lastFrozen);
    // The live feed must cover at least as many accounts, or one would vanish.
    if (fresh.length < old.length) continue;
    show.push(...fresh.filter((a) => a.is_hidden).map((a) => a.id));
    hide.push(...old.map((a) => a.id));
  }
  return { show, hide };
}

/** "Free Checking-002" and "Free Checking (0849)" are the same account at two providers. */
const baseName = (name: string) => name.toLowerCase().replace(/[\s-]*\(?[x*\d]+\)?\s*$/, '').trim();

/**
 * Move a goal's links from the frozen accounts to the live ones. Accounts pair
 * up by bank and name. Where several share a name the goal must link all of
 * them; otherwise which one it meant is a guess, and the old link stays.
 */
export function relinkGoal(linked: string[], frozen: HandoffAccount[], live: HandoffAccount[], hide: string[]): string[] {
  const key = (a: HandoffAccount) => `${orgKey(a.org_name)}|${baseName(a.name)}`;
  const moving = frozen.filter((a) => hide.includes(a.id));
  const next = new Set(linked);
  for (const k of new Set(moving.filter((a) => next.has(a.id)).map(key))) {
    const from = moving.filter((a) => key(a) === k);
    const to = live.filter((a) => key(a) === k && !a.is_hidden);
    if (to.length !== from.length || !from.every((a) => next.has(a.id))) continue;
    for (const a of from) next.delete(a.id);
    for (const a of to) next.add(a.id);
  }
  return [...next];
}

export async function handoffFromDisabledProviders(connectionId: string, merchantId: string): Promise<{ shown: number; hidden: number }> {
  const none = { shown: 0, hidden: 0 };
  const supabase = getSupabaseAdmin();
  const { data: connections, error } = await supabase.from('finance_connections').select('id, provider').eq('merchant_id', merchantId);
  if (error) throw new Error(`Could not read connections: ${error.message}`);
  const off = (connections ?? []).filter((c) => !isProviderEnabled(c.provider as string)).map((c) => c.id as string);
  if (off.length === 0 || off.includes(connectionId)) return none;

  const { data: accounts, error: accountsError } = await supabase
    .from('finance_accounts')
    .select('id, connection_id, org_name, name, is_hidden, balance_date')
    .in('connection_id', [connectionId, ...off]);
  if (accountsError) throw new Error(`Could not read accounts: ${accountsError.message}`);
  const rows = (accounts ?? []) as HandoffAccount[];
  const live = rows.filter((a) => a.connection_id === connectionId);
  const frozen = rows.filter((a) => a.connection_id !== connectionId);
  const plan = planHandoff(live, frozen);
  if (plan.hide.length === 0) return none;

  // Goals first: hiding the frozen accounts is what marks the bank as done, so
  // a failure here is retried on the next sync.
  const shownLive = live.map((a) => (plan.show.includes(a.id) ? { ...a, is_hidden: false } : a));
  const { data: goals, error: goalsError } = await supabase.from('finance_goals').select('id, linked_account_ids').eq('merchant_id', merchantId);
  if (goalsError) throw new Error(`Could not read goals: ${goalsError.message}`);
  for (const goal of goals ?? []) {
    const linked = (goal.linked_account_ids as string[] | null) ?? [];
    const next = relinkGoal(linked, frozen, shownLive, plan.hide);
    if (next.join() === linked.join()) continue;
    const { error: goalError } = await supabase.from('finance_goals').update({ linked_account_ids: next }).eq('id', goal.id as string).eq('merchant_id', merchantId);
    if (goalError) throw new Error(`Could not move a goal to the live feed: ${goalError.message}`);
  }
  // Show first: if the second write fails the bank is briefly doubled, never missing.
  for (const [ids, hidden] of [[plan.show, false], [plan.hide, true]] as const) {
    if (ids.length === 0) continue;
    const { error: updateError } = await supabase.from('finance_accounts').update({ is_hidden: hidden }).in('id', ids);
    if (updateError) throw new Error(`Could not switch accounts to the live feed: ${updateError.message}`);
  }
  return { shown: plan.show.length, hidden: plan.hide.length };
}
