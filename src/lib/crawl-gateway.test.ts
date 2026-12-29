import { afterEach, describe, it, expect, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { gate, signedIn } from './crawl-gateway';

/**
 * The lockout reported 2026-10-28: an agent on an old or headless Chrome string
 * was answered 402 on /login, /oauth and /api, so a lapsed OAuth token could
 * never be renewed. Sign-in, the app and credentialed callers are never sold;
 * a content page still is.
 */
const STALE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const HEADLESS = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36';

// A declared training crawler: charged from its first request, with no allowance,
// so a session test that uses it proves the session and not the browser string.
const CRAWLER = 'GPTBot/1.0';

const get = (path: string, ua: string, headers: Record<string, string> = {}) =>
  new Request(`https://coinpayportal.com${path}`, { headers: { 'user-agent': ua, accept: 'text/html', ...headers } });

/** How many more content pages this caller reads before the gateway answers 402 (25 = never, within reason). */
const pagesBeforeCharged = async (ua: string, headers: Record<string, string>) => {
  for (let read = 0; read < 25; read++) {
    if ((await gate(get('/blog', ua, headers) as never))?.status === 402) return read;
  }
  return 25;
};

// Made per run: a literal here reads as a hardcoded credential to the scanner.
const SECRET = crypto.randomUUID();

afterEach(() => vi.unstubAllEnvs());

describe('crawl gateway', () => {
  const app = [
    '/login',
    '/signup',
    '/oauth/authorize?client_id=cp_x&response_type=code',
    '/api/oauth/authorize',
    '/api/oauth/token',
    '/api/health',
    '/api/payments/create',
    '/dashboard',
    '/pay/abc',
    '/checkout/cs_1',
    '/invoices/inv_1/pay',
    '/web-wallet',
    '/api/webhooks/coinpay',
  ];

  // How an integrator learns to pay us; an agent with no Base wallet was quoted 1 USDC for it.
  const docs = ['/robots.txt', '/sitemap.xml', '/docs', '/docs/sdk', '/docs/prompts', '/llms.txt', '/llms-full.txt', '/openapi.yaml', '/openapi.json', '/.well-known/oauth-authorization-server'];

  it('never charges the docs, to any agent, in any format', async () => {
    for (const ua of [STALE, HEADLESS, 'GPTBot/1.0', 'ClaudeBot/1.0', 'python-requests/2.31']) {
      for (const accept of ['text/html', 'application/json', 'text/markdown']) {
        for (const path of docs) expect(await gate(get(path, ua, { accept }) as never), `${path} ${ua} ${accept}`).toBeFalsy();
      }
    }
  });

  it('still charges a lookalike of a docs path', async () => {
    expect((await gate(get('/docsearch', 'GPTBot/1.0') as never))?.status).toBe(402);
    expect((await gate(get('/sitemap.xml.bak', 'GPTBot/1.0') as never))?.status).toBe(402);
  });

  for (const ua of [STALE, HEADLESS]) {
    it(`never charges sign-in or the app (${ua.match(/\w*Chrome\/\d+/)?.[0]})`, async () => {
      for (const path of app) expect(await gate(get(path, ua) as never), path).toBeFalsy();
    });

  }

  // What the gateway does with a suspect browser string on a content page.
  // It used to answer 402 at once; that turned people away, so since 0.15.3 a
  // stale string that asks the way a browser does reads the page, and since
  // 0.16 the other suspect strings read `suspectAllowance` pages per address
  // before the 402. The app paths above stay free after the allowance is spent.
  it('lets a stale browser that asks for a page read it, however many', async () => {
    const from = { 'x-forwarded-for': '203.0.113.31' };
    for (let i = 0; i < 30; i++) expect(await gate(get('/blog', STALE, from) as never), `request ${i + 1}`).toBeFalsy();
  });

  for (const [what, ua, headers] of [
    ['a stale browser string that does not ask like a browser', STALE, { accept: 'application/json', 'x-forwarded-for': '203.0.113.32' }],
    ['a headless browser', HEADLESS, { 'x-forwarded-for': '203.0.113.33' }],
  ] as const) {
    it(`still charges ${what} for a content page, once its allowance is spent`, async () => {
      expect(await gate(get('/blog', ua, headers) as never), 'first page').toBeFalsy();
      expect(await pagesBeforeCharged(ua, headers)).toBeLessThanOrEqual(20);
      expect((await gate(get('/blog', ua, headers) as never))?.status).toBe(402);
      for (const path of app) expect(await gate(get(path, ua, headers) as never), path).toBeFalsy();
    });
  }

  it('never charges a caller holding a valid session', async () => {
    vi.stubEnv('JWT_SECRET', SECRET);
    const headers = { cookie: `theme=dark; token=${jwt.sign({ userId: 'u1' }, SECRET, { algorithm: 'HS256', expiresIn: '1h' })}` };
    expect(await signedIn(get('/blog', CRAWLER, headers))).toBe(true);
    expect(await gate(get('/blog', CRAWLER, headers) as never)).toBeFalsy();
  });

  it('charges a forged, expired or lookalike session, and a bare bearer token on a content page', async () => {
    vi.stubEnv('JWT_SECRET', SECRET);
    for (const headers of [
      { cookie: `token=${jwt.sign({ userId: 'u1' }, 'not-the-secret', { algorithm: 'HS256' })}` },
      { cookie: `token=${jwt.sign({ userId: 'u1', exp: Math.floor(Date.now() / 1000) - 60 }, SECRET, { algorithm: 'HS256' })}` },
      { cookie: 'token=eyJhbGciOi' },
      { cookie: 'csrf_token=abc' },
      { authorization: 'Bearer cpat_abc' },
      { 'x-api-key': 'cp_live_abc' },
    ]) {
      expect(await signedIn(get('/blog', CRAWLER, headers))).toBe(false);
      expect((await gate(get('/blog', CRAWLER, headers) as never))?.status).toBe(402);
    }
  });

  it('honours no session at all without a secret to check it against', async () => {
    vi.stubEnv('JWT_SECRET', '');
    const headers = { cookie: `token=${jwt.sign({ userId: 'u1' }, SECRET, { algorithm: 'HS256' })}` };
    expect(await signedIn(get('/blog', STALE, headers))).toBe(false);
  });
});
