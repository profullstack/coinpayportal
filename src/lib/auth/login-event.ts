import type { SupabaseClient } from '@supabase/supabase-js';
import { recordAuditEvent } from '@/lib/audit/log';

/** How the merchant proved who they are. */
export type LoginMethod = 'password' | 'passphrase' | 'passkey' | 'cli';

/**
 * Record one successful sign-in as `auth.login` in the audit log.
 *
 * `merchants.last_login_at` keeps only the latest sign-in, so "how many logins
 * yesterday" had no answer. The nightly CoinPay report counts these rows.
 * Never throws (see recordAuditEvent): a failed write cannot fail a sign-in.
 */
export async function recordLogin(
  supabase: SupabaseClient,
  merchantId: string,
  method: LoginMethod,
): Promise<void> {
  await recordAuditEvent(supabase, {
    action: 'auth.login',
    actorType: 'merchant',
    actorId: merchantId,
    subjectType: 'merchant',
    subjectId: merchantId,
    merchantId,
    detail: { method },
  });
}
