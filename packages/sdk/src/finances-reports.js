/**
 * Finance reports, sync jobs, coverage and the statement library.
 *
 * Every function takes a `CoinPayClient` authenticated with a merchant
 * session. Nothing here computes a total: the server freezes each report's
 * rows and sums them exactly, and these calls fetch what it produced. A
 * download returns bytes, never a JSON-wrapped blob.
 */

function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const v of value) search.append(key, String(v));
    } else {
      search.set(key, String(value));
    }
  }
  const s = search.toString();
  return s ? `?${s}` : '';
}

function headersWith(idempotencyKey) {
  return idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
}

/** Surface the server's structured error `{ error: { code, message } }` as an Error with `.code`. */
async function call(client, endpoint, options = {}) {
  try {
    return await client.request(endpoint, options);
  } catch (err) {
    const body = err && err.response && err.response.error;
    if (body && typeof body === 'object') {
      const wrapped = new Error(body.message || err.message);
      wrapped.code = body.code;
      wrapped.status = err.status;
      wrapped.retryable = body.retryable === true;
      wrapped.jobId = body.jobId;
      wrapped.reportId = body.reportId;
      wrapped.retryAfter = body.retryAfter;
      wrapped.response = err.response;
      throw wrapped;
    }
    if (err && err.response && typeof err.response.code === 'string' && !err.code) err.code = err.response.code;
    throw err;
  }
}

// ── Connections ──

/**
 * Claim a SimpleFIN setup token. The token is single-use; the server checks
 * everything it can before spending it and says plainly when the outcome is
 * unknown (`err.code === 'claim_outcome_unknown'`).
 */
export async function connectSimpleFin(client, { setupToken, label, protocolVersion, idempotencyKey } = {}) {
  if (!setupToken || !String(setupToken).trim()) throw new Error('A setup token is required');
  return call(client, '/finances/connections', {
    method: 'POST',
    headers: headersWith(idempotencyKey),
    body: JSON.stringify({ setupToken: String(setupToken).trim(), label, protocolVersion }),
  });
}

/** Stop future syncs and remove the credential; history is kept. */
export async function disconnectFinanceConnection(client, connectionId) {
  return call(client, `/finances/connections/${encodeURIComponent(connectionId)}/disconnect`, { method: 'POST', body: '{}' });
}

/** What deleting a connection would remove. */
export async function describeFinanceConnection(client, connectionId) {
  return call(client, `/finances/connections/${encodeURIComponent(connectionId)}`);
}

/** Delete a connection and everything under it. `confirm` must be true. */
export async function deleteFinanceConnection(client, connectionId, { confirm = false } = {}) {
  if (!confirm) throw new Error('Deleting a connection removes its account data; pass { confirm: true }');
  return call(client, `/finances/connections/${encodeURIComponent(connectionId)}?confirm=yes`, {
    method: 'DELETE',
    headers: { 'X-Confirm-Delete': 'yes' },
  });
}

/** Opt a connection in or out of a once-daily background sync. */
export async function setFinanceSyncConsent(client, connectionId, dailySync) {
  return call(client, `/finances/connections/${encodeURIComponent(connectionId)}/consent`, {
    method: 'POST',
    body: JSON.stringify({ dailySync: dailySync === true }),
  });
}

// ── Jobs ──

/** Queue a period backfill (`{ period: '2026-Q2' }` or `{ from, to }`). Answers 202 with the job(s). */
export async function createBackfillJob(client, { connectionId, period, from, to, timezone, idempotencyKey } = {}) {
  return call(client, '/finances/sync-jobs', {
    method: 'POST',
    headers: headersWith(idempotencyKey),
    body: JSON.stringify({ kind: 'backfill', connectionId, period, from, to, timezone }),
  });
}

/** Queue a background rolling refresh of one connection. */
export async function createRefreshJob(client, { connectionId, days, idempotencyKey } = {}) {
  return call(client, '/finances/sync-jobs', {
    method: 'POST',
    headers: headersWith(idempotencyKey),
    body: JSON.stringify({ kind: 'refresh', connectionId, days }),
  });
}

export async function getFinanceJob(client, jobId) {
  const data = await call(client, `/finances/jobs/${encodeURIComponent(jobId)}`);
  return data.job;
}

export async function listFinanceJobs(client, { limit, connectionId } = {}) {
  const data = await call(client, `/finances/jobs${query({ limit, connection: connectionId })}`);
  return data.jobs || [];
}

