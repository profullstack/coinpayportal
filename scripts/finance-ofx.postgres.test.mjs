import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const exec = promisify(execFile);
const pg = 'coinpay-ofx-' + process.pid;
const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const connection = '33333333-3333-4333-8333-333333333333';
const source = '44444444-4444-4444-8444-444444444444';
const linked = '55555555-5555-4555-8555-555555555555';

function args(values = {}) {
  return ['exec', '-i', pg, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-XAtq', '-v', 'ON_ERROR_STOP=1',
    ...Object.entries(values).flatMap(([key, value]) => ['-v', key + '=' + value])];
}

function sql(statement, values) {
  return execFileSync('docker', args(values), { input: statement, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function concurrent(statement, values) {
  const running = exec('docker', args(values), { encoding: 'utf8' });
  running.child.stdin.end(statement);
  return running;
}

const row = (number, overrides = {}) => ({
  number, id: 'synthetic-fitid-' + number, content: 'synthetic-hash-' + number, missingId: false,
  date: '2026-10-01', amount: '-12.0101', type: 'DEBIT', payee: 'Synthetic Grocer',
  memo: '', category: 'groceries', correction: null, reversal: null, ...overrides,
});
const document = (rows, key = 'example-statement-source') => ({
  warnings: [],
  accounts: [{
    key, label: 'Checking ••••0142', currency: 'USD', kind: 'checking',
    start: '2026-10-01', end: '2026-10-31', balance: '100.1234', balanceDate: '2026-10-31',
    moneyIn: '0', moneyOut: '24.0202', rows,
  }],
});

function stage(doc, mapping = {}) {
  const result = sql(`
    insert into finance_ofx_batches (owner_id, actor_id, document, mapping, review)
    values (:'owner', :'owner', :'document'::jsonb, :'mapping'::jsonb,
      finance_ofx_review(:'owner', :'document'::jsonb, :'mapping'::jsonb))
    returning id, review_token;
  `, { owner, document: JSON.stringify(doc), mapping: JSON.stringify(mapping) });
  const [batch, token] = result.split('|');
  return { batch, token };
}

const commit = "select finance_ofx_commit(:'owner', :'actor', :'batch', :'token', :'decisions'::jsonb);";
const commitParams = (batch, decisions = {}, user = owner) => ({
  ...batch, owner: user, actor: user, decisions: JSON.stringify(decisions),
});
const undo = "select finance_ofx_undo(:'owner', :'batch');";

test('OFX migration and atomic import, reconciliation, ownership and undo', { timeout: 90_000 }, async () => {
  execFileSync('docker', ['run', '--rm', '--detach', '--pull=never', '--network', 'none', '--name', pg,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '--tmpfs', '/var/lib/postgresql/data', 'postgres:17-alpine']);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        sql('select 1;');
        break;
      } catch (error) {
        if (attempt >= 30) throw error;
        await delay(250);
      }
    }
    sql('create role anon; create role authenticated; create role service_role bypassrls; create table public.merchants (id uuid primary key);');
    for (const name of [
      '20260819210000_finances_simplefin', '20260819220000_finances_per_merchant',
      '20260829090000_finances_allow_plaid_provider', '20260906030000_finances_account_scope',
      '20260912120000_finances_reports_statements', '20260912180000_finances_books',
      '20261213170000_finance_ofx',
    ]) sql(readFileSync(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8'));

    sql(`insert into merchants values (:'owner'), (:'other');
      insert into finance_connections (id, provider, merchant_id, access_url_encrypted)
        values (:'connection', 'simplefin', :'owner', '');
      insert into finance_source_connections (id, connection_id, merchant_id, namespace, upstream_id)
        values (:'source', :'connection', :'owner', 'legacy', 'test');
      insert into finance_accounts (id, connection_id, source_connection_id, external_id, name, currency)
        values (:'linked', :'connection', :'source', 'linked', 'Test bank', 'USD');
      select finance_ofx_identity(:'owner');
    `, { owner, other, connection, source, linked });

    const first = stage(document([row(1), row(2)]));
    const second = stage(document([row(1), row(2)]));
    const imports = await Promise.all([first, second].map((batch) =>
      concurrent(commit, commitParams(batch)).then(({ stdout }) => JSON.parse(stdout))));
    assert.deepEqual(imports.map((result) => result.added).sort(), [0, 2]);
    assert.equal(sql("select count(*) from finance_transactions where ofx_type is not null;"), '2');
    assert.equal(sql("select total from finance_ofx_metrics where event = 'first_statement_saved';"), '1');
    const winner = imports.find((result) => result.added === 2);
    assert.throws(() => sql(commit, { ...commitParams(first, {}, other) }), /ofx_batch_unavailable/);
    assert.throws(() => sql(undo, { owner: other, batch: winner.id }), /ofx_batch_unavailable/);
    assert.throws(() => sql("set role anon; select finance_ofx_identity(:'owner');", { owner }), /permission denied/);
    assert.throws(() => sql("select finance_ofx_account(:'other', 'a', :'linked', 'USD');", { other, linked }),
      /ofx_account_unavailable/);
    assert.equal(sql("select finance_ofx_export(:'other', :'linked', '2026-10-01', '2026-10-31') is null;", { other, linked }), 't');
    const fileAccount = sql("select account_id from finance_ofx_accounts where owner_id = :'owner';", { owner });
    const exported = JSON.parse(sql("select finance_ofx_export(:'owner', :'id', '2026-10-01', '2026-10-31');", { owner, id: fileAccount }));
    assert.deepEqual(exported.rows.map((entry) => entry.amount), ['-12.0101', '-12.0101']);
    assert.equal(exported.balance, '100.1234');
    const snapshot = JSON.parse(sql(`select finance_report_dataset(:'owner', array[:'id'::uuid],
      '2026-10-01 00:00 America/Los_Angeles', '2026-11-01 00:00 America/Los_Angeles', false, 'America/Los_Angeles');`,
    { owner, id: fileAccount }));
    assert.equal(snapshot.posted_count, 2);
    assert.equal(snapshot.totals[0].debits, '24.0202');

    const correction = stage(document([row(3, { correction: { id: row(1).id, action: 'REPLACE' }, amount: '-13' })]));
    assert.equal(JSON.parse(sql(commit, commitParams(correction, { 3: 'import' }))).corrected, 1);
    assert.equal(sql("select amount from finance_transactions where external_id = 'ofx:synthetic-fitid-3';"), '-13.0000');
    assert.equal(JSON.parse(sql(undo, { owner, batch: correction.batch })).undone, 1);
    assert.equal(sql("select amount from finance_transactions where external_id = 'ofx:synthetic-fitid-1';"), '-12.0101');

    const deletion = stage(document([row(4, { correction: { id: row(2).id, action: 'DELETE' } })]));
    assert.equal(JSON.parse(sql(commit, commitParams(deletion, { 4: 'import' }))).corrected, 1);
    assert.equal(sql("select count(*) from finance_transactions where external_id = 'ofx:synthetic-fitid-2';"), '0');
    assert.equal(JSON.parse(sql(undo, { owner, batch: deletion.batch })).undone, 1);
    sql("update finance_transactions set category = 'office', category_source = 'user' where external_id = 'ofx:synthetic-fitid-2';");
    assert.deepEqual(JSON.parse(sql(undo, { owner, batch: winner.id })), { id: winner.id, undone: 1, retained: 1 });
    assert.equal(sql("select category from finance_transactions where external_id = 'ofx:synthetic-fitid-2';"), 'office');

    const rollback = stage(document([row(10), row(11, { missingId: true })], 'rollback'));
    assert.throws(() => sql(commit, commitParams(rollback)), /ofx_review_required/);
    assert.equal(sql("select count(*) from finance_transactions where external_id = 'ofx:synthetic-fitid-10';"), '0');
    assert.equal(sql("select count(*) from finance_ofx_accounts where source_key = 'rollback';"), '0');

    const overlapping = stage(document([row(12)], 'linked-source'), { 'linked-source': linked });
    const providerWrite = concurrent(`
      begin;
      insert into finance_transactions (account_id, external_id, posted, amount, payee)
        values (:'linked', 'simplefin-synthetic', '2026-10-01T22:00:00Z', -12.0101, 'Synthetic Grocer');
      select 'provider-row-inserted';
      select pg_sleep(0.7);
      commit;
    `, { linked });
    await once(providerWrite.child.stdout, 'data');
    const rereview = JSON.parse(sql(commit, commitParams(overlapping)));
    await providerWrite;
    assert.equal(rereview.changed, true);
    const match = rereview.review.accounts[0].rows[0];
    assert.equal(match.state, 'uncertain');
    assert.equal(match.candidates[0].reason, 'Same amount, date and payee');
    assert.equal(sql("select count(*) from finance_transactions where account_id = :'linked';", { linked }), '1');
  } finally {
    execFileSync('docker', ['rm', '-f', pg], { stdio: 'ignore' });
  }
});
