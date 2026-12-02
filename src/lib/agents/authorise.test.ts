import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { authoriseAgentSpend, confirmAgentSpend, releaseAgentSpend } from './authorise';
import { checkAgentLimits } from './limits';
import { normaliseAddress, usdFromTokenUnits } from './store';

const AGENT_ADDRESS = '0x46e9322933cc873b40535f9574357a97adee6c79';
const BUSINESS = 'biz-1';

interface FakeAgent {
  id?: string;
  name?: string;
  status?: string;
  per_payment_limit_usd?: number | null;
  daily_limit_usd?: number | null;
  total_limit_usd?: number | null;
}

/**
 * A Supabase stand-in with just what this code touches: the scoped agent
 * lookup, the reserve_agent_spend RPC (its decision is pinned against real
 * Postgres in scripts/agent-spend-reservation.postgres.test.mjs; here it only
 * has to behave like it), and the confirm/release writes.
 */
function fakeSupabase(options: {
  agent?: FakeAgent | null;
  spends?: { amount_usd: number; created_at: string }[];
  agentLookupFails?: boolean;
  rpcFails?: boolean;
  writeFails?: boolean;
}) {
  const reserved: { id: string; amount: number; nonce: string | null }[] = [];
  const confirmed: { id: string; values: Record<string, unknown> }[] = [];
  const released: string[] = [];
  const lookups: Record<string, string>[] = [];
  const agentRow = () => ({
    id: options.agent!.id ?? 'agent-1',
    business_id: BUSINESS,
    name: options.agent!.name ?? 'crawler',
    address: AGENT_ADDRESS,
    status: options.agent!.status ?? 'active',
    // numeric arrives as a string from PostgREST
    per_payment_limit_usd: options.agent!.per_payment_limit_usd == null ? null : String(options.agent!.per_payment_limit_usd),
    daily_limit_usd: options.agent!.daily_limit_usd == null ? null : String(options.agent!.daily_limit_usd),
    total_limit_usd: options.agent!.total_limit_usd == null ? null : String(options.agent!.total_limit_usd),
    created_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-09-01T00:00:00Z',
  });
  const client = {
    from(table: string) {
      if (table === 'agent_wallets') {
        const filters: Record<string, string> = {};
        const chain = {
          select: () => chain,
          eq: (column: string, value: string) => {
            filters[column] = value;
            return chain;
          },
          maybeSingle: async () => {
            lookups.push({ ...filters });
            if (options.agentLookupFails) return { data: null, error: new Error('down') };
            if (!options.agent || filters.address !== AGENT_ADDRESS || filters.business_id !== BUSINESS) {
              return { data: null, error: null };
            }
            return { data: agentRow(), error: null };
          },
        };
        return chain;
      }
      if (table === 'agent_spends') {
        return {
          update: (values: Record<string, unknown>) => ({
            eq: async (_c: string, id: string) => {
              if (options.writeFails) throw new Error('ledger down');
              confirmed.push({ id, values });
              return { error: null };
            },
          }),
          delete: () => ({
            eq: (_c: string, id: string) => ({
              eq: async () => {
                if (options.writeFails) throw new Error('ledger down');
                released.push(id);
                return { error: null };
              },
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name !== 'reserve_agent_spend') throw new Error(`unexpected rpc ${name}`);
      if (options.rpcFails) return { data: null, error: { message: 'down' } };
      if (!options.agent || args.p_business_id !== BUSINESS) return { data: { found: false, reserved: false }, error: null };
      const now = Date.now();
      const all = [
        ...(options.spends ?? []).map((sp) => ({ amount: sp.amount_usd, at: new Date(sp.created_at).getTime() })),
        ...reserved.map((r) => ({ amount: r.amount, at: now })),
      ];
      const sum = (ms: number) => all.filter((x) => x.at >= now - ms).reduce((a, x) => a + x.amount, 0);
      const row = agentRow();
      const limits = {
        perPaymentUsd: options.agent.per_payment_limit_usd ?? null,
        dailyUsd: options.agent.daily_limit_usd ?? null,
        totalUsd: options.agent.total_limit_usd ?? null,
      };
      const spending = { lastHourUsd: sum(3600e3), last24hUsd: sum(86400e3), lifetimeUsd: all.reduce((a, x) => a + x.amount, 0) };
      const decision = checkAgentLimits(row.status as 'active', limits, spending, Number(args.p_amount_usd));
      let spendId: string | null = null;
      if (decision.allowed) {
        spendId = `spend-${reserved.length + 1}`;
        reserved.push({ id: spendId, amount: Number(args.p_amount_usd), nonce: (args.p_nonce as string) ?? null });
      }
      return {
        data: {
          found: true,
          reserved: !!spendId,
          spend_id: spendId,
          reason: decision.reason,
          status: row.status,
          limits: { per_payment: row.per_payment_limit_usd, daily: row.daily_limit_usd, total: row.total_limit_usd },
          spending: { hour: spending.lastHourUsd, day: spending.last24hUsd, lifetime: spending.lifetimeUsd },
        },
        error: null,
      };
    },
  };
  return { client: client as unknown as SupabaseClient, reserved, confirmed, released, lookups };
}

const spend = (payer: string, units: bigint | string, extra: Record<string, unknown> = {}) => ({
  businessId: BUSINESS,
  payer,
  amountUnits: units,
  network: 'base',
  ...extra,
});

const recently = () => new Date(Date.now() - 60_000).toISOString();
const longAgo = () => new Date(Date.now() - 40 * 60 * 60 * 1000).toISOString();

it('preserves Solana address case while normalising EVM prefixes consistently', () => {
  const solana = '7EqQdEULxWcraVx3mXKFjc84LhCkMGZCkRuDpvcMwJeK';
  expect(normaliseAddress(` ${solana} `)).toBe(solana);
  expect(normaliseAddress(AGENT_ADDRESS.toUpperCase())).toBe(AGENT_ADDRESS);
});

describe('a payer that is not an agent', () => {
  it('is allowed through untouched', async () => {
    const { client } = fakeSupabase({ agent: null });
    const decision = await authoriseAgentSpend(client, spend('0xsomeoneelse', 1_000_000n));
    expect(decision.allowed).toBe(true);
    expect(decision.agentId).toBeNull();
  });

  it('is what a database failure resolves to, so an outage cannot stop payments', async () => {
    const { client } = fakeSupabase({ agent: { daily_limit_usd: 1 }, agentLookupFails: true });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 999_000_000n));
    expect(decision.allowed).toBe(true);
  });
});

describe('a registered agent', () => {
  it('is found whatever case the proof spells its address in', async () => {
    const { client } = fakeSupabase({ agent: { daily_limit_usd: 10 } });
    const decision = await authoriseAgentSpend(client, spend('  0x46E9322933CC873B40535F9574357A97ADEE6C79  ', 1_000_000n));
    expect(decision.agentId).toBe('agent-1');
    expect(decision.allowed).toBe(true);
  });

  it('is refused once the day is spent, and told what is left', async () => {
    const { client } = fakeSupabase({
      agent: { daily_limit_usd: 10 },
      spends: [{ amount_usd: 9.5, created_at: recently() }],
    });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 1_000_000n));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('daily_limit');
    expect(decision.remainingUsd).toBeCloseTo(0.5, 2);
  });

  it('does not count a spend that has aged out of the rolling day', async () => {
    const { client } = fakeSupabase({
      agent: { daily_limit_usd: 10 },
      spends: [{ amount_usd: 9.5, created_at: longAgo() }],
    });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 1_000_000n));
    expect(decision.allowed).toBe(true);
  });

  it('still counts that old spend against a lifetime limit', async () => {
    const { client } = fakeSupabase({
      agent: { total_limit_usd: 10 },
      spends: [{ amount_usd: 9.5, created_at: longAgo() }],
    });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 1_000_000n));
    expect(decision.reason).toBe('total_limit');
  });

  it('is refused while paused, whatever it has left', async () => {
    const { client } = fakeSupabase({ agent: { status: 'paused', daily_limit_usd: 1_000 } });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 1_000_000n));
    expect(decision.reason).toBe('agent_paused');
  });

  it('is refused an amount it cannot price, rather than waved through', async () => {
    const { client } = fakeSupabase({ agent: { daily_limit_usd: 1_000 } });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 'not-a-number'));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('unpriceable_asset');
  });
});