export async function cancelFinanceJob(client, jobId) {
  const data = await call(client, `/finances/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: '{}' });
  return data.job;
}

const TERMINAL_JOB = new Set(['completed', 'failed', 'cancelled', 'partial']);

/**
 * Poll a job until it reaches a terminal state or `waiting_for_budget`
 * (which can take hours to clear and is reported, not waited out).
 */
export async function waitForFinanceJob(client, jobId, { intervalMs = 3000, timeoutMs = 30 * 60 * 1000, onProgress, sleep } = {}) {
  const started = Date.now();
  const pause = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const job = await getFinanceJob(client, jobId);
    if (onProgress) onProgress(job);
    if (TERMINAL_JOB.has(job.status) || job.status === 'waiting_for_budget') return job;
    if (Date.now() - started > timeoutMs) return job;
    await pause(intervalMs);
  }
}

// ── Coverage ──

export async function getFinanceCoverage(client, { period, from, to, timezone, accountIds, includeHidden } = {}) {
  return call(client, `/finances/coverage${query({ period, from, to, timezone, account: accountIds, hidden: includeHidden ? 1 : undefined })}`);
}

// ── Reports ──

/**
 * Create an immutable report revision. Answers 202 with `{ report, job }`;
 * use `waitForFinanceReport` to block until it is ready.
 */
export async function createFinanceReport(client, {
  period, from, to, timezone, accountIds, scope, includeHidden, includePendingAppendix, formats, strict, estimateGaps, idempotencyKey,
} = {}) {
  return call(client, '/finances/reports', {
    method: 'POST',
    headers: headersWith(idempotencyKey),
    body: JSON.stringify({ period, from, to, timezone, accountIds, scope, includeHidden, includePendingAppendix, formats, strict, estimateGaps }),
  });
}

export async function listFinanceReports(client, { limit, offset } = {}) {
  return call(client, `/finances/reports${query({ limit, offset })}`);
}

export async function getFinanceReport(client, reportId) {
  return call(client, `/finances/reports/${encodeURIComponent(reportId)}`);
}

export async function deleteFinanceReport(client, reportId) {
  return call(client, `/finances/reports/${encodeURIComponent(reportId)}`, { method: 'DELETE' });
}

const TERMINAL_REPORT = new Set(['ready', 'failed', 'superseded', 'deleted']);

export async function waitForFinanceReport(client, reportId, { intervalMs = 3000, timeoutMs = 30 * 60 * 1000, onProgress, sleep } = {}) {
  const started = Date.now();
  const pause = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const data = await getFinanceReport(client, reportId);
    if (onProgress) onProgress(data);
    if (TERMINAL_REPORT.has(data.report.status)) return data;
    if (data.job && data.job.status === 'waiting_for_budget') return data;
    if (Date.now() - started > timeoutMs) return data;
    await pause(intervalMs);
  }
}

/**
 * Download one format of a ready report. Resolves to
 * `{ bytes: Uint8Array, contentType, filename, sha256, headers }`.
 */
export async function downloadFinanceReport(client, reportId, { format = 'pdf' } = {}) {
  return client.requestBinary(`/finances/reports/${encodeURIComponent(reportId)}/download${query({ format })}`);
}

// ── Statements ──

/**
 * Import an original PDF. `file` is a Uint8Array/Buffer/Blob of the bytes;
 * nothing is read out of it into the ledger.
 */
export async function importFinanceStatement(client, {
  file, filename = 'statement.pdf', accountId, period, from, to, timezone, institutionLabel, cycle, notes,
} = {}) {
  if (!file) throw new Error('A PDF file is required');
  if (!accountId) throw new Error('accountId is required');
  const form = new FormData();
  const blob = file instanceof Blob ? file : new Blob([file], { type: 'application/pdf' });
  form.append('file', blob, filename);
  form.append('accountId', accountId);
  if (period) form.append('period', period);
  if (from) form.append('from', from);
  if (to) form.append('to', to);
  if (timezone) form.append('timezone', timezone);
  if (institutionLabel) form.append('institutionLabel', institutionLabel);
  if (cycle) form.append('cycle', cycle);
  if (notes) form.append('notes', notes);
  return client.requestForm('/finances/statements', form);
}

export async function listFinanceStatements(client, { accountId, period, from, to, timezone, limit } = {}) {
  const data = await call(client, `/finances/statements${query({ account: accountId, period, from, to, timezone, limit })}`);
  return data.statements || [];
}

export async function getFinanceStatement(client, statementId) {
  return call(client, `/finances/statements/${encodeURIComponent(statementId)}`);
}

export async function downloadFinanceStatement(client, statementId) {
  return client.requestBinary(`/finances/statements/${encodeURIComponent(statementId)}/download`);
}

export async function deleteFinanceStatement(client, statementId) {
  return call(client, `/finances/statements/${encodeURIComponent(statementId)}`, { method: 'DELETE' });
}

/**
 * Enter a statement's balances and check them against one report revision.
 * Amounts are decimal strings in the account currency.
 */
export async function reconcileFinanceStatement(client, statementId, {
  reportId, opening, closing, credits, debits, currency, signConvention, acknowledge,
} = {}) {
  const data = await call(client, `/finances/statements/${encodeURIComponent(statementId)}/reconciliations`, {
    method: 'POST',
    body: JSON.stringify({ reportId, opening, closing, credits, debits, currency, signConvention, acknowledge }),
  });
  return data.reconciliation;
}

// ── Document library ──

/**
 * File a document (multipart POST /finances/documents). `file` is the bytes.
 * Tax documents from the fetcher pass `category: 'tax'`, `source: 'fetch'`,
 * `institutionKey`, `taxYear` and `docType`. Answers `{document, duplicate}`:
 * the server keeps one copy per file (by sha256) and says when it had it.
 */
export async function uploadFinanceDocument(client, {
  file, filename = 'document.pdf', title, category, periodLabel, notes, contentType = 'application/pdf', source, institutionKey, taxYear, docType,
} = {}) {
  if (!file) throw new Error('A file is required');
  const form = new FormData();
  const blob = file instanceof Blob ? file : new Blob([file], { type: contentType });
  form.append('file', blob, filename);
  form.append('title', title || filename);
  if (category) form.append('category', category);
  if (periodLabel) form.append('period', periodLabel);
  if (notes) form.append('notes', notes);
  if (source) form.append('source', source);
  if (institutionKey) form.append('institutionKey', institutionKey);
  if (taxYear !== undefined && taxYear !== null) form.append('taxYear', String(taxYear));
  if (docType) form.append('docType', docType);
  return client.requestForm('/finances/documents', form);
}

/** The document library, newest first; `category: 'tax'` for FTB/IRS notices, letters and transcripts. */
export async function listFinanceDocuments(client, { category, limit } = {}) {
  const data = await call(client, `/finances/documents${query({ category, limit })}`);
  return data.documents || [];
}

export async function getFinanceDocument(client, documentId) {
  const data = await call(client, `/finances/documents/${encodeURIComponent(documentId)}`);
  return data.document;
}

/** Report one bank's statement fetch run (counts only). */
export async function reportStatementFetchRun(client, run) {
  const data = await call(client, '/finances/statements/fetch-runs', { method: 'POST', body: JSON.stringify(run) });
  return data.run;
}

/** `{latest, runs}`: the newest fetch run per bank, and the recent history. */
export async function listStatementFetchRuns(client, { limit } = {}) {
  return call(client, `/finances/statements/fetch-runs${query({ limit })}`);
}

/** Which of the last `months` months have a statement, per account, plus each bank's latest fetch. */
export async function getStatementCoverage(client, { months } = {}) {
  return call(client, `/finances/statements/coverage${query({ months })}`);
}

// ── Cloud statement fetching (Professional plan; free for admins) ──

/** `{access, banks}`: whether cloud fetching is available, and each bank's cloud connection. */
export async function getCloudStatements(client) {
  return call(client, '/finances/statements/cloud');
}

/** Open a bank in CoinPay's cloud browser to sign in. Answers `{live, viewerUrl}`. */
export async function connectCloudBank(client, { institutionKey, url } = {}) {
  return call(client, '/finances/statements/cloud/connect', { method: 'POST', body: JSON.stringify({ institutionKey, url }) });
}

export async function getCloudLiveSession(client, liveId) {
  const data = await call(client, `/finances/statements/cloud/live/${encodeURIComponent(liveId)}`);
  return data.live;
}

export async function cancelCloudLiveSession(client, liveId) {
  return call(client, `/finances/statements/cloud/live/${encodeURIComponent(liveId)}`, { method: 'DELETE' });
}

/** Queue cloud fetches for one bank or all connected ones. Answers `{jobs}`. */
export async function fetchCloudStatements(client, { institutionKey } = {}) {
  return call(client, '/finances/statements/cloud/fetch', { method: 'POST', body: JSON.stringify(institutionKey ? { institutionKey } : {}) });
}

export async function setCloudSchedule(client, institutionKey, schedule) {
  return call(client, `/finances/statements/cloud/banks/${encodeURIComponent(institutionKey)}`, { method: 'PATCH', body: JSON.stringify({ schedule }) });
}

export async function disconnectCloudBank(client, institutionKey) {
  return call(client, `/finances/statements/cloud/banks/${encodeURIComponent(institutionKey)}`, { method: 'DELETE' });
}

// ── Books ──

/** Rows awaiting review (default) plus the category vocabularies. */
export async function listBooksQueue(client, { status, scope, accountId, search, start, end, limit, offset } = {}) {
  return call(client, `/finances/books/queue${query({ status, scope, account: accountId, search, start, end, limit, offset })}`);
}

/** Confirm one row. Omitted fields keep the row's current values. */
export async function reviewBooksTransaction(client, transactionId, { category, taxCategory, scope, note, createRule } = {}) {
  const data = await call(client, `/finances/books/transactions/${encodeURIComponent(transactionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ category, taxCategory, scope, note, createRule }),
  });
  return data.transaction;
}

