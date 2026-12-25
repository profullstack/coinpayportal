import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/admin-guard';
import { vaultErrorBody } from '@/lib/vault/vault-service';
import { auditOperatorVault } from '@/lib/vault/operator-vault-audit';
import { rekeyOperatorVault } from '@/lib/wallets/operator-keys';

/**
 * POST /api/admin/operator-vault/rekey  { record, data_key, current_data_key }
 *
 * Move every operator secret to a NEW vault (new key pair, new data key, new
 * passphrase) built in the browser; the passphrase never reaches us. Needs the
 * current vault unlocked AND its data key (current_data_key), so an admin login alone
 * cannot take the vault over. The old vault row and the old ciphertexts are kept
 * (operator_rekey_backup), so the old passphrase can restore until dropped.
 */
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard instanceof NextResponse) return guard;
  let body: { record?: unknown; data_key?: string; current_data_key?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON' }, { status: 400 });
  }
  if (!body.current_data_key) {
    await auditOperatorVault(req, guard.id, 'rekey_refused', { reason: 'no current passphrase' });
    return NextResponse.json({ success: false, error: 'Enter the current passphrase to re-key' }, { status: 400 });
  }
  try {
    const result = await rekeyOperatorVault(body.record, body.data_key ?? '', body.current_data_key);
    await auditOperatorVault(req, guard.id, 'rekey');
    console.log(`[operator-vault] re-keyed by admin ${guard.id}: ${JSON.stringify(result)}`);
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    const v = vaultErrorBody(err);
    if (v) return NextResponse.json(v.body, { status: v.status });
    const msg = err instanceof Error ? err.message : 'Re-key failed';
    await auditOperatorVault(req, guard.id, 'rekey_refused', { reason: msg.slice(0, 120) });
    return NextResponse.json({ success: false, error: /Wrong key/i.test(msg) ? 'Wrong current passphrase' : msg }, { status: 400 });
  }
}