describe('scoped to the settling business (disclosure 2026-12-02, finding 3)', () => {
  it("ignores an agent row another business registered for the same payer", async () => {
    const { client, lookups } = fakeSupabase({ agent: { status: 'revoked' } });
    const decision = await authoriseAgentSpend(client, { ...spend(AGENT_ADDRESS, 1_000_000n), businessId: 'some-other-merchant' });
    expect(decision.allowed).toBe(true);
    expect(decision.agentId).toBeNull();
    expect(lookups[0]).toEqual({ business_id: 'some-other-merchant', address: AGENT_ADDRESS });
  });

  it('looks nothing up without a business', async () => {
    const { client, lookups } = fakeSupabase({ agent: { status: 'revoked' } });
    const decision = await authoriseAgentSpend(client, { ...spend(AGENT_ADDRESS, 1_000_000n), businessId: '' });
    expect(decision.allowed).toBe(true);
    expect(lookups).toHaveLength(0);
  });
});

describe('reservations (disclosure 2026-12-02, finding 1)', () => {
  it('reserves the spend before broadcast and confirms it with the tx hash', async () => {
    const { client, reserved, confirmed } = fakeSupabase({ agent: { daily_limit_usd: 10 } });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 2_500_000n, { nonce: '0xnonce' }));
    expect(decision.allowed).toBe(true);
    expect(decision.reservationId).toBe('spend-1');
    expect(reserved).toEqual([{ id: 'spend-1', amount: 2.5, nonce: '0xnonce' }]);
    await confirmAgentSpend(client, decision, '0xtx');
    expect(confirmed).toEqual([{ id: 'spend-1', values: { status: 'settled', tx_hash: '0xtx' } }]);
  });

  it('counts earlier reservations, so back-to-back settles cannot jointly exceed a cap', async () => {
    const { client } = fakeSupabase({ agent: { daily_limit_usd: 25 } });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 10_000_000n, { nonce: `0x${i}` })));
    expect(results.map((r) => r.allowed)).toEqual([true, true, false, false]);
    expect(results[2].reason).toBe('daily_limit');
  });

  it('refuses when the reservation cannot be made, rather than sending unmeasured', async () => {
    const { client } = fakeSupabase({ agent: { daily_limit_usd: 10 }, rpcFails: true });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 1_000_000n));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('reservation_failed');
  });

  it('releases a reservation on request, and only then', async () => {
    const { client, released } = fakeSupabase({ agent: { daily_limit_usd: 10 } });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 1_000_000n));
    await releaseAgentSpend(client, decision);
    expect(released).toEqual([decision.reservationId]);
  });

  it('does nothing for a payer that was not an agent', async () => {
    const { client, confirmed, released } = fakeSupabase({ agent: null });
    const decision = await authoriseAgentSpend(client, spend('0xsomeoneelse', 1_000_000n));
    await confirmAgentSpend(client, decision, '0xtx');
    await releaseAgentSpend(client, decision);
    expect(confirmed).toEqual([]);
    expect(released).toEqual([]);
  });

  it('never throws from confirm or release, because the money may already have moved', async () => {
    const { client } = fakeSupabase({ agent: { daily_limit_usd: 10 }, writeFails: true });
    const decision = await authoriseAgentSpend(client, spend(AGENT_ADDRESS, 1_000_000n));
    await expect(confirmAgentSpend(client, decision, '0xtx')).resolves.toBeUndefined();
    await expect(releaseAgentSpend(client, decision)).resolves.toBeUndefined();
  });
});

