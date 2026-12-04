import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readSnapshot } from '../../src/lib/digital-banking/snapshot.ts';
import { demos } from '../../src/lib/digital-banking/examples.ts';

const file = fileURLToPath(new URL('./example.json', import.meta.url));
const sample = JSON.parse(await readFile(file, 'utf8'));
test('both public contracts validate and offline fixture matches the CU preview', () => {
  for (const v of Object.values(demos)) assert.deepEqual(readSnapshot(v), v);
  assert.deepEqual(sample, demos['credit-union']);
  assert.deepEqual(readSnapshot({...sample, positions: [], activity: []}).positions, []);
});
test('rejects ambiguous or malformed exports', () => {
  for (const mutate of [
    s => { s.positions[0].balance = 1.5; }, s => { s.positions[0].balance = '1e-8'; },
    s => { s.positions[0].network = 'Bitcoin'; }, s => { s.positions[2].network = null; },
    s => { s.positions.push(s.positions[0]); }, s => { s.activity[0].positionId = 'absent'; },
    s => { s.activity[0].date = '2030-01-01T00:00:00Z'; }, s => { s.asOf = '2026-02-31T12:00:00Z'; },
    s => { s.positions[0].privateKey = 'unwanted'; },
  ]) {
    const copy = structuredClone(sample); mutate(copy); assert.throws(() => readSnapshot(copy));
  }
});
test('loopback reader authenticates, serves exact decimals and cannot mutate or select other files', {timeout:10000}, async t => {
  const token = randomBytes(32).toString('hex');
  const proc = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url)), file], {
    env: { ...process.env, PORT: '0', COINPAY_SNAPSHOT_TOKEN: token }, stdio: ['ignore','pipe','pipe'],
  });
  const closed = once(proc, 'exit');
  t.after(async () => { if (proc.exitCode === null) proc.kill(); await closed; });
  const lines = createInterface({ input: proc.stdout });
  const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw Error('Reader exited early'); })]);
  const [, origin] = /^Listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
  const url = origin + '/v1/member/overview', headers = { authorization: 'Bearer ' + token };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, {headers:{authorization:'Bearer wrong'}})).status, 401);
  const ok = await fetch(url, {headers});
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('cache-control'), 'no-store'); assert.deepEqual(await ok.json(), sample);
  const bad = await fetch(url, {method:'POST', headers}); assert.equal(bad.status, 405); assert.equal(bad.headers.get('allow'),'GET');
  assert.equal((await fetch(url + '?member=other', {headers})).status, 404);
});
