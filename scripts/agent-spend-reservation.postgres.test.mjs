// Real-Postgres test for reserve_agent_spend and per-business agent wallets
// (security disclosure 2026-12-02, findings 1 and 3).
//
// Concurrent settles used to read an agent's spending without a lock and
// record the spend only after broadcasting, so N parallel settles could each
// pass a cap they jointly exceeded. This fires many reservations at once
// against a throwaway Postgres and asserts the caps hold exactly.
//
// Run: node --test scripts/agent-spend-reservation.postgres.test.mjs
// Needs docker and a local postgres:17-alpine image (no network is used).
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const exec = promisify(execFile);
const container = 'coinpay-agent-spend-test-' + process.pid;
const bizA = '22222222-2222-4222-8222-222222222222';
const bizB = '33333333-3333-4333-8333-333333333333';
const address = '0x46e9322933cc873b40535f9574357a97adee6c79';
const psql = ['exec', '-i', container, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atq'];

const sql = (text) => execFileSync('docker', psql, { input: text, encoding: 'utf8' }).trim();
const asyncSql = (text) => {
  const pending = exec('docker', psql, { encoding: 'utf8' });
  pending.child.stdin.end(text);
  return pending.then(({ stdout }) => stdout.trim());
};
const migration = (name) => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');
const reserve = (wallet, business, amount, nonce) =>
  `select reserve_agent_spend('${wallet}'::uuid, '${business}'::uuid, ${amount}, 'eip155:8453', ${nonce ? `'${nonce}'` : 'null'})::text;`;

test('reserve_agent_spend holds every cap under concurrency; wallets are per business', { timeout: 120000 }, async () => {
  execFileSync(
    'docker',
    ['run', '--detach', '--rm', '--pull=never', '--network', 'none', '--name', container,
      '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '--tmpfs', '/var/lib/postgresql/data', 'postgres:17-alpine'],
    { stdio: 'pipe' },
  );
  try {
    for (let n = 0; ; n++) {
      try {
        execFileSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { stdio: 'pipe' });
        sql('select 1;');
        break;
      } catch {
        if (n === 60) throw new Error('Postgres did not start');
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    sql(`create role anon; create role authenticated; create role service_role bypassrls;
      create table businesses(id uuid primary key);
      insert into businesses values ('${bizA}'), ('${bizB}');
      create table x402_payments(id uuid primary key default gen_random_uuid());`);
    sql(migration('20260906060000_agent_wallets.sql'));
    sql(migration('20261029000000_agent_spend_period_limits.sql'));
    sql(migration('20261202180000_x402_v2_binding_agent_wallet_scoping.sql'));

    // Same payer address registered by two businesses: allowed now.
    const walletA = sql(`insert into agent_wallets (business_id, name, address, network, daily_limit_usd, total_limit_usd)
      values ('${bizA}', 'crawler', '${address}', 'evm', 25, 1000) returning id;`);
    const walletB = sql(`insert into agent_wallets (business_id, name, address, network, status)
      values ('${bizB}', 'squatter', '${address}', 'evm', 'revoked') returning id;`);
    assert.notEqual(walletA, walletB);
    assert.throws(
      () => sql(`insert into agent_wallets (business_id, name, address, network) values ('${bizA}', 'dup', '${address}', 'evm');`),
      /agent_wallets_business_address_key/,
    );

    // 10 concurrent $10 settles against a $25 daily cap: exactly two fit.
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => asyncSql(reserve(walletA, bizA, 10, `0x${String(i).padStart(64, '0')}`))),
    );
    const parsed = results.map((r) => JSON.parse(r));
    assert.equal(parsed.filter((r) => r.reserved).length, 2);
    assert.ok(parsed.filter((r) => !r.reserved).every((r) => r.reason === 'daily_limit'));
    assert.equal(sql(`select sum(amount_usd) from agent_spends where agent_wallet_id = '${walletA}';`), '20.00');
    assert.equal(sql(`select count(*) from agent_spends where status = 'reserved';`), '2');

    // Releasing one makes room for exactly one more.
    const held = parsed.find((r) => r.reserved).spend_id;
    sql(`delete from agent_spends where id = '${held}' and status = 'reserved';`);
    assert.equal(JSON.parse(sql(reserve(walletA, bizA, 10, '0x' + 'aa'.repeat(32)))).reserved, true);
    assert.equal(JSON.parse(sql(reserve(walletA, bizA, 10, '0x' + 'bb'.repeat(32)))).reason, 'daily_limit');

    // A spend under an already-used nonce is refused.
    assert.equal(JSON.parse(sql(reserve(walletA, bizA, 1, '0x' + 'aa'.repeat(32)))).reason, 'duplicate_nonce');

    // Business B's revoked row has no say over business A, and vice versa.
    assert.equal(JSON.parse(sql(reserve(walletA, bizB, 1, null))).found, false);
    assert.equal(JSON.parse(sql(reserve(walletB, bizB, 1, null))).reason, 'agent_revoked');

    // Browser roles cannot call it.
    assert.equal(
      sql(`select has_function_privilege('anon', 'reserve_agent_spend(uuid,uuid,numeric,text,text)', 'execute')::text
        || has_function_privilege('authenticated', 'reserve_agent_spend(uuid,uuid,numeric,text,text)', 'execute')::text
        || has_function_privilege('service_role', 'reserve_agent_spend(uuid,uuid,numeric,text,text)', 'execute')::text;`),
      'falsefalsetrue',
    );
    assert.equal(sql(`select has_table_privilege('anon', 'agent_wallet_challenges', 'select')::text;`), 'false');
  } finally {
    execFileSync('docker', ['rm', '-f', container], { stdio: 'pipe' });
  }
});
