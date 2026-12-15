import type { CoinPayClient } from './client.js';

export interface Fundraiser {
  slug: string;
  url: string;
  title: string;
  summary: string | null;
  story: string;
  beneficiary: string | null;
  category: string;
  image_url: string | null;
  goal_usd: number;
  raised_usd: number;
  percent: number;
  donation_count: number;
  status: 'pending_review' | 'active' | 'paused' | 'closed' | 'rejected' | 'removed';
  /** Organizer/admin views only. */
  review_note?: string | null;
  reviewed_at?: string | null;
  submitted_at?: string;
  accepting_donations: boolean;
  ends_at: string | null;
  organizer: string | null;
  created_at: string;
  updated_at: string;
  business_id?: string;
}

export interface FundraiserDonation {
  id: string;
  checkout_session_id: string;
  amount_usd: number;
  donor_name: string | null;
  donor_email: string;
  message: string | null;
  is_anonymous: boolean;
  status: 'paid' | 'pending';
  paid_method: string | null;
  created_at: string;
  paid_at: string | null;
}

export interface FundraiserFieldsInput {
  title?: string;
  goalUsd?: number;
  story?: string;
  summary?: string | null;
  beneficiary?: string | null;
  category?: string;
  imageUrl?: string | null;
  endsAt?: string | null;
}

export function listFundraisers(
  client: CoinPayClient,
  opts?: { mine?: boolean; category?: string; q?: string; limit?: number; offset?: number }
): Promise<Fundraiser[]>;
export function getFundraiser(
  client: CoinPayClient,
  slug: string
): Promise<{
  fundraiser: Fundraiser;
  donations: { amount_usd: number; name: string; message: string | null; paid_at: string }[];
  updates: { id: string; body: string; created_at: string }[];
  can_manage: boolean;
}>;
export function createFundraiser(
  client: CoinPayClient,
  input: FundraiserFieldsInput & { title: string; goalUsd: number; businessId?: string; slug?: string }
): Promise<Fundraiser>;
export function updateFundraiser(
  client: CoinPayClient,
  slug: string,
  input: FundraiserFieldsInput & { status?: 'active' | 'paused' | 'closed' | 'pending_review' }
): Promise<Fundraiser>;
export function postFundraiserUpdate(client: CoinPayClient, slug: string, text: string): Promise<{ id: string; body: string; created_at: string }>;
export function listFundraiserDonations(client: CoinPayClient, slug: string, opts?: { status?: 'paid' | 'pending' }): Promise<FundraiserDonation[]>;
export function donateToFundraiser(
  client: CoinPayClient,
  slug: string,
  input: { amount: number; email: string; name?: string; message?: string; anonymous?: boolean }
): Promise<{ checkout_url: string; session_id: string; expires_at: string }>;
