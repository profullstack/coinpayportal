/**
 * Plan prices and the business that sells them. No imports, so the checkout
 * settle path (lib/checkout/settle.ts -> ./activate.ts) can use it without
 * pulling in the payments stack.
 */

export type BillingPeriod = 'monthly' | 'yearly';

export const SUBSCRIPTION_PRICES = {
  professional: {
    monthly: 49,
    yearly: 490, // ~17% discount
  },
} as const;

/** Get subscription price for a plan and billing period */
export function getSubscriptionPrice(planId: string, billingPeriod: BillingPeriod): number | null {
  const planPrices = SUBSCRIPTION_PRICES[planId as keyof typeof SUBSCRIPTION_PRICES];
  if (!planPrices) return null;
  const price = planPrices[billingPeriod as keyof typeof planPrices];
  return typeof price === 'number' ? price : null;
}

/**
 * Discount codes for plan checkouts, by code (upper case).
 *
 * The session is priced from this table when it is opened
 * (createSubscriptionCheckout) and again when it is paid (activate.ts), so a
 * code must stay here until every session that used it has settled. To stop
 * offering one, stop showing it; delete it later.
 */
export const SUBSCRIPTION_DISCOUNTS: Record<string, { percent: number; plans: readonly string[] }> = {
  // The exit offer: shown when a merchant presses Back on /upgrade or on the
  // plan's payment page. One use per account (see ./exit-offer.ts).
  STAY50: { percent: 50, plans: ['professional'] },
};

/** The code the exit offer hands out. */
export const EXIT_OFFER_CODE = 'STAY50';

export interface SubscriptionDiscount {
  /** The code as the table spells it. */
  code: string;
  percent: number;
}

/** What a code takes off a plan, or null when it is not a code for that plan. */
export function getSubscriptionDiscount(code: unknown, planId: string): SubscriptionDiscount | null {
  if (typeof code !== 'string') return null;
  const key = code.trim().toUpperCase();
  if (!key || !Object.hasOwn(SUBSCRIPTION_DISCOUNTS, key)) return null;
  const entry = SUBSCRIPTION_DISCOUNTS[key];
  if (!entry.plans.includes(planId)) return null;
  if (!(entry.percent > 0 && entry.percent < 100)) return null;
  return { code: key, percent: entry.percent };
}

/**
 * A price after a percentage discount, in whole cents. The same arithmetic as
 * the /upgrade page (@profullstack/checkout): the discount is rounded to the
 * cent and taken off, so the page, the session and the activation agree.
 */
export function discountedPriceCents(price: number, percent: number): number {
  const cents = Math.round(price * 100);
  return cents - Math.round((cents * percent) / 100);
}

/**
 * What a plan term costs in cents: the price table, less the code's discount
 * when a code is given. Null for an unknown plan or period, and for a code
 * that is not valid for the plan (never a silent full price).
 */
export function getSubscriptionChargeCents(
  planId: string,
  billingPeriod: BillingPeriod,
  code?: unknown
): number | null {
  const price = getSubscriptionPrice(planId, billingPeriod);
  if (price === null) return null;
  if (code === undefined || code === null || code === '') return Math.round(price * 100);
  const discount = getSubscriptionDiscount(code, planId);
  return discount ? discountedPriceCents(price, discount.percent) : null;
}

/**
 * CoinPay's own business (coinpayportal.com), which sells the plans. Its
 * wallets and PayPal connection decide what an upgrading merchant can pay
 * with. Override with COINPAY_BILLING_BUSINESS_ID.
 */
export const DEFAULT_BILLING_BUSINESS_ID = '9d5011d1-eaea-4a07-907e-67fd14925854';
export const BILLING_PROPERTY = 'coinpayportal.com';

export function billingBusinessId(): string {
  const fromEnv = process.env.COINPAY_BILLING_BUSINESS_ID;
  return fromEnv && /^[0-9a-f-]{36}$/i.test(fromEnv.trim()) ? fromEnv.trim() : DEFAULT_BILLING_BUSINESS_ID;
}

/**
 * Unpaid subscription checkouts one merchant may hold at once.
 *
 * A merchant legitimately abandons a checkout and starts another (switching
 * chain, or changing their mind on billing period), so this is generous. It
 * exists to stop unbounded accumulation, not to police normal indecision.
 * Shared by POST /api/subscriptions/checkout and the /upgrade page.
 */
export const MAX_PENDING_SUBSCRIPTION_CHECKOUTS = 10;

/**
 * Unpaid discounted checkouts one merchant may hold at once. A discount is one
 * use per account, counted when a discounted session is paid; this bounds how
 * many can be opened, and so paid, before the first one settles. Two allows a
 * change of mind between monthly and yearly.
 */
export const MAX_PENDING_DISCOUNTED_CHECKOUTS = 2;
