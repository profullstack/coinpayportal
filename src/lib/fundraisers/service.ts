import type { SupabaseClient } from '@supabase/supabase-js';
import { eligibleMethods, generateSessionId } from '@/lib/checkout/sessions';
import { acceptsDonations, type DonationInput } from './validate';

/**
 * Fundraisers (GoFundMe-style campaigns).
 *
 * A donation is a hosted checkout session on the campaign's own business, so
 * the donor can pay with any coin that business receives (or PayPal) and the
 * money settles to the creator's wallets like any other CoinPay payment. A
 * pending fundraiser_donations row is written beside the session; when the
 * session is paid, lib/checkout/settle.ts calls creditFundraiserFromCheckoutSession,
 * which runs the fundraiser_credit_donation() SQL function (one transaction,
 * idempotent, checks the session's business matches the campaign's).
 */

export const DONATION_SESSION_MINUTES = 60;

export interface FundraiserRow {
  id: string;
  slug: string;
  merchant_id: string;
  business_id: string;
  title: string;
  summary: string | null;
  story: string;
  beneficiary: string | null;
  category: string;
  image_url: string | null;
  goal_usd: number | string;
  raised_usd: number | string;
  donation_count: number;
  status: 'pending_review' | 'active' | 'paused' | 'closed' | 'rejected' | 'removed';
  ends_at: string | null;
  review_note: string | null;
  reviewed_at: string | null;
  submitted_at: string;
  created_at: string;
  updated_at: string;
}

export const FUNDRAISER_COLUMNS =
  'id, slug, merchant_id, business_id, title, summary, story, beneficiary, category, image_url, goal_usd, raised_usd, donation_count, status, ends_at, review_note, reviewed_at, submitted_at, created_at, updated_at';

export function appUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || 'https://coinpayportal.com').replace(/\/$/, '');
}

