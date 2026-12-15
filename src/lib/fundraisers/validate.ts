/**
 * Fundraiser input validation. Pure: no I/O, so it is unit-tested directly.
 */
import { isValidEmail } from '@/lib/checkout/customer';

export const FUNDRAISER_CATEGORIES = [
  'medical',
  'emergency',
  'memorial',
  'education',
  'community',
  'nonprofit',
  'open-source',
  'creative',
  'business',
  'animals',
  'travel',
  'other',
] as const;
export type FundraiserCategory = (typeof FUNDRAISER_CATEGORIES)[number];

export const FUNDRAISER_STATUSES = ['pending_review', 'active', 'paused', 'closed', 'rejected', 'removed'] as const;
export type FundraiserStatus = (typeof FUNDRAISER_STATUSES)[number];

/** Statuses anyone may see the campaign page in. Everything else: organizer and admins only. */
export const PUBLIC_STATUSES: readonly string[] = ['active', 'paused', 'closed'];

/**
 * Fields donors read. Changing one on a campaign that already passed review
 * sends it back to review, so an approved page cannot be swapped for another.
 */
export const REVIEWED_FIELDS = ['title', 'summary', 'story', 'beneficiary', 'image_url', 'category'] as const;

/**
 * Status changes an organizer may make. Going public is the admin's call: an
 * organizer moves only between the post-approval states, resubmits a rejected
 * campaign, or withdraws one still in review.
 */
export function ownerMayChangeStatus(from: string, to: string): boolean {
  if (from === to) return true;
  const approved = ['active', 'paused', 'closed'];
  if (approved.includes(from) && approved.includes(to)) return true;
  if (from === 'rejected' && to === 'pending_review') return true;
  if (from === 'pending_review' && to === 'closed') return true;
  return false;
}

/** Would this edit to an approved campaign need a fresh review? */
export function editNeedsReview(current: Record<string, unknown>, edit: Record<string, unknown>): boolean {
  return REVIEWED_FIELDS.some(
    (k) => Object.prototype.hasOwnProperty.call(edit, k) && (edit[k] ?? null) !== (current[k] ?? null)
  );
}

export const MIN_DONATION_USD = 1;
export const MAX_DONATION_USD = 100_000;
export const MAX_GOAL_USD = 100_000_000;
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$/;
/** Paths under /fund that a slug must never shadow. */
const RESERVED_SLUGS = new Set(['new', 'manage', 'mine', 'api', 'admin', 'edit', 'search', 'category']);

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
}

export function isValidSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug);
}

export interface FundraiserFields {
  title: string;
  summary: string | null;
  story: string;
  beneficiary: string | null;
  category: FundraiserCategory;
  image_url: string | null;
  goal_usd: number;
  ends_at: string | null;
}

type Fail = { ok: false; error: string; code: string };
const fail = (error: string, code: string): Fail => ({ ok: false, error, code });

function optText(value: unknown, field: string, max: number): { ok: true; value: string | null } | Fail {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return fail(`${field} must be a string`, `INVALID_${field.toUpperCase()}`);
  const v = value.trim();
  if (v.length > max) return fail(`${field} must be at most ${max} characters`, `INVALID_${field.toUpperCase()}`);
  return { ok: true, value: v || null };
}

export function parseUsd(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value.replace(/[$,\s]/g, '')) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Validate a create (partial=false) or edit (partial=true) body. On edit only
 * the keys present are returned.
 */
