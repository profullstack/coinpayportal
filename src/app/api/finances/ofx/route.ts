import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { requireFinanceAccess } from '@/lib/finances/access';
import { financeError, financeJson, type FinanceErrorCode } from '@/lib/finances/api';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import {
  OFX_MAX_BYTES, OFX_MAX_ROWS, OfxInputError, parseOfx, renderOfx, validOfxDate, type OfxExportData,
} from '@/lib/finances/ofx-format';
import type { OfxPreview } from '@/lib/finances/ofx-contract';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_KEY = /^[0-9a-f]{64}$/;

const databaseErrors: Record<string, [FinanceErrorCode, string, number]> = {
  ofx_account_unavailable: ['not_found', 'That account is unavailable for this statement currency.', 404],
  ofx_existing_mapping: ['identity_review_required', 'This statement account has already been matched to a ledger account.', 409],
  ofx_duplicate_mapping: ['invalid_request', 'Choose a different ledger account for each statement account.', 400],
  ofx_batch_unavailable: ['not_found', 'That preview expired or the import is unavailable. Preview the file again.', 404],
  ofx_unsupported: ['invalid_request', 'This file includes unsupported rows. Export the supported bank or card statements separately.', 400],
  ofx_review_required: ['identity_review_required', 'Reopen the preview and choose what to do with every uncertain row before saving.', 409],
  ofx_edited_correction: ['identity_review_required', 'This correction would remove a reviewed transaction. Review the original in the ledger and skip this correction in the file.', 409],
};

