/**
 * Reading and writing agent wallets.
 *
 * The decision itself lives in ./limits, which is pure. This file is the part
 * that talks to the database, kept separate so the rule that stops someone's
 * money can be read and tested without a Supabase client in the way.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentLimits, AgentSpending, AgentStatus } from './limits';

export interface AgentWallet {
  id: string;
  businessId: string;
  name: string;
  address: string;
  network: string;
  status: AgentStatus;
  limits: AgentLimits;
  createdAt: string;
  updatedAt: string;
}

interface AgentWalletRow {
  id: string;
  business_id: string;
  name: string;
  address: string;
  network?: string;
  status: AgentStatus;
  per_payment_limit_usd: string | number | null;
  hourly_limit_usd?: string | number | null;
  daily_limit_usd: string | number | null;
  weekly_limit_usd?: string | number | null;
  monthly_limit_usd?: string | number | null;
  quarterly_limit_usd?: string | number | null;
  yearly_limit_usd?: string | number | null;
  total_limit_usd: string | number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Postgres `numeric` arrives as a string from PostgREST, because a numeric can
 * hold values a double cannot. These are dollar limits well inside a double's
 * range, so parsing is safe here, but it has to be done explicitly rather than
 * left to a comparison between a string and a number.
 */
const toNumber = (value: string | number | null | undefined): number | null => {
  if (value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const rowToAgent = (row: AgentWalletRow): AgentWallet => ({
  id: row.id,
  businessId: row.business_id,
  name: row.name,
  address: row.address,
  network: row.network ?? 'evm',
  status: row.status,
  limits: {
    perPaymentUsd: toNumber(row.per_payment_limit_usd),
    hourlyUsd: toNumber(row.hourly_limit_usd),
    dailyUsd: toNumber(row.daily_limit_usd),
    weeklyUsd: toNumber(row.weekly_limit_usd),
    monthlyUsd: toNumber(row.monthly_limit_usd),
    quarterlyUsd: toNumber(row.quarterly_limit_usd),
    yearlyUsd: toNumber(row.yearly_limit_usd),
    totalUsd: toNumber(row.total_limit_usd),
  },
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * EVM addresses are case-insensitive and arrive in mixed checksum case. Every
 * comparison and every stored row uses the fold, so that a lookup is an
 * equality test on an indexed column rather than a scan.
 */
export const normaliseAddress = (address: string): string => {
  const trimmed = address.trim();
  return /^0x[0-9a-f]{40}$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
};

/**
 * The agent the settling business registered for a payer address, or null when
 * it registered none. A null is the ordinary case: most payers are not agents,
 * and they are not subject to any of this.
 *
 * Scoped to one business on purpose. Agent limits are that merchant's policy
 * for payers settling with that merchant; a row another business created must
 * never pause, cap or revoke a payer's settlements anywhere else. Without a
 * business id there is nothing to look up.
 */
export async function findAgentByAddress(
  supabase: SupabaseClient,
  address: string,
  businessId: string,
): Promise<AgentWallet | null> {
  if (!address || !businessId) return null;
  const { data, error } = await supabase
    .from('agent_wallets')
    .select('*')
    .eq('business_id', businessId)
    .eq('address', normaliseAddress(address))
    .maybeSingle();

  if (error || !data) return null;
  return rowToAgent(data as AgentWalletRow);
}

/**
 * What an agent has spent: the rolling 24 hours the daily limit covers, and its
 * whole life.
 *
 * A rolling window rather than a calendar day on purpose. A calendar day resets
 * at a boundary the agent's operator did not choose and probably is not in the
 * timezone of, and it lets an agent spend a full allowance either side of
 * midnight — twice the limit in a couple of hours.
 */
export async function getSpending(
  supabase: SupabaseClient,
  agentWalletId: string,
  now: Date = new Date(),
): Promise<AgentSpending> {
  const windows = [60 * 60 * 1000, 24 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000, 90 * 24 * 60 * 60 * 1000, 365 * 24 * 60 * 60 * 1000]
    .map((duration) => now.getTime() - duration);

  const { data, error } = await supabase
    .from('agent_spends')
    .select('amount_usd, created_at')
    .eq('agent_wallet_id', agentWalletId);

  if (error || !data) return { lastHourUsd: 0, last24hUsd: 0, last7dUsd: 0, last30dUsd: 0, last90dUsd: 0, last365dUsd: 0, lifetimeUsd: 0 };

  const sums = [0, 0, 0, 0, 0, 0];
  let lifetimeUsd = 0;
  for (const row of data as { amount_usd: string | number; created_at: string }[]) {
    const amount = toNumber(row.amount_usd) ?? 0;
    lifetimeUsd += amount;
    const created = new Date(row.created_at).getTime();
    windows.forEach((start, index) => { if (created >= start) sums[index] += amount; });
  }
  return { lastHourUsd: sums[0], last24hUsd: sums[1], last7dUsd: sums[2], last30dUsd: sums[3], last90dUsd: sums[4], last365dUsd: sums[5], lifetimeUsd };
}

/** What `reserve_agent_spend` saw under its lock, and whether it reserved. */
export interface SpendReservation {
  found: boolean;
  reserved: boolean;
  spendId: string | null;
  /** The database's refusal reason, when it refused. */
  reason: string | null;
  status: AgentStatus;
  limits: AgentLimits;
  spending: AgentSpending;
}

type Num = number | string | null | undefined;

/**
 * Reserve a spend atomically, before anything is broadcast.
 *
 * The Postgres function locks the agent row, sums every spend (reserved ones
 * included) and inserts a `reserved` row only when every limit still has room,
 * all in one transaction. Concurrent settles for one agent therefore queue on
 * the lock and each sees the reservations before it, so together they cannot
 * exceed a cap that each would pass alone.
 *
 * Throws when the call itself fails; the caller refuses in that case.
 */
export async function reserveSpend(
  supabase: SupabaseClient,
  spend: { agentWalletId: string; businessId: string; amountUsd: number; network: string; nonce?: string | null },
): Promise<SpendReservation> {
  const { data, error } = await supabase.rpc('reserve_agent_spend', {
    p_agent_wallet_id: spend.agentWalletId,
    p_business_id: spend.businessId,
    p_amount_usd: spend.amountUsd,
    p_network: spend.network,
    p_nonce: spend.nonce ?? null,
  });
  if (error || !data || typeof data !== 'object') {
    throw new Error(`reserve_agent_spend failed: ${error?.message ?? 'no result'}`);
  }
  const r = data as {
    found?: boolean;
    reserved?: boolean;
    spend_id?: string | null;
    reason?: string | null;
    status?: AgentStatus;
    limits?: Record<string, Num>;
    spending?: Record<string, Num>;
  };
  const l = r.limits ?? {};
  const sp = r.spending ?? {};
  const n = (v: Num) => toNumber(v ?? null);
  return {
    found: r.found === true,
    reserved: r.reserved === true && typeof r.spend_id === 'string',
    spendId: typeof r.spend_id === 'string' ? r.spend_id : null,
    reason: r.reason ?? null,
    status: (r.status ?? 'revoked') as AgentStatus,
    limits: {
      perPaymentUsd: n(l.per_payment),
      hourlyUsd: n(l.hourly),
      dailyUsd: n(l.daily),
      weeklyUsd: n(l.weekly),
      monthlyUsd: n(l.monthly),
      quarterlyUsd: n(l.quarterly),
      yearlyUsd: n(l.yearly),
      totalUsd: n(l.total),
    },
    spending: {
      lastHourUsd: n(sp.hour) ?? 0,
      last24hUsd: n(sp.day) ?? 0,
      last7dUsd: n(sp.week) ?? 0,
      last30dUsd: n(sp.month) ?? 0,
      last90dUsd: n(sp.quarter) ?? 0,
      last365dUsd: n(sp.year) ?? 0,
      lifetimeUsd: n(sp.lifetime) ?? 0,
    },
  };
}

/** Mark a reservation as a confirmed spend, once the transfer is mined. */
export async function confirmSpend(
  supabase: SupabaseClient,
  spendId: string,
  txHash: string | null,
): Promise<void> {
  await supabase.from('agent_spends').update({ status: 'settled', tx_hash: txHash }).eq('id', spendId);
}

/**
 * Drop a reservation. Only for a settlement we KNOW broadcast nothing; a spend
 * whose broadcast is uncertain stays reserved, which errs toward the limit.
 */
export async function releaseSpend(supabase: SupabaseClient, spendId: string): Promise<void> {
  await supabase.from('agent_spends').delete().eq('id', spendId).eq('status', 'reserved');
}

/**
 * Token units to USD.
 *
 * The v2 rail is USDC only: EIP-3009 is an ERC-20 extension, so a native coin
 * cannot be paid this way, and every method we offer is a six-decimal USDC
 * deployment. One USDC is one dollar, so the conversion is exact and needs no
 * price feed.
 *
 * Returns null for anything else. That matters: a limit cannot be enforced on
 * an amount we cannot price, and the caller treats null as a refusal rather
 * than waving the payment through unmeasured.
 */
export function usdFromTokenUnits(amount: string | bigint, decimals = 6): number | null {
  if (decimals !== 6) return null;
  let units: bigint;
  try {
    units = typeof amount === 'bigint' ? amount : BigInt(amount);
  } catch {
    return null;
  }
  if (units < 0n) return null;
  // Cents, then dollars, so the division happens once in integer space and the
  // result is a clean two-decimal number rather than a float with a tail.
  const cents = units / 10_000n;
  const remainder = units % 10_000n;
  const rounded = remainder >= 5_000n ? cents + 1n : cents;
  return Number(rounded) / 100;
}