export function validateFundraiserFields(
  body: Record<string, unknown>,
  options: { partial?: boolean; now?: Date } = {}
): { ok: true; value: Partial<FundraiserFields> } | Fail {
  const partial = options.partial === true;
  const now = options.now ?? new Date();
  const out: Partial<FundraiserFields> = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);

  if (!partial || has('title')) {
    if (typeof body.title !== 'string' || body.title.trim().length < 3) {
      return fail('title is required (3-120 characters)', 'INVALID_TITLE');
    }
    const title = body.title.trim();
    if (title.length > 120) return fail('title must be at most 120 characters', 'INVALID_TITLE');
    out.title = title;
  }

  if (!partial || has('goal_usd')) {
    const goal = parseUsd(body.goal_usd);
    if (goal === null || goal < 1) return fail('goal_usd is required: a goal of at least 1 USD', 'INVALID_GOAL');
    if (goal > MAX_GOAL_USD) return fail('goal_usd must be at most 100,000,000 USD', 'INVALID_GOAL');
    out.goal_usd = goal;
  }

  if (!partial || has('story')) {
    const story = optText(body.story, 'story', 20000);
    if (!story.ok) return story;
    out.story = story.value ?? '';
  }

  for (const [field, max] of [['summary', 280], ['beneficiary', 120]] as const) {
    if (!partial || has(field)) {
      const r = optText(body[field], field, max);
      if (!r.ok) return r;
      out[field] = r.value;
    }
  }

  if (!partial || has('category')) {
    const raw = body.category === undefined || body.category === null || body.category === '' ? 'other' : body.category;
    if (typeof raw !== 'string' || !(FUNDRAISER_CATEGORIES as readonly string[]).includes(raw)) {
      return fail(`category must be one of: ${FUNDRAISER_CATEGORIES.join(', ')}`, 'INVALID_CATEGORY');
    }
    out.category = raw as FundraiserCategory;
  }

  if (!partial || has('image_url')) {
    const r = optText(body.image_url, 'image_url', 1000);
    if (!r.ok) return r;
    if (r.value) {
      let url: URL;
      try {
        url = new URL(r.value);
      } catch {
        return fail('image_url must be an https URL', 'INVALID_IMAGE_URL');
      }
      if (url.protocol !== 'https:' || url.username || url.password) {
        return fail('image_url must be an https URL', 'INVALID_IMAGE_URL');
      }
      out.image_url = url.toString();
    } else {
      out.image_url = null;
    }
  }

  if (!partial || has('ends_at')) {
    if (body.ends_at === undefined || body.ends_at === null || body.ends_at === '') {
      out.ends_at = null;
    } else {
      const d = new Date(String(body.ends_at));
      if (Number.isNaN(d.getTime())) return fail('ends_at must be a date', 'INVALID_ENDS_AT');
      if (d.getTime() <= now.getTime()) return fail('ends_at must be in the future', 'INVALID_ENDS_AT');
      out.ends_at = d.toISOString();
    }
  }

  return { ok: true, value: out };
}

export interface DonationInput {
  amount: number;
  donor_name: string | null;
  donor_email: string;
  message: string | null;
  is_anonymous: boolean;
}

export function validateDonationInput(body: Record<string, unknown>): { ok: true; value: DonationInput } | Fail {
  const amount = parseUsd(body.amount);
  if (amount === null || amount < MIN_DONATION_USD) {
    return fail(`amount must be at least ${MIN_DONATION_USD} USD`, 'INVALID_AMOUNT');
  }
  if (amount > MAX_DONATION_USD) return fail('amount must be at most 100,000 USD', 'INVALID_AMOUNT');

  const email = typeof body.donor_email === 'string' ? body.donor_email.trim().toLowerCase() : '';
  if (!isValidEmail(email)) return fail('A valid email is required for your receipt', 'INVALID_EMAIL');

  const name = optText(body.donor_name, 'donor_name', 80);
  if (!name.ok) return name;
  const message = optText(body.message, 'message', 500);
  if (!message.ok) return message;

  return {
    ok: true,
    value: {
      amount,
      donor_email: email,
      donor_name: name.value,
      message: message.value,
      is_anonymous: body.is_anonymous === true || body.is_anonymous === 'true',
    },
  };
}

/** Is the campaign taking donations right now? */
export function acceptsDonations(f: { status: string; ends_at: string | null }, now = new Date()): boolean {
  if (f.status !== 'active') return false;
  if (f.ends_at && new Date(f.ends_at).getTime() <= now.getTime()) return false;
  return true;
}
