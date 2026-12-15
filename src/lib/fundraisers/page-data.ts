// Server components only: reads with the service role key.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  FUNDRAISER_COLUMNS,
  creditFundraiserFromCheckoutSession,
  listUpdates,
  loadFundraiserBySlug,
  organizerName,
  publicFundraiser,
  recentDonations,
  type FundraiserRow,
  type PublicFundraiser,
} from './service';
import { FUNDRAISER_CATEGORIES, PUBLIC_STATUSES } from './validate';

function db(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? createClient(url, key) : null;
}

export async function listPublicFundraisers(opts: { category?: string | null; limit?: number } = {}): Promise<PublicFundraiser[]> {
  const supabase = db();
  if (!supabase) return [];
  let query = supabase
    .from('fundraisers')
    .select(FUNDRAISER_COLUMNS)
    .eq('status', 'active')
    .order('updated_at', { ascending: false })
    .limit(opts.limit ?? 48);
  if (opts.category && (FUNDRAISER_CATEGORIES as readonly string[]).includes(opts.category)) {
    query = query.eq('category', opts.category);
  }
  const { data } = await query;
  const rows = (data ?? []) as FundraiserRow[];
  const ids = Array.from(new Set(rows.map((r) => r.business_id)));
  const names = new Map<string, string>();
  if (ids.length) {
    const { data: biz } = await supabase.from('businesses').select('id, name').in('id', ids);
    (biz ?? []).forEach((b) => names.set(b.id as string, b.name as string));
  }
  return rows.map((r) => publicFundraiser(r, names.get(r.business_id) ?? null));
}

/** Everything /fund/[slug] renders. Removed campaigns read as not found. */
export async function getFundraiserPage(slug: string, thanksSessionId?: string | null) {
  const supabase = db();
  if (!supabase) return null;
  if (thanksSessionId) await creditFundraiserFromCheckoutSession(supabase, thanksSessionId);
  const row = await loadFundraiserBySlug(supabase, slug);
  if (!row || !PUBLIC_STATUSES.includes(row.status)) return null;
  const [organizer, donations, updates] = await Promise.all([
    organizerName(supabase, row.business_id),
    recentDonations(supabase, row.id, 50),
    listUpdates(supabase, row.id),
  ]);
  return { fundraiser: publicFundraiser(row, organizer), donations, updates };
}
