import { describe, it, expect } from 'vitest';
import {
  EXIT_OFFER_CODE,
  MAX_PENDING_DISCOUNTED_CHECKOUTS,
  SUBSCRIPTION_DISCOUNTS,
  SUBSCRIPTION_PRICES,
  discountedPriceCents,
  getSubscriptionChargeCents,
  getSubscriptionDiscount,
  getSubscriptionPrice,
} from './plans';

describe('plan prices', () => {
  it('are unchanged by the discount table', () => {
    expect(SUBSCRIPTION_PRICES.professional).toEqual({ monthly: 49, yearly: 490 });
    expect(getSubscriptionPrice('professional', 'monthly')).toBe(49);
    expect(getSubscriptionPrice('professional', 'yearly')).toBe(490);
    expect(getSubscriptionPrice('starter', 'monthly')).toBeNull();
  });
});

describe('discount codes', () => {
  it('has one code: the exit offer, 50% off Professional', () => {
    expect(SUBSCRIPTION_DISCOUNTS).toEqual({ STAY50: { percent: 50, plans: ['professional'] } });
    expect(EXIT_OFFER_CODE).toBe('STAY50');
    expect(MAX_PENDING_DISCOUNTED_CHECKOUTS).toBe(2);
  });

  it('finds a code whatever its case or padding, spelled as the table has it', () => {
    expect(getSubscriptionDiscount('STAY50', 'professional')).toEqual({ code: 'STAY50', percent: 50 });
    expect(getSubscriptionDiscount(' stay50 ', 'professional')).toEqual({ code: 'STAY50', percent: 50 });
  });

  it('is null for anything that is not a code for that plan', () => {
    expect(getSubscriptionDiscount('STAY50', 'starter')).toBeNull();
    expect(getSubscriptionDiscount('STAY51', 'professional')).toBeNull();
    expect(getSubscriptionDiscount('', 'professional')).toBeNull();
    expect(getSubscriptionDiscount(undefined, 'professional')).toBeNull();
    expect(getSubscriptionDiscount(null, 'professional')).toBeNull();
    expect(getSubscriptionDiscount(50, 'professional')).toBeNull();
    expect(getSubscriptionDiscount(['STAY50'], 'professional')).toBeNull();
    // Not a way to reach anything on Object.prototype.
    expect(getSubscriptionDiscount('constructor', 'professional')).toBeNull();
    expect(getSubscriptionDiscount('toString', 'professional')).toBeNull();
    expect(getSubscriptionDiscount('__proto__', 'professional')).toBeNull();
  });
});

describe('discounted prices', () => {
  it('takes the percentage off in whole cents', () => {
    expect(discountedPriceCents(49, 50)).toBe(2450);
    expect(discountedPriceCents(490, 50)).toBe(24500);
    // The discount is rounded, then subtracted: the page does the same.
    expect(discountedPriceCents(49, 33)).toBe(4900 - 1617);
    expect(discountedPriceCents(0.01, 50)).toBe(0);
  });

  it('prices a term with and without a code', () => {
    expect(getSubscriptionChargeCents('professional', 'monthly')).toBe(4900);
    expect(getSubscriptionChargeCents('professional', 'yearly')).toBe(49000);
    expect(getSubscriptionChargeCents('professional', 'monthly', 'STAY50')).toBe(2450);
    expect(getSubscriptionChargeCents('professional', 'yearly', 'stay50')).toBe(24500);
    expect(getSubscriptionChargeCents('professional', 'monthly', '')).toBe(4900);
    expect(getSubscriptionChargeCents('professional', 'monthly', undefined)).toBe(4900);
  });

  it('never prices an unknown code at the full price, or an unknown plan at all', () => {
    expect(getSubscriptionChargeCents('professional', 'monthly', 'HALF')).toBeNull();
    expect(getSubscriptionChargeCents('professional', 'monthly', 12)).toBeNull();
    expect(getSubscriptionChargeCents('starter', 'monthly')).toBeNull();
    expect(getSubscriptionChargeCents('starter', 'monthly', 'STAY50')).toBeNull();
    expect(getSubscriptionChargeCents('professional', 'weekly' as never)).toBeNull();
  });
});