describe('usdFromTokenUnits', () => {
  it('reads six-decimal USDC as dollars', () => {
    expect(usdFromTokenUnits(1_000_000n)).toBe(1);
    expect(usdFromTokenUnits('2500000')).toBe(2.5);
    expect(usdFromTokenUnits(0n)).toBe(0);
  });

  it('rounds a sub-cent tail to the nearest cent', () => {
    expect(usdFromTokenUnits(1_004_900n)).toBe(1.0);
    expect(usdFromTokenUnits(1_005_000n)).toBe(1.01);
  });

  it('refuses anything it cannot price, rather than guessing', () => {
    expect(usdFromTokenUnits('twelve')).toBeNull();
    expect(usdFromTokenUnits(-1n)).toBeNull();
    expect(usdFromTokenUnits(1_000_000n, 18)).toBeNull();
  });

  it('does not lose precision on an amount too large for a double', () => {
    // 10 trillion USDC in micro-units exceeds Number.MAX_SAFE_INTEGER, which is
    // why the division happens in BigInt before it ever becomes a number.
    expect(usdFromTokenUnits(10_000_000_000_000_000_000n)).toBe(10_000_000_000_000);
  });
});

describe('normaliseAddress', () => {
  it('folds case and trims, so a lookup is an equality test', () => {
    expect(normaliseAddress(`  ${AGENT_ADDRESS.toUpperCase()}  `)).toBe(AGENT_ADDRESS);
  });
});
