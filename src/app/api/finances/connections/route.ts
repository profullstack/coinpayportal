import { NextRequest, NextResponse } from 'next/server';
import { requireFinanceAccess } from '@/lib/finances/access';
import { listConnections, createConnection } from '@/lib/finances/sync';
import { hasVault, merchantUnlocked, VaultMissingError } from '@/lib/vault/vault-service';
import { claimSetupToken, redactAccessUrl, ClaimError, decodeSetupToken, assertAllowedProviderUrl } from '@/lib/finances/simplefin';
import { feedStates, statementFeedsEnabled } from '@/lib/finances/statement-feed';
import { isPlaidEnabled, isProviderEnabled } from '@/lib/finances/provider';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { auditFinance, findReceipt } from '@/lib/finances/audit';
import { idempotencyKeyFrom } from '@/lib/finances/api';

export const dynamic = 'force-dynamic';

/**
 * GET /api/finances/connections — linked connections and their last sync
 * outcome. Never returns the access URL; there is no route that does.
 */
export async function GET(req: NextRequest) {
  const guard = await requireFinanceAccess(req, 'finance.read');
  if (guard instanceof NextResponse) return guard;

  try {
    return NextResponse.json(
      {
        // `provider_enabled: false` = this deployment no longer syncs that provider.
        connections: (await listConnections(guard.id)).map((c) => ({ ...c, provider_enabled: isProviderEnabled(c.provider) })),
        // Whether to offer the Plaid button at all. Sent with the connections
        // rather than from its own endpoint so the page cannot render a link
        // option in the moment before a second request answers.
        plaidEnabled: isPlaidEnabled(),
        // Only the owner can unlock; a teammate just sees that syncing is paused.
        vault: { unlocked: merchantUnlocked(guard.id), canUnlock: guard.actorId === guard.id },
        issuerStatementsEnabled: statementFeedsEnabled(),
        statementFeeds: statementFeedsEnabled() ? await feedStates(guard.id) : [],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    console.error('[finances/connections] failed', err);
    return NextResponse.json({ error: 'Failed to load connections' }, { status: 500 });
  }
}

/**
 * POST /api/finances/connections — claim a SimpleFIN setup token.
 *
 * Body: `{ setupToken: string, label?: string, protocolVersion?: 1 | 2 }`.
 *
 * The claim is single-use and irreversible: the bridge returns the access URL
 * exactly once and answers 403 to every repeat. So everything that can fail
 * for a local reason — authentication, the encryption key, the database, the
 * destination host, a repeated Idempotency-Key — is checked BEFORE the claim,
 * and the claim and the write are kept adjacent with nothing fallible
 * between them. When the outcome is genuinely unknown (a timeout mid-claim),
 * the response says so and tells the operator to disable the token at the
 * bridge rather than retry it.
 */
export async function POST(req: NextRequest) {
  const guard = await requireFinanceAccess(req, 'finance.connect', { write: true });
  if (guard instanceof NextResponse) return guard;

  let body: { setupToken?: unknown; label?: unknown; protocolVersion?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const setupToken = typeof body.setupToken === 'string' ? body.setupToken.trim() : '';
  if (!setupToken) {
    return NextResponse.json({ error: 'A SimpleFIN setup token is required' }, { status: 400 });
  }
  const protocolVersion = body.protocolVersion === 2 ? 2 : body.protocolVersion === 1 || body.protocolVersion === undefined ? undefined : null;
  if (protocolVersion === null) {
    return NextResponse.json({ error: 'protocolVersion must be 1 or 2' }, { status: 400 });
  }
  const label = typeof body.label === 'string' ? body.label : null;

  // --- preflight: nothing here has spent the token ---------------------------
  // The credential is sealed to the merchant's secrets vault, so the vault
  // must exist before the single-use token is spent. Loading it here also
  // warms the public key the seal needs.
  try {
    if (!(await hasVault('merchant', guard.id))) {
      const missing = new VaultMissingError('merchant');
      return NextResponse.json({ error: `${missing.message}. The token was not used.`, code: missing.code }, { status: 423 });
    }
  } catch {
    return NextResponse.json(
      { error: 'Encrypted storage is unavailable; the token was not used', code: 'storage_error' },
      { status: 503 },
    );
  }
  try {
    assertAllowedProviderUrl(decodeSetupToken(setupToken), { purpose: 'claim' });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Invalid setup token', code: 'claim_rejected' },
      { status: 400 },
    );
  }
  const supabase = getSupabaseAdmin();
  const { error: dbError } = await supabase.from('finance_connections').select('id', { head: true, count: 'exact' }).eq('merchant_id', guard.id);
  if (dbError) {
    return NextResponse.json({ error: 'Storage is unavailable; the token was not used', code: 'storage_error' }, { status: 503 });
  }
  const idempotencyKey = idempotencyKeyFrom(req);
  if (idempotencyKey) {
    const receipt = await findReceipt(guard.id, 'connection.claim', idempotencyKey);
    if (receipt?.object_id) {
      const existing = (await listConnections(guard.id)).find((c) => c.id === receipt.object_id);
      if (existing) return NextResponse.json({ connection: existing, replayed: true }, { status: 200 });
    }
  }

  // --- claim ----------------------------------------------------------------
  let accessUrl: string;
  try {
    accessUrl = await claimSetupToken(setupToken);
  } catch (err) {
    if (err instanceof ClaimError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.outcome === 'unknown' ? 'claim_outcome_unknown' : 'claim_rejected',
          tokenState: err.outcome,
        },
        { status: err.outcome === 'unknown' ? 502 : 400 },
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not claim the setup token', code: 'claim_rejected' },
      { status: 400 },
    );
  }

  try {
    const connection = await createConnection({
      merchantId: guard.id,
      accessUrl,
      label,
      protocolVersion,
    });
    await auditFinance(guard, 'connection.claim', 'connection', connection.id, {
      provider: 'simplefin',
      protocolVersion: protocolVersion ?? 1,
      idempotencyKey: idempotencyKey ?? null,
    });
    // A first linked bank turns the default reports (daily summary, weekly
    // digest) on, to the owner's own address, unless they opted out before.
    // Never fails the link.
    const { ensureDefaultReports } = await import('@/lib/finances/daily-subscriptions');
    await ensureDefaultReports(guard.id);
    return NextResponse.json({ connection }, { status: 201 });
  } catch (err) {
    console.error('[finances/connections] claimed but could not store', redactAccessUrl(String(err)));
    return NextResponse.json(
      {
        error:
          'The token was claimed but the credential could not be saved, and a setup token cannot be claimed twice. Disable this token at the bridge, generate a new one and try again.',
        code: 'claim_outcome_unknown',
        tokenState: 'claimed_not_stored',
      },
      { status: 500 },
    );
  }
}