/** Confirm many rows; with no category given each row's suggestion is accepted. */
export async function bulkReviewBooks(client, ids, { category, taxCategory, scope, createRule } = {}) {
  return call(client, '/finances/books/bulk', { method: 'POST', body: JSON.stringify({ ids, category, taxCategory, scope, createRule }) });
}

/** Queue an auto-categorisation run over unreviewed rows. Answers with the job. */
export async function categorizeBooks(client, { useModel = true, onlyUncategorized = false } = {}) {
  return call(client, '/finances/books/categorize', { method: 'POST', body: JSON.stringify({ useModel, onlyUncategorized }) });
}

export async function listBooksRules(client) {
  const data = await call(client, '/finances/books/rules');
  return data.rules || [];
}

export async function createBooksRule(client, { matchField = 'payee', matchType = 'exact', pattern, category, taxCategory, scope } = {}) {
  const data = await call(client, '/finances/books/rules', { method: 'POST', body: JSON.stringify({ matchField, matchType, pattern, category, taxCategory, scope }) });
  return data.rule;
}

export async function deleteBooksRule(client, ruleId) {
  return call(client, `/finances/books/rules/${encodeURIComponent(ruleId)}`, { method: 'DELETE' });
}

/** Totals by tax category for a year (`2026`), quarter or month. */
export async function getBooksSummary(client, { period, from, to, timezone, scope, rows } = {}) {
  return call(client, `/finances/books/summary${query({ period, from, to, timezone, scope, rows: rows ? 1 : undefined })}`);
}

