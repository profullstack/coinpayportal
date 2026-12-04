import 'server-only';
import { getSupabaseAdmin } from '../supabase/server';
import { getConnection, getConnectionCredential } from './sync';
import { isPlaidEnabled } from './provider';
import {
  listPlaidStatements,
  downloadPlaidStatement,
  refreshPlaidStatements,
  PlaidError,
  StatementSizeLimitError,
} from './plaid';
import { importStatement, maxStatementBytes, StatementError } from './statements';
import { isVaultError } from '../vault/vault-service';

const table = 'finance_plaid_statement_feeds';
export const statementFeedsEnabled = () =>
  isPlaidEnabled() &&
  process.env.FINANCES_PLAID_STATEMENTS_ENABLED === 'true' &&
  process.env.FINANCES_STATEMENT_IMPORTS_ENABLED !== 'false';
const day = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
export function initialRange(now = new Date()) {
  const start = new Date(now);
  start.setUTCFullYear(start.getUTCFullYear() - 2);
  return { from: iso(start), through: iso(now) };
}
export function nextRange(through: string, now = new Date()) {
  const start = new Date(Date.parse(through + 'T00:00:00Z') + day);
  if (now.getTime() - start.getTime() < 30 * day) return null;
  // A long-disconnected feed catches up in bounded windows.
  return {
    from: iso(start),
    through: iso(new Date(Math.min(now.getTime() - day, start.getTime() + 30 * day))),
  };
}
export async function feedStates(merchant: string) {
  const q = await getSupabaseAdmin()
    .from(table)
    .select('connection_id,status')
    .eq('merchant_id', merchant);
  if (q.error) throw Error('Could not read statement settings');
  return q.data ?? [];
}
export async function setFeed(merchant: string, id: string, enabled: boolean) {
  const db = getSupabaseAdmin();
  const connection = await getConnection(id, merchant);
  if (!connection || connection.provider !== 'plaid' || (enabled && !connection.is_active))
    throw Error('Plaid connection unavailable');
  if (enabled && !statementFeedsEnabled()) throw Error('Statement retrieval is disabled');
  const q = enabled
    ? await db
        .from(table)
        .upsert(
          { connection_id: id, merchant_id: merchant, refreshed_through: iso(new Date()) },
          { onConflict: 'connection_id', ignoreDuplicates: true }
        )
        .select('connection_id')
    : await db.from(table).delete().eq('merchant_id', merchant).eq('connection_id', id);
  if (q.error) throw Error('Could not update statement consent');
  return Boolean(q.data?.length);
}

