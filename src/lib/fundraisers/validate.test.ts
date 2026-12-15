import { describe, expect, it, vi } from 'vitest';
import {
  acceptsDonations,
  isValidSlug,
  slugify,
  validateDonationInput,
  validateFundraiserFields,
} from './validate';
import { creditFundraiserFromCheckoutSession } from './credit';

describe('slugify / isValidSlug', () => {
  it('makes a url-safe slug from a title', () => {
    expect(slugify('Help Maria Rebuild After the Flood!')).toBe('help-maria-rebuild-after-the-flood');
    expect(slugify('Café für Ärzte')).toBe('cafe-fur-arzte');
    expect(slugify('   ---   ')).toBe('');
  });
  it('rejects reserved and malformed slugs', () => {
    expect(isValidSlug('new')).toBe(false);
    expect(isValidSlug('mine')).toBe(false);
    expect(isValidSlug('ab')).toBe(false);
    expect(isValidSlug('-abc')).toBe(false);
    expect(isValidSlug('ABC')).toBe(false);
    expect(isValidSlug('help-maria')).toBe(true);
  });
});

describe('validateFundraiserFields', () => {
  const now = new Date('2026-12-15T00:00:00Z');
  it('requires title and goal on create', () => {
    expect(validateFundraiserFields({ goal_usd: 100 }, { now })).toMatchObject({ ok: false, code: 'INVALID_TITLE' });
    expect(validateFundraiserFields({ title: 'A real cause' }, { now })).toMatchObject({ ok: false, code: 'INVALID_GOAL' });
  });
  it('normalizes a full body', () => {
    const r = validateFundraiserFields(
      { title: '  Fix the roof ', goal_usd: '$5,000', category: 'community', image_url: 'https://x.test/a.png', story: 'hi' },
      { now }
    );
    expect(r).toEqual({
      ok: true,
      value: {
        title: 'Fix the roof',
        goal_usd: 5000,
        story: 'hi',
        summary: null,
        beneficiary: null,
        category: 'community',
        image_url: 'https://x.test/a.png',
        ends_at: null,
      },
    });
  });
  it('refuses non-https images, unknown categories and past end dates', () => {
    const base = { title: 'Fix the roof', goal_usd: 10 };
    expect(validateFundraiserFields({ ...base, image_url: 'http://x.test/a.png' }, { now })).toMatchObject({ code: 'INVALID_IMAGE_URL' });
    expect(validateFundraiserFields({ ...base, image_url: 'javascript:alert(1)' }, { now })).toMatchObject({ code: 'INVALID_IMAGE_URL' });
    expect(validateFundraiserFields({ ...base, category: 'crypto-moon' }, { now })).toMatchObject({ code: 'INVALID_CATEGORY' });
    expect(validateFundraiserFields({ ...base, ends_at: '2026-01-01' }, { now })).toMatchObject({ code: 'INVALID_ENDS_AT' });
  });
  it('partial edits return only the keys sent', () => {
    expect(validateFundraiserFields({ summary: 'new' }, { partial: true, now })).toEqual({ ok: true, value: { summary: 'new' } });
  });
});

describe('validateDonationInput', () => {
  it('needs an amount >= 1 and a valid email', () => {
    expect(validateDonationInput({ amount: 0.5, donor_email: 'a@b.co' })).toMatchObject({ code: 'INVALID_AMOUNT' });
    expect(validateDonationInput({ amount: 200000, donor_email: 'a@b.co' })).toMatchObject({ code: 'INVALID_AMOUNT' });
    expect(validateDonationInput({ amount: 10, donor_email: 'nope' })).toMatchObject({ code: 'INVALID_EMAIL' });
  });
  it('normalizes a donation', () => {
    expect(
      validateDonationInput({ amount: '25.555', donor_email: ' Ann@Example.COM ', donor_name: ' Ann ', message: '', is_anonymous: 'true' })
    ).toEqual({
      ok: true,
      value: { amount: 25.56, donor_email: 'ann@example.com', donor_name: 'Ann', message: null, is_anonymous: true },
    });
  });
});

describe('acceptsDonations', () => {
  const now = new Date('2026-12-15T00:00:00Z');
  it('only while active and before the end date', () => {
    expect(acceptsDonations({ status: 'active', ends_at: null }, now)).toBe(true);
    expect(acceptsDonations({ status: 'paused', ends_at: null }, now)).toBe(false);
    expect(acceptsDonations({ status: 'active', ends_at: '2026-12-14T00:00:00Z' }, now)).toBe(false);
  });
});

describe('creditFundraiserFromCheckoutSession', () => {
  it('ignores ids that are not checkout sessions without touching the db', async () => {
    const rpc = vi.fn();
    expect(await creditFundraiserFromCheckoutSession({ rpc } as never, "x'; drop table")).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });
  it('calls the SQL function and reports whether it credited', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: true, error: null });
    expect(await creditFundraiserFromCheckoutSession({ rpc } as never, 'cs_abcdefghijklmnopqrstuvwx')).toBe(true);
    expect(rpc).toHaveBeenCalledWith('fundraiser_credit_donation', { p_session_id: 'cs_abcdefghijklmnopqrstuvwx' });
  });
});