/**
 * The CPA pack as bytes. With `withDocuments` the answer is a ZIP: the pack
 * plus the period's tax documents that fit in 8 MiB, and MANIFEST.txt naming
 * what was left out.
 */
export async function exportBooks(client, { period, from, to, timezone, scope, format = 'csv', withDocuments = false } = {}) {
  return client.requestBinary(`/finances/books/export${query({ period, from, to, timezone, scope, format, with_documents: withDocuments ? 1 : undefined })}`);
}

// ── Profit and loss ──

/**
 * Profit and loss statement for one scope. With no period it covers the
 * last `months` complete calendar months (server default 3).
 */
export async function exportPnl(client, { scope, months, period, from, to, timezone, name, format = 'pdf', order } = {}) {
  return client.requestBinary(`/finances/pnl${query({ scope, months, period, from, to, timezone, name, format, order })}`);
}

// ── Raw provider payloads ──

export async function listFinancePayloads(client, { connectionId, limit, offset } = {}) {
  return call(client, `/finances/payloads${query({ connection: connectionId, limit, offset })}`);
}

export async function downloadFinancePayload(client, payloadId) {
  return client.requestBinary(`/finances/payloads/${encodeURIComponent(payloadId)}/download`);
}

// ── Email ──

/** Email a ready report: attachments plus an expiring no-login link. */
export async function sendFinanceReportEmail(client, reportId, { to, formats, message, attach, expiresInDays } = {}) {
  return call(client, `/finances/reports/${encodeURIComponent(reportId)}/send`, {
    method: 'POST',
    body: JSON.stringify({ to, formats, message, attach, expiresInDays }),
  });
}

