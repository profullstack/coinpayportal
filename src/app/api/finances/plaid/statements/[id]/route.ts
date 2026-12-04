import { NextRequest, NextResponse } from 'next/server';
import { requireFinanceAccess } from '@/lib/finances/access';
import { financeJson, financeError, financeErrorFromException, isUuid } from '@/lib/finances/api';
import { getConnection, getConnectionCredential } from '@/lib/finances/sync';
import { createLinkToken, listPlaidStatements, PlaidError } from '@/lib/finances/plaid';
import { initialRange, setFeed, statementFeedsEnabled } from '@/lib/finances/statement-feed';
import { createRefreshJob } from '@/lib/finances/jobs';

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireFinanceAccess(req, 'finance.connect', { write: true });
  if (guard instanceof NextResponse) return guard;
  if (guard.role !== 'owner')
    return financeError('forbidden', 'Only the owner can change document access', 403);
  const { id } = await ctx.params;
  if (!isUuid(id)) return financeError('not_found', 'Connection not found', 404);
  const body = await req.json().catch(() => null);
  try {
    const c = await getConnection(id, guard.id);
    if (!c || c.provider !== 'plaid')
      return financeError('not_found', 'Plaid connection not found', 404);
    if (body?.action === 'stop') {
      await setFeed(guard.id, id, false);
      return financeJson({ enabled: false });
    }
    if (!statementFeedsEnabled() || !c.is_active)
      return financeError('feature_disabled', 'Statement downloads unavailable', 503);
    if (body?.action === 'link') {
      const { credential } = await getConnectionCredential(id, guard.id);
      const session = await createLinkToken({
        clientUserId: guard.id,
        statementUpdate: { accessToken: credential, ...initialRange() },
        webhookUrl: process.env.FINANCES_PLAID_WEBHOOK_URL,
      });
      return financeJson({ linkToken: session.linkToken });
    }
    if (body?.action === 'enable') {
      const { credential } = await getConnectionCredential(id, guard.id);
      try {
        await listPlaidStatements(credential);
      } catch (e) {
        if (!(e instanceof PlaidError) || e.code !== 'PRODUCT_NOT_READY')
          return financeError(
            'provider_error',
            'The bank has not confirmed statement access. Reopen Link or import a PDF.',
            409
          );
      }
      const added = await setFeed(guard.id, id, true);
      // A scheduled feed survives failure to enqueue the optional transaction sync.
      if (added)
        await createRefreshJob({ merchantId: guard.id, connectionId: id, days: 7 }).catch(
          () => undefined
        );
      return financeJson({ enabled: true });
    }
    return financeError('invalid_request', 'Unknown statement action', 400);
  } catch (e) {
    return financeErrorFromException(e, 'Could not change issuer statement access');
  }
}