export async function pollOneStatementFeed() {
  if (!statementFeedsEnabled()) return;
  const db = getSupabaseAdmin();
  const now = new Date();
  const due = await db
    .from(table)
    .select('*')
    .lte('next_check', now.toISOString())
    .order('next_check')
    .limit(1)
    .maybeSingle();
  if (due.error) throw Error('Could not read pending statement feeds');
  const f = due.data;
  if (!f) return;
  const lease = new Date(+now + 10 * 60000).toISOString();
  const scope = () =>
    db
      .from(table)
      .select('connection_id')
      .eq('connection_id', f.connection_id)
      .eq('merchant_id', f.merchant_id)
      .eq('consent_at', f.consent_at)
      .eq('next_check', lease);
  const update = (values: Record<string, unknown>) =>
    db
      .from(table)
      .update(values)
      .eq('connection_id', f.connection_id)
      .eq('merchant_id', f.merchant_id)
      .eq('consent_at', f.consent_at)
      .eq('next_check', lease);
  const claim = await db
    .from(table)
    .update({ next_check: lease })
    .eq('connection_id', f.connection_id)
    .eq('consent_at', f.consent_at)
    .eq('next_check', f.next_check)
    .select('connection_id')
    .maybeSingle();
  if (claim.error) throw Error('Could not claim statement work');
  if (!claim.data) return;
  const finish = async (status: string, minutes: number) => {
    const r = await update({
      status,
      next_check: new Date(Date.now() + minutes * 60000).toISOString(),
    });
    if (r.error) throw Error('Could not save statement status');
  };
  try {
    const c = await getConnection(f.connection_id, f.merchant_id);
    if (!c?.is_active || c.lifecycle_state === 'disconnected' || c.provider !== 'plaid') {
      await setFeed(f.merchant_id, f.connection_id, false);
      return;
    }
    const { credential } = await getConnectionCredential(f.connection_id, f.merchant_id);
    const items = await listPlaidStatements(credential);
    const accounts = await db
      .from('finance_accounts')
      .select('id,external_id')
      .eq('connection_id', f.connection_id);
    if (accounts.error) throw Error('Account mapping unavailable');
    // Older source migrations can leave ambiguous identities. Never guess which account owns a PDF.
    const ids = new Map<string, string | null>();
    for (const a of accounts.data ?? []) {
      ids.set(a.external_id, ids.has(a.external_id) ? null : a.id);
    }
    const docs = items.accounts
      .filter((a) => a.account_type === 'depository')
      .flatMap((a) => a.statements.map((s) => ({ account: ids.get(a.account_id), s })));
    let imported = 0,
      pending = false,
      missingAccount = false,
      rejected = false;
    for (const { account, s } of docs) {
      if (!account) {
        missingAccount = true;
        continue;
      }
      if (
        !Number.isInteger(s.year) ||
        s.year < 2010 ||
        s.year > 9999 ||
        !Number.isInteger(s.month) ||
        s.month < 1 ||
        s.month > 12 ||
        !s.statement_id
      )
        continue;
      const seen = await db
        .from('finance_plaid_statement_receipts')
        .select('outcome')
        .eq('connection_id', f.connection_id)
        .eq('provider_id', s.statement_id)
        .maybeSingle();
      if (seen.error) throw Error('Receipt unavailable');
      if (seen.data) {
        if (seen.data.outcome === 'rejected') rejected = true;
        continue;
      }
      if (imported >= 3) {
        pending = true;
        break;
      }
      if (!(await scope().maybeSingle()).data) return;
      const period = s.year + '-' + String(s.month).padStart(2, '0');
      let statementId: string | null = null;
      try {
        const bytes = await downloadPlaidStatement(credential, s.statement_id, maxStatementBytes());
        if (!(await scope().maybeSingle()).data) return;
        const result = await importStatement({
          merchantId: f.merchant_id,
          accountId: account,
          bytes,
          timezone: 'UTC',
          period,
          provenance: 'plaid_issuer',
          institutionLabel: items.institution_name,
          originalFilename: 'statement-' + period + '.pdf',
          notes:
            'Filed by the issuer statement month supplied by Plaid. The exact cycle dates are printed in the PDF.',
        });
        statementId = result.statement.id;
      } catch (e) {
        if (
          !(e instanceof StatementSizeLimitError) &&
          (!(e instanceof StatementError) || e.code !== 'document_rejected')
        )
          throw e;
        rejected = true;
      }
      const receipt = await db.from('finance_plaid_statement_receipts').upsert(
        {
          connection_id: f.connection_id,
          provider_id: s.statement_id,
          statement_id: statementId,
          outcome: statementId ? 'filed' : 'rejected',
        },
        { onConflict: 'connection_id,provider_id' }
      );
      if (receipt.error) throw Error('Could not save statement receipt');
      imported++;
    }
    const range = nextRange(f.refreshed_through, now);
    if (range && !pending && !f.refresh_uncertain) {
      // Reserve the billing window before the external call. A lost response never triggers a second charge.
      const reserve = await update({
        refreshed_through: range.through,
        refresh_uncertain: true,
        status: 'refresh_needs_review',
      })
        .eq('refreshed_through', f.refreshed_through)
        .select('connection_id')
        .maybeSingle();
      if (reserve.error || !reserve.data) return;
      try {
        await refreshPlaidStatements(credential, range.from, range.through);
      } catch {
        await finish('refresh_needs_review', 1440);
        return;
      }
      const clear = await update({ refresh_uncertain: false });
      if (clear.error) throw Error('Could not confirm refresh');
    }
    await finish(
      f.refresh_uncertain
        ? 'refresh_needs_review'
        : pending
          ? 'backfilling'
          : missingAccount
            ? 'sync_accounts'
            : rejected
              ? 'review_pdf'
              : docs.length
                ? 'up_to_date'
                : 'awaiting_statements',
      pending ? 2 : missingAccount ? 30 : 1440
    );
  } catch (e) {
    const status = isVaultError(e)
      ? 'unlock_vault'
      : e instanceof PlaidError && e.requiresRelink
        ? 'reconnect'
        : e instanceof PlaidError &&
            [
              'PRODUCTS_NOT_SUPPORTED',
              'PRODUCT_NOT_ENABLED',
              'ADDITIONAL_CONSENT_REQUIRED',
            ].includes(e.code ?? '')
          ? 'issuer_or_consent_unavailable'
          : 'retry_later';
    await finish(status, status === 'unlock_vault' ? 30 : status === 'retry_later' ? 60 : 1440);
  }
}
