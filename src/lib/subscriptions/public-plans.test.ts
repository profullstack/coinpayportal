import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@supabase/supabase-js';
import {
  PRICING_PAGE_PLANS_TIMEOUT_MS,
  formatPublicPlan,
  listActivePlans,
  loadPlansForPricingPage,
} from './public-plans';

const db = vi.hoisted(() => {
  const state = {
    run: (): Promise<{ data: unknown; error: unknown }> => Promise.resolve({ data: [], error: null }),
  };
  const order = vi.fn(() => state.run());
  const eq = vi.fn(() => ({ order }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  return { state, from, select, eq, order };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({ from: db.from })),
}));

const PROFESSIONAL_ROW = {
  id: 'professional',
  name: 'Professional',
  description: 'For growing businesses',
  price_monthly: 49,
  price_yearly: 490,
  monthly_transaction_limit: null,
  all_chains_supported: true,
  basic_api_access: true,
  advanced_analytics: true,
  custom_webhooks: true,
  white_label: false,
  priority_support: true,
  is_active: true,
  sort_order: 2,
};

const PROFESSIONAL_PLAN = {
  id: 'professional',
  name: 'Professional',
  description: 'For growing businesses',
  pricing: { monthly: 49, yearly: 490 },
  limits: { monthly_transactions: null, is_unlimited: true },
  features: {
    all_chains_supported: true,
    basic_api_access: true,
    advanced_analytics: true,
    custom_webhooks: true,
    white_label: false,
    priority_support: true,
  },
};

const client = { from: db.from } as unknown as SupabaseClient;

describe('formatPublicPlan', () => {
  it('maps a subscription_plans row to the public shape', () => {
    expect(formatPublicPlan(PROFESSIONAL_ROW)).toEqual(PROFESSIONAL_PLAN);
  });

  it('calls a plan with a transaction limit limited', () => {
    const plan = formatPublicPlan({ ...PROFESSIONAL_ROW, monthly_transaction_limit: 100 });

    expect(plan.limits).toEqual({ monthly_transactions: 100, is_unlimited: false });
  });

  it('keeps a missing yearly price as null', () => {
    expect(formatPublicPlan({ ...PROFESSIONAL_ROW, price_yearly: null }).pricing).toEqual({
      monthly: 49,
      yearly: null,
    });
  });
});

describe('listActivePlans', () => {
  it('reads active plans in sort order and formats them', async () => {
    db.state.run = () => Promise.resolve({ data: [PROFESSIONAL_ROW], error: null });

    const result = await listActivePlans(client);

    expect(result).toEqual({ plans: [PROFESSIONAL_PLAN], error: null });
    expect(db.from).toHaveBeenCalledWith('subscription_plans');
    expect(db.select).toHaveBeenCalledWith('*');
    expect(db.eq).toHaveBeenCalledWith('is_active', true);
    expect(db.order).toHaveBeenCalledWith('sort_order', { ascending: true });
  });

  it('hands a query error back to the caller', async () => {
    const error = { message: 'boom' };
    db.state.run = () => Promise.resolve({ data: null, error });

    expect(await listActivePlans(client)).toEqual({ plans: null, error });
  });
});

describe('loadPlansForPricingPage', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db.state.run = () => Promise.resolve({ data: [PROFESSIONAL_ROW], error: null });
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('returns the plans', async () => {
    expect(await loadPlansForPricingPage()).toEqual([PROFESSIONAL_PLAN]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('builds the client from the service-role key, the same credentials the API route uses', async () => {
    await loadPlansForPricingPage();

    expect(createClient).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createClient).mock.calls[0].slice(0, 2)).toEqual([
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
    ]);
  });

  it('returns null, without throwing, on a query error', async () => {
    db.state.run = () => Promise.resolve({ data: null, error: { message: 'boom' } });

    expect(await loadPlansForPricingPage()).toBeNull();
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  it('returns null when the query rejects', async () => {
    db.state.run = () => Promise.reject(new Error('fetch failed'));

    expect(await loadPlansForPricingPage()).toBeNull();
  });

  it('returns null when there is no active plan', async () => {
    db.state.run = () => Promise.resolve({ data: [], error: null });

    expect(await loadPlansForPricingPage()).toBeNull();
  });

  it.each(['SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL'])(
    'returns null, without a query, when %s is not set',
    async (name) => {
      vi.stubEnv(name, '');

      expect(await loadPlansForPricingPage()).toBeNull();
      expect(createClient).not.toHaveBeenCalled();
      expect(db.from).not.toHaveBeenCalled();
    }
  );

  it('gives up after the timeout when the database does not answer', async () => {
    vi.useFakeTimers();
    db.state.run = () => new Promise(() => {});

    let settled: unknown = 'pending';
    const pending = loadPlansForPricingPage().then((value) => {
      settled = value;
      return value;
    });

    await vi.advanceTimersByTimeAsync(PRICING_PAGE_PLANS_TIMEOUT_MS - 1);
    expect(settled).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
  });

  it('leaves no timer running once the plans have loaded', async () => {
    vi.useFakeTimers();

    expect(await loadPlansForPricingPage()).toEqual([PROFESSIONAL_PLAN]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
