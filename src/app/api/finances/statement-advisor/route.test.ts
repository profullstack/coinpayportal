import { beforeEach, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
vi.mock('server-only', () => ({}));
const h = vi.hoisted(() => ({
  access: vi.fn(),
  statement: vi.fn(),
  bytes: vi.fn(),
  extract: vi.fn(),
  send: vi.fn(),
  insert: vi.fn(),
}));
vi.mock('@/lib/finances/access', () => ({ requireFinanceAccess: h.access }));
vi.mock('@/lib/finances/statements', () => ({
  getStatement: h.statement,
  readStatementBytes: h.bytes,
}));
vi.mock('@/lib/finances/audit', () => ({ auditFinance: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ single: () => ({ data: { currency: 'USD' } }) }) }),
      insert: h.insert,
    }),
  }),
}));
vi.mock('@/lib/finances/statement-advisor', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  extractSummaryPages: h.extract,
  analyzePacket: h.send,
}));
import { POST } from './route';
const id = '00000000-0000-4000-8000-000000000001';
const call = (body: Record<string, unknown>) =>
  POST(
    new NextRequest('https://example.test/api/finances/statement-advisor', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-c0mpute-key': 'test-key-123456' },
      body: JSON.stringify({ ids: [id], ...body }),
    })
  );
beforeEach(() => {
  vi.resetAllMocks();
  h.access.mockResolvedValue({ role: 'owner', id: 'tenant' });
  h.statement.mockResolvedValue({
    account_id: 'private-id',
    period_start: '2026-11-01',
    period_end: '2026-11-30',
  });
  h.bytes.mockResolvedValue({ bytes: Buffer.from('fixture') });
  h.extract.mockResolvedValue('Example Company\nOpening balance $4.32');
  h.insert.mockResolvedValue({ error: null });
  h.send.mockResolvedValue({ status: 200, analysis: 'Example' });
});
it('refuses a teammate and a different owner’s document before extraction', async () => {
  h.access.mockResolvedValueOnce({ role: 'admin', id: 'tenant' });
  expect((await call({ action: 'preview' })).status).toBe(403);
  expect(h.statement).not.toHaveBeenCalled();
  h.statement.mockResolvedValueOnce(null);
  expect((await call({ action: 'preview' })).status).toBe(404);
  expect(h.statement).toHaveBeenCalledWith(id, 'tenant');
  expect(h.bytes).not.toHaveBeenCalled();
});
it('makes no inference call on preview, stale approval, or duplicate delivery', async () => {
  const preview = await (await call({ action: 'preview' })).json();
  expect(JSON.stringify(preview)).not.toMatch(/private-id|Example Company|tenant/);
  expect(h.send).not.toHaveBeenCalled();
  const approved = {
    action: 'analyze',
    consent: true,
    approvalId: preview.approvalId,
    digest: preview.digest,
  };
  expect((await call({ ...approved, digest: 'changed' })).status).toBe(409);
  expect(h.send).not.toHaveBeenCalled();
  expect((await call(approved)).status).toBe(200);
  h.insert.mockResolvedValueOnce({ error: { code: '23505' } });
  expect((await call(approved)).status).toBe(409);
  expect(h.send).toHaveBeenCalledTimes(1);
});
it('does not bill for empty or unsupported statement layouts', async () => {
  h.extract.mockResolvedValue('scan');
  const preview = await (await call({ action: 'preview' })).json();
  expect(
    (
      await call({
        action: 'analyze',
        consent: true,
        approvalId: preview.approvalId,
        digest: preview.digest,
      })
    ).status
  ).toBe(422);
  expect(h.send).not.toHaveBeenCalled();
});
