import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { requireFinanceAccess } from '@/lib/finances/access';
import { financeJson, financeError, financeErrorFromException, isUuid } from '@/lib/finances/api';
import { getStatement, readStatementBytes } from '@/lib/finances/statements';
import {
  extractSummaryPages,
  statementFacts,
  packetHash,
  analyzePacket,
  type Packet,
} from '@/lib/finances/statement-advisor';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { auditFinance } from '@/lib/finances/audit';
export const maxDuration = 240;

export async function POST(req: NextRequest) {
  const g = await requireFinanceAccess(req, 'finance.read', { write: true });
  if (g instanceof NextResponse) return g;
  if (g.role !== 'owner')
    return financeError('forbidden', 'Only the account owner can request statement analysis.', 403);
  const b = await req.json().catch(() => null);
  if (
    !['preview', 'analyze'].includes(b?.action) ||
    !Array.isArray(b.ids) ||
    !b.ids.length ||
    b.ids.length > 12 ||
    !b.ids.every(isUuid) ||
    new Set(b.ids).size !== b.ids.length
  )
    return financeError('invalid_request', 'Choose one to twelve distinct statements.', 400);
  const key = req.headers.get('x-c0mpute-key') ?? '';
  if (
    b.action === 'analyze' &&
    (b.consent !== true || !isUuid(b.approvalId) || !b.digest || !/^\S{12,512}$/.test(key))
  )
    return financeError(
      'invalid_request',
      'Review the figures and approve the c0mpute charge.',
      400
    );
  try {
    const packet: Packet = [];
    const localAccounts = new Map<string, number>();
    for (const id of b.ids) {
      const s = await getStatement(id, g.id);
      if (!s) return financeError('not_found', 'Statement not found.', 404);
      const account = await getSupabaseAdmin()
        .from('finance_accounts')
        .select('currency')
        .eq('id', s.account_id)
        .single();
      if (account.error) throw Error('Account currency unavailable');
      const curr = String(account.data.currency || '');
      const { bytes } = await readStatementBytes(s);
      let facts: ReturnType<typeof statementFacts> = [];
      try {
        facts = statementFacts(await extractSummaryPages(bytes));
      } catch {
        /* show the gap in the review */
      }
      if (!localAccounts.has(s.account_id)) localAccounts.set(s.account_id, localAccounts.size + 1);
      packet.push({
        statement: packet.length + 1,
        account: localAccounts.get(s.account_id)!,
        period: s.period_start.slice(0, 10) + ' / ' + s.period_end.slice(0, 10),
        currency: /^[A-Z]{3}$/.test(curr) ? curr : 'unknown',
        facts,
      });
    }
    const digest = packetHash(packet);
    if (b.action === 'preview') return financeJson({ packet, digest, approvalId: randomUUID() });
    if (digest !== b.digest)
      return financeError('idempotency_conflict', 'Figures changed. Review them again.', 409);
    if (!packet.some((s) => s.facts.length))
      return financeError(
        'invalid_request',
        'No supported statement summary figures found. No paid request was sent.',
        422
      );
    const reservation = await getSupabaseAdmin()
      .from('finance_statement_analysis_requests')
      .insert({ merchant_id: g.id, approval_id: b.approvalId });
    if (reservation.error?.code === '23505')
      return financeError(
        'idempotency_conflict',
        'This approval was already sent. Check your c0mpute activity before starting a new review.',
        409
      );
    if (reservation.error) throw Error('Could not reserve this request');
    await auditFinance(g, 'statement.advisor.approved', 'statement', null, {
      statements: packet.length,
    });
    const result = await analyzePacket(packet, key);
    return financeJson(result, result.status);
  } catch (e) {
    return financeErrorFromException(e, 'Statement analysis unavailable');
  }
}
