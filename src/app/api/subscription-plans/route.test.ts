/**
 * GET /api/subscription-plans now shares its query and its formatting with the
 * /pricing page (src/lib/subscriptions/public-plans.ts). These pin what the
 * route answered before that, so the move cannot change the response.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';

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

import { GET } from './route';

const ROWS = [
  {
    id: 'starter',
    name: 'Starter',
    description: 'Perfect for testing and small projects',
    price_monthly: 0,
    price_yearly: 0,
    monthly_transaction_limit: 100,
    all_chains_supported: true,
    basic_api_access: true,
    advanced_analytics: false,
    custom_webhooks: false,
    white_label: false,
    priority_support: false,
    is_active: true,
    sort_order: 1,
    created_at: '2025-11-27T00:00:00.000Z',
    updated_at: '2025-11-27T00:00:00.000Z',
  },
  {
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
    created_at: '2025-11-27T00:00:00.000Z',
    updated_at: '2025-11-27T00:00:00.000Z',
  },
];

const request = {} as NextRequest;

describe('GET /api/subscription-plans', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db.state.run = () => Promise.resolve({ data: ROWS, error: null });
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.unstubAllEnvs();
  });

  it('returns the active plans in the documented shape, and nothing else from the row', async () => {
    const res = await GET(request);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      plans: [
        {
          id: 'starter',
          name: 'Starter',
          description: 'Perfect for testing and small projects',
          pricing: { monthly: 0, yearly: 0 },
          limits: { monthly_transactions: 100, is_unlimited: false },
          features: {
            all_chains_supported: true,
            basic_api_access: true,
            advanced_analytics: false,
            custom_webhooks: false,
            white_label: false,
            priority_support: false,
          },
        },
        {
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
        },
      ],
    });
  });

  it('asks for active plans only, in sort order, with the service-role key', async () => {
    await GET(request);

    expect(createClient).toHaveBeenCalledWith(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );
    expect(db.from).toHaveBeenCalledWith('subscription_plans');
    expect(db.select).toHaveBeenCalledWith('*');
    expect(db.eq).toHaveBeenCalledWith('is_active', true);
    expect(db.order).toHaveBeenCalledWith('sort_order', { ascending: true });
  });

  it('returns an empty list when no plan is active', async () => {
    db.state.run = () => Promise.resolve({ data: [], error: null });

    const res = await GET(request);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, plans: [] });
  });

  it('500s with the same message as before on a query error', async () => {
    db.state.run = () => Promise.resolve({ data: null, error: { message: 'boom' } });

    const res = await GET(request);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: 'Failed to fetch subscription plans' });
  });

  it('500s when the query throws', async () => {
    db.state.run = () => Promise.reject(new Error('fetch failed'));

    const res = await GET(request);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: 'Internal server error' });
  });

  it('500s, without a query, when the server is not configured', async () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');

    const res = await GET(request);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: 'Server configuration error' });
    expect(db.from).not.toHaveBeenCalled();
  });
});
