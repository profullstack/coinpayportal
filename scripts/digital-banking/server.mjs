// Run with Node 24+. This single-member evaluation server is separate from the public site.
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { readSnapshot } from '../../src/lib/digital-banking/snapshot.ts';

function stop(message) { console.error(message); process.exit(1); }
const secret = process.env.COINPAY_SNAPSHOT_TOKEN;
if (!secret || !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) stop('Set COINPAY_SNAPSHOT_TOKEN to a random token of 32–128 URL-safe characters.');
if (!process.argv[2]) stop('Pass a v1 snapshot file path.');
const port = Number(process.env.PORT ?? 8094);
if (!Number.isInteger(port) || port < 0 || port > 65535) stop('Invalid PORT.');
const hash = s => createHash('sha256').update(s).digest();
const expected = hash('Bearer ' + secret);
let body;
try {
  const f = await open(process.argv[2], 'r');
  try {
    const stat = await f.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
    body = JSON.stringify(readSnapshot(JSON.parse(await f.readFile('utf8'))));
  } finally { await f.close(); }
} catch { stop('Could not load a valid v1 snapshot (regular JSON file, maximum 1 MiB).'); }
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!timingSafeEqual(hash(req.headers.authorization ?? ''), expected)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end('{"error":"unauthorized"}');
  } else if (req.url !== '/v1/member/overview') {
    res.writeHead(404).end('{"error":"not found"}');
  } else if (req.method !== 'GET') {
    res.writeHead(405, { Allow: 'GET' }).end('{"error":"read only"}');
  } else {
    res.writeHead(200).end(body);
  }
});
server.on('error', () => stop('Could not start the local evaluation server.'));
server.listen(port, '127.0.0.1', () => console.log('Listening on http://127.0.0.1:' + server.address().port));
