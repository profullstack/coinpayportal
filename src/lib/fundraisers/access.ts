import type { SupabaseClient } from '@supabase/supabase-js';
import { authenticateRequest, isBusinessAuth, isMerchantAuth } from '@/lib/auth/middleware';
import { verifyBusinessAccess } from '@/lib/wallets/supported-coins';
import type { FundraiserRow } from './service';

export type Caller =
  | { kind: 'merchant'; merchantId: string }
  | { kind: 'business'; merchantId: string; businessId: string };

/** Who is calling, or null when the request carries no valid credential. */
export async function callerFrom(supabase: SupabaseClient, authHeader: string | null): Promise<Caller | null> {
  if (!authHeader) return null;
  const auth = await authenticateRequest(supabase, authHeader);
  if (!auth.success || !auth.context) return null;
  if (isBusinessAuth(auth.context)) {
    return { kind: 'business', merchantId: auth.context.merchantId, businessId: auth.context.businessId };
  }
  if (isMerchantAuth(auth.context)) return { kind: 'merchant', merchantId: auth.context.merchantId };
  return null;
}

export async function isAdmin(supabase: SupabaseClient, merchantId: string): Promise<boolean> {
  const { data } = await supabase.from('merchants').select('is_admin').eq('id', merchantId).maybeSingle();
  return data?.is_admin === true;
}

/** May this caller manage the campaign (edit, post updates, see donor emails)? */
export async function canManage(supabase: SupabaseClient, caller: Caller, f: FundraiserRow): Promise<boolean> {
  if (caller.kind === 'business') return caller.businessId === f.business_id;
  if (caller.merchantId === f.merchant_id) return true;
  const access = await verifyBusinessAccess(supabase, f.business_id, caller.merchantId, 'business.update');
  return access.ok;
}