/** The shape anyone may see. No merchant or business ids. */
export function publicFundraiser(row: FundraiserRow, organizer: string | null) {
  const goal = Number(row.goal_usd);
  const raised = Number(row.raised_usd);
  return {
    slug: row.slug,
    url: `${appUrl()}/fund/${row.slug}`,
    title: row.title,
    summary: row.summary,
    story: row.story,
    beneficiary: row.beneficiary,
    category: row.category,
    image_url: row.image_url,
    goal_usd: goal,
    raised_usd: raised,
    percent: goal > 0 ? Math.min(100, Math.round((raised / goal) * 1000) / 10) : 0,
    donation_count: row.donation_count,
    status: row.status,
    accepting_donations: acceptsDonations(row),
    ends_at: row.ends_at,
    organizer,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
export type PublicFundraiser = ReturnType<typeof publicFundraiser>;

/** What the organizer (and admins) see: the public view plus review state. */
export function managerFundraiser(row: FundraiserRow, organizer: string | null) {
  return {
    ...publicFundraiser(row, organizer),
    business_id: row.business_id,
    review_note: row.review_note,
    reviewed_at: row.reviewed_at,
    submitted_at: row.submitted_at,
  };
}
export type ManagerFundraiser = ReturnType<typeof managerFundraiser>;

export async function loadFundraiserBySlug(supabase: SupabaseClient, slug: string): Promise<FundraiserRow | null> {
  const { data } = await supabase.from('fundraisers').select(FUNDRAISER_COLUMNS).eq('slug', slug).maybeSingle();
  return (data as FundraiserRow | null) ?? null;
}

export async function organizerName(supabase: SupabaseClient, businessId: string): Promise<string | null> {
  const { data } = await supabase.from('businesses').select('name').eq('id', businessId).maybeSingle();
  return (data?.name as string | undefined) ?? null;
}

/** Paid donations for the public wall: anonymous ones carry no name. */
export async function recentDonations(supabase: SupabaseClient, fundraiserId: string, limit = 25) {
  const { data } = await supabase
    .from('fundraiser_donations')
    .select('amount_usd, donor_name, message, is_anonymous, paid_at')
    .eq('fundraiser_id', fundraiserId)
    .eq('status', 'paid')
    .order('paid_at', { ascending: false })
    .limit(limit);
  return (data ?? []).map((d) => ({
    amount_usd: Number(d.amount_usd),
    name: d.is_anonymous ? 'Anonymous' : (d.donor_name as string | null) || 'Anonymous',
    message: (d.message as string | null) ?? null,
    paid_at: d.paid_at as string,
  }));
}

export async function listUpdates(supabase: SupabaseClient, fundraiserId: string, limit = 20) {
  const { data } = await supabase
    .from('fundraiser_updates')
    .select('id, body, created_at')
    .eq('fundraiser_id', fundraiserId)
    .order('created_at', { ascending: false })
    .limit(limit);
  return (data ?? []) as { id: string; body: string; created_at: string }[];
}

/** Find a free slug: the base, then base-2, base-3 ... */
export async function uniqueSlug(supabase: SupabaseClient, base: string): Promise<string> {
  const root = base.length >= 3 ? base : `fund-${base || 'campaign'}`.replace(/-+$/, '');
  for (let i = 0; i < 50; i++) {
    const candidate = i === 0 ? root : `${root.slice(0, 54)}-${i + 1}`;
    const { data } = await supabase.from('fundraisers').select('id').eq('slug', candidate).maybeSingle();
    if (!data) return candidate;
  }
  return `${root.slice(0, 50)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type DonationCheckoutResult =
  | { success: true; session_id: string; checkout_url: string; expires_at: string }
  | { success: false; status: number; error: string; code?: string };

export async function createDonationCheckout(
  supabase: SupabaseClient,
  fundraiser: FundraiserRow,
  donation: DonationInput
): Promise<DonationCheckoutResult> {
  if (!acceptsDonations(fundraiser)) {
    return { success: false, status: 409, error: 'This fundraiser is not accepting donations', code: 'NOT_ACCEPTING' };
  }

  const { data: business } = await supabase
    .from('businesses')
    .select('id, merchant_id')
    .eq('id', fundraiser.business_id)
    .maybeSingle();
  if (!business?.merchant_id) {
    return { success: false, status: 409, error: 'This fundraiser cannot take donations right now', code: 'NO_BUSINESS' };
  }

  const methods = await eligibleMethods(supabase, {
    business_id: business.id,
    merchant_id: business.merchant_id,
    allowed_methods: null,
  });
  if (methods.length === 0) {
    return {
      success: false,
      status: 409,
      error: 'The organizer has not set up a way to receive donations yet',
      code: 'NO_PAYMENT_METHODS',
    };
  }

  const base = appUrl();
  const id = generateSessionId();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + DONATION_SESSION_MINUTES * 60_000);

  const { error: donationError } = await supabase.from('fundraiser_donations').insert({
    fundraiser_id: fundraiser.id,
    checkout_session_id: id,
    amount_usd: donation.amount,
    donor_name: donation.donor_name,
    donor_email: donation.donor_email,
    message: donation.message,
    is_anonymous: donation.is_anonymous,
    status: 'pending',
  });
  if (donationError) {
    console.error('[Fundraisers] donation insert failed:', donationError);
    return { success: false, status: 500, error: 'Failed to start donation' };
  }

  const { error } = await supabase.from('checkout_sessions').insert({
    id,
    business_id: business.id,
    merchant_id: business.merchant_id,
    amount: donation.amount,
    currency: 'USD',
    description: `Donation: ${fundraiser.title}`.slice(0, 500),
    customer_email: donation.donor_email,
    account_id: donation.donor_email,
    property: `fund/${fundraiser.slug}`,
    metadata: {
      type: 'fundraiser_donation',
      fundraiser_id: fundraiser.id,
      fundraiser_slug: fundraiser.slug,
    },
    success_url: `${base}/fund/${fundraiser.slug}?thanks={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/fund/${fundraiser.slug}`,
    allowed_methods: null,
    expires_in_minutes: DONATION_SESSION_MINUTES,
    status: 'open',
    expires_at: expiresAt.toISOString(),
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  });
  if (error) {
    console.error('[Fundraisers] checkout session insert failed:', error);
    await supabase.from('fundraiser_donations').delete().eq('checkout_session_id', id);
    return { success: false, status: 500, error: 'Failed to start donation' };
  }

  return { success: true, session_id: id, checkout_url: `${base}/checkout/${id}`, expires_at: expiresAt.toISOString() };
}

export { creditFundraiserFromCheckoutSession } from './credit';