function failed(error: unknown) {
  if (error instanceof OfxInputError) return financeError('invalid_request', error.message, 400);
  const message = (error as { message?: string } | null)?.message ?? '';
  const match = databaseErrors[message];
  if (match) return financeError(...match);
  return financeError('storage_error', 'Could not complete the statement operation. Try again.', 500);
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function boundedBody(req: NextRequest, max: number): Promise<Uint8Array> {
  if (!req.body || Number(req.headers.get('content-length')) > max) {
    throw new OfxInputError('The request is missing a body or is too large.');
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let len = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      len += chunk.value.byteLength;
      if (len > max) {
        await reader.cancel();
        throw new OfxInputError('The request is too large.');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, len);
}

export async function GET(req: NextRequest) {
  const auth = await requireFinanceAccess(req, 'finance.read');
  if (auth instanceof NextResponse) return auth;
  const db = getSupabaseAdmin();
  try {
    const params = req.nextUrl.searchParams;
    if (params.get('action') === 'export') {
      const accountId = params.get('accountId');
      const from = params.get('from') ?? '';
      const to = params.get('to') ?? '';
      if (!uuid(accountId) || !validOfxDate(from) || !validOfxDate(to) || from > to || to.startsWith('9999')) {
        return financeError('invalid_request', 'Choose one account and a valid inclusive date range.', 400);
      }
      const { data, error } = await db.rpc('finance_ofx_export', {
        p_owner: auth.id, p_account: accountId, p_start: from, p_end: to,
      });
      if (error) throw error;
      if (!data) return financeError('not_found', 'That bank or card account is unavailable.', 404);
      const statement = data as OfxExportData;
      if (statement.rows.length > OFX_MAX_ROWS) {
        return financeError('invalid_request', 'Export a shorter period with at most 5,000 transactions.', 400);
      }
      const output = renderOfx(statement);
      if (Buffer.byteLength(output) > OFX_MAX_BYTES) {
        return financeError('invalid_request', 'Export a shorter period to keep the statement under 2 MiB.', 400);
      }
      return new NextResponse(output, {
        headers: {
          'Content-Type': 'application/x-ofx; charset=utf-8',
          'Content-Disposition': 'attachment; filename="coinpay-statement.ofx"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    if (params.has('action')) return financeError('invalid_request', 'Unknown statement operation.', 400);
    const { data, error } = await db.from('finance_ofx_batches')
      .select('result, committed_at, undone_at')
      .eq('owner_id', auth.id).not('committed_at', 'is', null)
      .order('committed_at', { ascending: false }).limit(30);
    if (error) throw error;
    return financeJson({ batches: (data ?? []).map((batch) => ({
      ...batch.result, committedAt: batch.committed_at, undoneAt: batch.undone_at,
    })) });
  } catch (error) {
    return failed(error);
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireFinanceAccess(req, 'finance.write', { write: true });
  if (auth instanceof NextResponse) return auth;
  const db = getSupabaseAdmin();
  try {
    if (req.nextUrl.searchParams.get('action') === 'preview') {
      const bytes = await boundedBody(req, OFX_MAX_BYTES);
      const key = await db.rpc('finance_ofx_identity', { p_owner: auth.id });
      if (key.error || typeof key.data !== 'string') throw key.error;
      const document = parseOfx(bytes, auth.id, key.data);
      const review = await db.rpc('finance_ofx_review', { p_owner: auth.id, p_document: document, p_mapping: {} });
      if (review.error) throw review.error;
      // Retain only normalized preview data. Expired unfinished previews are
      // pruned on the owner's next upload.
      const expired = await db.from('finance_ofx_batches').delete().eq('owner_id', auth.id)
        .is('committed_at', null).lt('created_at', new Date(Date.now() - 30 * 60_000).toISOString());
      if (expired.error) throw expired.error;
      const { data, error } = await db.from('finance_ofx_batches')
        .insert({ owner_id: auth.id, actor_id: auth.actorId, document, mapping: {}, review: review.data })
        .select('id, review_token').single();
      if (error) throw error;
      return financeJson({ ...review.data, id: data.id, reviewToken: data.review_token } as OfxPreview, 201);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.from(await boundedBody(req, 192 * 1024)).toString('utf8'));
    } catch (error) {
      if (error instanceof OfxInputError) throw error;
      throw new OfxInputError('Send a valid JSON request.');
    }
    if (!record(body) || !uuid(body.id)) throw new OfxInputError('Choose a valid statement preview or import.');
    if (body.action === 'undo') {
      if (body.confirm !== true) throw new OfxInputError('Confirm undoing this statement import.');
      const { data, error } = await db.rpc('finance_ofx_undo', { p_owner: auth.id, p_batch: body.id });
      if (error) throw error;
      return financeJson(data);
    }
    if (!uuid(body.reviewToken)) throw new OfxInputError('Provide the review token from the latest preview.');
    if (body.action === 'map') {
      if (!record(body.mapping) || Object.keys(body.mapping).length > 32
        || Object.entries(body.mapping).some(([key, value]) => !SOURCE_KEY.test(key) || (value !== 'new' && !uuid(value)))) {
        throw new OfxInputError('Choose a valid ledger account for each statement account.');
      }
      const batch = await db.from('finance_ofx_batches').select('document')
        .eq('id', body.id).eq('owner_id', auth.id).eq('actor_id', auth.actorId).eq('review_token', body.reviewToken)
        .is('committed_at', null).gte('created_at', new Date(Date.now() - 30 * 60_000).toISOString()).maybeSingle();
      if (batch.error) throw batch.error;
      if (!batch.data) return failed({ message: 'ofx_batch_unavailable' });
      const keys = new Set(batch.data.document.accounts.map((a: { key: string }) => a.key));
      if (Object.keys(body.mapping).some((key) => !keys.has(key))) {
        throw new OfxInputError('Only accounts in this preview can be matched.');
      }
      const review = await db.rpc('finance_ofx_review', {
        p_owner: auth.id, p_document: batch.data.document, p_mapping: body.mapping,
      });
      if (review.error) throw review.error;
      const reviewToken = randomUUID();
      const updated = await db.from('finance_ofx_batches').update({ review: review.data, mapping: body.mapping, review_token: reviewToken })
        .eq('id', body.id).eq('owner_id', auth.id).eq('actor_id', auth.actorId).eq('review_token', body.reviewToken)
        .is('committed_at', null).select('id').maybeSingle();
      if (updated.error) throw updated.error;
      if (!updated.data) return failed({ message: 'ofx_batch_unavailable' });
      return financeJson({ ...review.data, id: body.id, reviewToken } as OfxPreview);
    }
    if (body.action !== 'commit' || body.confirm !== true) throw new OfxInputError('Confirm saving this statement import.');
    const decisions = body.decisions ?? {};
    if (!record(decisions) || Object.keys(decisions).length > OFX_MAX_ROWS
      || Object.entries(decisions).some(([row, decision]) => !/^[1-9]\d{0,3}$/.test(row)
        || Number(row) > OFX_MAX_ROWS || (decision !== 'import' && decision !== 'skip'))) {
      throw new OfxInputError('Choose Import or Skip for each uncertain transaction.');
    }
    const { data, error } = await db.rpc('finance_ofx_commit', {
      p_owner: auth.id, p_actor: auth.actorId, p_batch: body.id, p_review: body.reviewToken, p_decisions: decisions,
    });
    if (error) throw error;
    if (data.changed) {
      const reviewToken = randomUUID();
      const updated = await db.from('finance_ofx_batches').update({ review: data.review, review_token: reviewToken })
        .eq('id', body.id).eq('owner_id', auth.id).eq('actor_id', auth.actorId).eq('review_token', body.reviewToken)
        .is('committed_at', null).select('id').maybeSingle();
      if (updated.error) throw updated.error;
      if (!updated.data) return failed({ message: 'ofx_batch_unavailable' });
      return financeJson({
        error: { code: 'identity_review_required', message: 'The ledger changed during review. Check the updated matches before saving.', retryable: false },
        preview: { ...data.review, id: body.id, reviewToken } as OfxPreview,
      }, 409);
    }
    return financeJson(data);
  } catch (error) {
    return failed(error);
  }
}
