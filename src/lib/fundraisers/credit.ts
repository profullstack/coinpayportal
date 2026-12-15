import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Credit a paid session to its fundraiser. Safe to call on every settle event
 * and on any session id: the SQL function ignores sessions that are not a
 * pending donation, not paid, or not on the campaign's business.
 */
export async function creditFundraiserFromCheckoutSession(
  supabase: SupabaseClient,
  sessionId: string
): Promise<boolean> {
  if (!/^cs_[A-Za-z0-9]{16,64}$/.test(sessionId)) return false;
  const { data, error } = await supabase.rpc('fundraiser_credit_donation', { p_session_id: sessionId });
  if (error) {
    console.error('[Fundraisers] credit failed:', error);
    return false;
  }
  return data === true;
}
