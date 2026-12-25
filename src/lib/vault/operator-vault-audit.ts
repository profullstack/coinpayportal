import type { NextRequest } from 'next/server';
import { recordAuditEvent } from '@/lib/audit/log';
import { getClientIp } from '@/lib/web-wallet/client-ip';
import { getSupabaseAdmin } from '@/lib/supabase/server';

export type OperatorVaultAction = 'rekey' | 'rekey_refused' | 'restore' | 'drop_backup' | 'passphrase_change' | 'unlock' | 'unlock_refused' | 'lock';

/**
 * Leave a trace of who touched the operator vault, in the audit log and the app log. The 2026-12-24 re-key could not
 * be attributed: it was only logged to a container that no longer existed. Never throws; never holds a key.
 */
export async function auditOperatorVault(req: NextRequest, adminId: string, action: OperatorVaultAction, detail: Record<string, unknown> = {}): Promise<void> {
  const ip = getClientIp(req);
  if (action !== 'unlock' && action !== 'lock') console.error(`[ALERT] coinpayportal: operator vault ${action} by admin ${adminId} from ${ip}`);
  await recordAuditEvent(getSupabaseAdmin(), {
    action: `operator_vault.${action}`,
    actorType: 'merchant',
    actorId: adminId,
    subjectType: 'operator_vault',
    subjectId: 'coinpay',
    detail: { ...detail, from_ip: ip },
  });
}