/** Email the CPA pack for a period. `toDate` is the exclusive end for a custom range. */
export async function sendBooksEmail(client, { to, period, from, toDate, timezone, scope, formats, message, attach, expiresInDays, withDocuments } = {}) {
  return call(client, '/finances/books/send', {
    method: 'POST',
    body: JSON.stringify({ to, period, from, toDate, timezone, scope, formats, message, attach, expiresInDays, withDocuments: withDocuments === true ? true : undefined }),
  });
}

export async function getWeeklyDigest(client) {
  const data = await call(client, '/finances/email-schedules');
  return data.schedule;
}

export async function setWeeklyDigest(client, { weekdays, hour, timezone, recipients, scope, formats, active } = {}) {
  const data = await call(client, '/finances/email-schedules', {
    method: 'POST',
    body: JSON.stringify({ weekdays, hour, timezone, recipients, scope, formats, active }),
  });
  return data.schedule;
}

export async function deleteWeeklyDigest(client) {
  return call(client, '/finances/email-schedules', { method: 'DELETE' });
}

export async function sendWeeklyDigestNow(client) {
  return call(client, '/finances/email-schedules/send-now', { method: 'POST', body: '{}' });
}

/** Charges due across every account: projected recurring charges plus statement due days. */
export async function getDueSoon(client, { days, timezone } = {}) {
  const params = new URLSearchParams();
  if (days !== undefined) params.set('days', String(days));
  if (timezone) params.set('timezone', timezone);
  const qs = params.toString();
  const data = await call(client, `/finances/due-soon${qs ? `?${qs}` : ''}`);
  return data.dueSoon;
}

/**
 * Declared recurring costs (servers paid by PayPal or crypto, which no bank
 * feed shows). `source` defaults to every source.
 */
export async function listDeclaredCosts(client, { source } = {}) {
  const qs = source ? `?source=${encodeURIComponent(source)}` : '';
  return call(client, `/finances/declared-costs${qs}`);
}

/**
 * Replace one source's declared costs. `body` is an OpenDevice inventory (an
 * object with `devices`), an array of `toCoinPayCosts` rows from
 * @profullstack/fleet, or `{ costs: [...] }`. An empty array clears it.
 */
