import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { subscriptionDiscountUse } from './checkout';
import {
  EXIT_OFFER_CODE,
  MAX_PENDING_DISCOUNTED_CHECKOUTS,
  billingBusinessId,
  discountedPriceCents,
  getSubscriptionDiscount,
  getSubscriptionPrice,
  type BillingPeriod,
} from './plans';

/**
 * The exit offer: when a merchant presses Back on /upgrade (before a payment
 * exists) or on the hosted payment page of a plan checkout, a dialog offers
 * the Professional plan at a discount instead of letting them leave unasked.
 *
 * This module only decides whether there is an offer to show and what it
 * says. Taking the offer is an ordinary discount code on /upgrade: the code is
 * checked and priced on the server when the checkout is opened
 * (createSubscriptionCheckout) and again when it is paid (activate.ts).
 *
 * One use per account. Nothing here is a promise: a merchant shown the offer
 * who has since used it is refused, with a reason, when they try to pay.
 */

const OFFER_PLAN = 'professional';
const PERIODS: readonly BillingPeriod[] = ['monthly', 'yearly'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Everything the dialog shows. Plain JSON: it is sent to the browser. */
export interface ExitOffer {
  code: string;
  percent: number;
  /** Where the offer is taken: /upgrade with the code filled in. */
  href: string;
  /** Each term's regular and discounted price, from the price table. */
  terms: Array<{ period: BillingPeriod; name: string; was: string; now: string }>;
}

function isPeriod(value: unknown): value is BillingPeriod {
  return typeof value === 'string' && (PERIODS as readonly string[]).includes(value);
}

/** `$49`, `$24.50`: whole dollars without the cents. */
function usd(cents: number): string {
  return `$${(cents / 100).toFixed(2).replace(/\.00$/, '')}`;
}

/** /upgrade with the offer's code applied, on the term the merchant was looking at. */
export function exitOfferHref(period?: BillingPeriod): string {
  const params = new URLSearchParams();
  if (period) params.set('option', period);
  params.set('code', EXIT_OFFER_CODE);
  params.set('source', 'exit-offer');
  return `/upgrade?${params}`;
}

/** The offer as the price table has it today, or null when the code is not live. */
export function describeExitOffer(period?: BillingPeriod): ExitOffer | null {
  const discount = getSubscriptionDiscount(EXIT_OFFER_CODE, OFFER_PLAN);
  if (!discount) return null;
  const terms: ExitOffer['terms'] = [];
  for (const term of PERIODS) {
    const price = getSubscriptionPrice(OFFER_PLAN, term);
    if (price === null) return null;
    terms.push({
      period: term,
      name: term === 'yearly' ? 'Yearly' : 'Monthly',
      was: usd(Math.round(price * 100)),
      now: usd(discountedPriceCents(price, discount.percent)),
    });
  }
  return { code: discount.code, percent: discount.percent, href: exitOfferHref(period), terms };
}

/**
 * The offer for this merchant, or null: when they have already used the
 * discount, hold as many discounted checkouts as they may, or their use of it
 * cannot be read. Never throws: no offer is always a safe answer.
 */
export async function exitOfferForMerchant(
  supabase: SupabaseClient,
  merchantId: string,
  period?: BillingPeriod
): Promise<ExitOffer | null> {
  try {
    if (!UUID.test(merchantId)) return null;
    const offer = describeExitOffer(period);
    if (!offer) return null;
    const use = await subscriptionDiscountUse(supabase, merchantId, offer.code);
    if (!use || use.paid > 0 || use.open >= MAX_PENDING_DISCOUNTED_CHECKOUTS) return null;
    return offer;
  } catch (error) {
    console.error('[Subscriptions] exit offer lookup failed:', error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * The offer for the hosted payment page of a checkout session, or null.
 *
 * Only an open, full-price plan checkout on CoinPay's own billing business
 * qualifies. Every other session (any other merchant's checkout, a paid or
 * expired one, one already discounted) returns null before anything is read
 * from the database.
 */
export async function exitOfferForSession(
  supabase: SupabaseClient,
  session: {
    business_id: string;
    status: string;
    account_id: string | null;
    metadata: Record<string, unknown> | null;
  }
): Promise<ExitOffer | null> {
  if (session.business_id !== billingBusinessId()) return null;
  if (session.status !== 'open') return null;
  const metadata = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  if (metadata.type !== 'subscription_payment') return null;
  if (metadata.plan_id !== OFFER_PLAN) return null;
  if (metadata.discount_code) return null;
  const period = isPeriod(metadata.billing_period) ? metadata.billing_period : undefined;
  return exitOfferForMerchant(supabase, String(session.account_id || ''), period);
}

/**
 * The offer for the /upgrade page, or null. No offer when the page already
 * has a valid code applied (the merchant took it), or on any failure.
 */
export async function exitOfferForUpgradePage(
  merchantId: string,
  query: Record<string, string | string[] | undefined> = {}
): Promise<ExitOffer | null> {
  try {
    const one = (key: string) => {
      const value = query[key];
      return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined;
    };
    if (getSubscriptionDiscount(one('code'), OFFER_PLAN)) return null;
    const option = one('option') ?? one('plan');
    return await exitOfferForMerchant(getSupabaseAdmin(), merchantId, isPeriod(option) ? option : undefined);
  } catch (error) {
    console.error('[Subscriptions] exit offer lookup failed:', error instanceof Error ? error.message : error);
    return null;
  }
}
