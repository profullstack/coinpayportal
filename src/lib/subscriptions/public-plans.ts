/**
 * The public plan list: one query and one shape, shared by
 * GET /api/subscription-plans and the server-rendered /pricing page, so the
 * two cannot drift apart.
 *
 * Reads the `subscription_plans` table. Prices live there, not in this file.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { tryCreateServiceClient } from '@/lib/supabase/service-client';

/** A plan as GET /api/subscription-plans returns it and /pricing renders it. */
export interface PublicPlan {
  id: string;
  name: string;
  description: string;
  pricing: {
    monthly: number;
    yearly: number | null;
  };
  limits: {
    monthly_transactions: number | null;
    is_unlimited: boolean;
  };
  features: {
    all_chains_supported: boolean;
    basic_api_access: boolean;
    advanced_analytics: boolean;
    custom_webhooks: boolean;
    white_label: boolean;
    priority_support: boolean;
  };
}

/** One `subscription_plans` row to the public shape. */
export function formatPublicPlan(plan: any): PublicPlan {
  return {
    id: plan.id,
    name: plan.name,
    description: plan.description,
    pricing: {
      monthly: plan.price_monthly,
      yearly: plan.price_yearly,
    },
    limits: {
      monthly_transactions: plan.monthly_transaction_limit,
      is_unlimited: plan.monthly_transaction_limit === null,
    },
    features: {
      all_chains_supported: plan.all_chains_supported,
      basic_api_access: plan.basic_api_access,
      advanced_analytics: plan.advanced_analytics,
      custom_webhooks: plan.custom_webhooks,
      white_label: plan.white_label,
      priority_support: plan.priority_support,
    },
  };
}

/**
 * Every active plan, in display order. On a query error `plans` is null and
 * `error` is the Supabase error; the caller decides what that means.
 */
export async function listActivePlans(supabase: SupabaseClient) {
  const { data, error } = await supabase
    .from('subscription_plans')
    .select('*')
    .eq('is_active', true)
    .order('sort_order', { ascending: true });

  if (error) {
    return { plans: null, error } as const;
  }

  return { plans: data.map(formatPublicPlan), error: null } as const;
}

/** How long /pricing waits for the database before it stops waiting. */
export const PRICING_PAGE_PLANS_TIMEOUT_MS = 3000;

/**
 * The plans for the server-rendered /pricing page.
 *
 * Never throws. Returns null when the database is not configured, the query
 * fails, it takes longer than `timeoutMs`, or there is no active plan; the page
 * then loads the plans in the browser from /api/subscription-plans, as it did
 * before it was server-rendered. A pricing page must not turn a database
 * problem into an error page, or wait on one for long.
 */
export async function loadPlansForPricingPage(
  timeoutMs: number = PRICING_PAGE_PLANS_TIMEOUT_MS
): Promise<PublicPlan[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const supabase = tryCreateServiceClient();
    if (!supabase) return null;

    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });

    const result = await Promise.race([listActivePlans(supabase), timedOut]);

    if (!result) {
      console.error(`[pricing] plans not loaded within ${timeoutMs}ms, falling back to the client fetch`);
      return null;
    }
    if (result.error) {
      console.error('[pricing] plans query failed, falling back to the client fetch:', result.error);
      return null;
    }

    return result.plans.length > 0 ? result.plans : null;
  } catch (error) {
    console.error('[pricing] plans load failed, falling back to the client fetch:', error);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