export async function importDeclaredCosts(client, body, { source = 'opendevice' } = {}) {
  return call(client, `/finances/declared-costs?source=${encodeURIComponent(source)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function getDailySummary(client) {
  const data = await call(client, '/finances/email-schedules?kind=daily_summary');
  return data.schedule;
}

/** The daily summary schedule plus the owner's $/day spend target (null when none). */
export async function getDailySummaryWithTarget(client) {
  const data = await call(client, '/finances/email-schedules?kind=daily_summary');
  return { schedule: data.schedule, target: data.dailySpendTarget ?? null };
}

export async function setDailySummary(client, { weekdays, hour, timezone, recipients, active } = {}) {
  const data = await call(client, '/finances/email-schedules', {
    method: 'POST',
    body: JSON.stringify({ kind: 'daily_summary', weekdays, hour, timezone, recipients, active }),
  });
  return data.schedule;
}

/** Set the daily summary's $/day spend target, or clear it with null. Does not turn the summary on. */
export async function setDailySpendTarget(client, target) {
  const data = await call(client, '/finances/email-schedules', {
    method: 'POST',
    body: JSON.stringify({ kind: 'daily_summary', target }),
  });
  return { schedule: data.schedule, target: data.dailySpendTarget ?? null };
}

export async function deleteDailySummary(client) {
  return call(client, '/finances/email-schedules?kind=daily_summary', { method: 'DELETE' });
}

export async function sendDailySummaryNow(client) {
  return call(client, '/finances/email-schedules/send-now?kind=daily_summary', { method: 'POST', body: '{}' });
}

/** Set (or clear with day null) a card or loan's statement due day and fixed amount. */
export async function setAccountDueDay(client, accountId, { day, amount } = {}) {
  const body = { payment_due_day: day ?? null };
  if (amount !== undefined) body.payment_due_amount = amount;
  const data = await call(client, `/finances/accounts/${encodeURIComponent(accountId)}`, { method: 'PATCH', body: JSON.stringify(body) });
  return data.account;
}

/**
 * Finance goals: saving toward something or paying something off, by a
 * deadline. Progress follows linked finance accounts and web wallets, or
 * contributions recorded by hand. Records only; nothing moves money.
 */
export async function listGoals(client, { archived = false } = {}) {
  return call(client, `/finances/goals${archived ? '?archived=1' : ''}`);
}

export async function getGoal(client, id) {
  return call(client, `/finances/goals/${encodeURIComponent(id)}`);
}

/** `{ name, kind, targetAmount, deadline, currency?, startDate?, startingAmount?, linkedAccountIds?, linkedWalletIds?, notes? }` */
export async function createGoal(client, goal) {
  const data = await call(client, '/finances/goals', { method: 'POST', body: JSON.stringify(goal) });
  return data.goal;
}

export async function updateGoal(client, id, patch) {
  const data = await call(client, `/finances/goals/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  return data.goal;
}

export async function deleteGoal(client, id) {
  return call(client, `/finances/goals/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Record an amount toward a goal (negative = withdrawal). `occurredOn` defaults to today. */
export async function addGoalContribution(client, id, { amount, occurredOn, note } = {}) {
  const data = await call(client, `/finances/goals/${encodeURIComponent(id)}/contributions`, {
    method: 'POST',
    body: JSON.stringify({ amount, occurredOn, note }),
  });
  return data.contribution;
}

/** What a goal can be linked to: finance accounts and CoinPay web wallets. */
export async function getGoalSources(client) {
  return call(client, '/finances/goals/sources');
}

/** The daily, weekly, monthly or quarterly goals report: `{ report, text }`. */
export async function getGoalsReport(client, { period = 'weekly' } = {}) {
  return call(client, `/finances/goals/report?period=${encodeURIComponent(period)}`);
}

export async function getGoalsDigest(client) {
  const data = await call(client, '/finances/email-schedules?kind=goals_digest');
  return data.schedule;
}

/** Turn the goals report email on at a cadence (daily, weekly, monthly, quarterly). */
export async function setGoalsDigest(client, { cadence, hour, timezone, recipients, active = true } = {}) {
  const data = await call(client, '/finances/email-schedules', {
    method: 'POST',
    body: JSON.stringify({ kind: 'goals_digest', cadence, hour, timezone, recipients, active }),
  });
  return data.schedule;
}

export async function deleteGoalsDigest(client) {
  return call(client, '/finances/email-schedules?kind=goals_digest', { method: 'DELETE' });
}

export async function sendGoalsDigestNow(client) {
  return call(client, '/finances/email-schedules/send-now?kind=goals_digest', { method: 'POST', body: '{}' });
}

const OFX_PATH = '/finances/ofx';
const OFX_MAX_BYTES = 2 * 1024 * 1024;

/** Read a local regular statement file without exceeding the server limit. */
export async function readOfxFile(path) {
  if (typeof path !== 'string' || !/\.(ofx|qfx)$/i.test(path)) throw new Error('Choose a local .ofx or .qfx file.');
  const { open } = await import('node:fs/promises');
  const { O_RDONLY, O_NONBLOCK } = await import('node:fs').then(({ constants }) => constants);
  const file = await open(path, O_RDONLY | O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > OFX_MAX_BYTES) {
      throw new Error('Choose a regular statement file under 2 MiB.');
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const result = await file.read(buffer, length, buffer.length - length, length);
      if (result.bytesRead === 0) break;
      length += result.bytesRead;
    }
    if (length !== stat.size) throw new Error('The statement file changed while reading. Try again.');
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

export function previewOfx(client, bytes) {
  return call(client, `${OFX_PATH}?action=preview`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-ofx' }, body: bytes,
  });
}

function postOfx(client, body) {
  return call(client, OFX_PATH, { method: 'POST', body: JSON.stringify(body) });
}

export function mapOfxAccounts(client, { id, reviewToken, mapping }) {
  return postOfx(client, { action: 'map', id, reviewToken, mapping });
}

export function commitOfx(client, { id, reviewToken, decisions = {}, confirm = false }) {
  if (confirm !== true) throw new Error('Confirm saving this statement import.');
  return postOfx(client, { action: 'commit', id, reviewToken, decisions, confirm });
}

export function undoOfx(client, { id, confirm = false }) {
  if (confirm !== true) throw new Error('Confirm undoing this statement import.');
  return postOfx(client, { action: 'undo', id, confirm });
}

export function listOfxImports(client) {
  return call(client, OFX_PATH);
}

export function exportOfx(client, { accountId, from, to }) {
  return client.requestBinary(OFX_PATH + query({ action: 'export', accountId, from, to }));
}
