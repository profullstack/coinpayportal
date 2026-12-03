import { describe, it, expect, vi, beforeEach } from 'vitest';

// The revocation list, as the Supabase client sees it.
let revoked: string[] = [];
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ in: async (_col: string, ids: string[]) => ({ data: ids.filter((i) => revoked.includes(i)).map((id) => ({ id })), error: null }) }),
    }),
  }),
}));

import { generateToken } from '@/lib/auth/jwt';
import { generateAccessToken } from './tokens';
import { getAuthUser, FIRST_PARTY_CLI_CLIENT } from './auth';

const SECRET = 'test-secret-key-for-jwt-signing-minimum-32-chars';

const req = (auth: string) => ({ headers: { get: (n: string) => (n === 'authorization' ? auth : null) } }) as never;

describe('getAuthUser and the CoinPay CLI token', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = SECRET;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://db.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
    revoked = [];
  });

  it('accepts the CLI token with the merchant scope, only where the route opts in', async () => {
    const token = generateAccessToken({ id: 'm-1' }, { client_id: FIRST_PARTY_CLI_CLIENT }, ['openid', 'merchant']);
    expect(await getAuthUser(req(`Bearer ${token}`), { allowCliToken: true })).toEqual({ id: 'm-1' });
    expect(await getAuthUser(req(`Bearer ${token}`))).toBeNull();
  });

  it('refuses another app\'s token even with the merchant scope', async () => {
    const token = generateAccessToken({ id: 'm-1' }, { client_id: 'cp_someapp' }, ['openid', 'merchant']);
    expect(await getAuthUser(req(`Bearer ${token}`), { allowCliToken: true })).toBeNull();
  });

  it('refuses a CLI token without the merchant scope, and a revoked one', async () => {
    const plain = generateAccessToken({ id: 'm-1' }, { client_id: FIRST_PARTY_CLI_CLIENT }, ['openid', 'profile']);
    expect(await getAuthUser(req(`Bearer ${plain}`), { allowCliToken: true })).toBeNull();
    const token = generateAccessToken({ id: 'm-1' }, { client_id: FIRST_PARTY_CLI_CLIENT }, ['openid', 'merchant']);
    const { jti } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { jti: string };
    revoked = [`jti:${jti}`];
    expect(await getAuthUser(req(`Bearer ${token}`), { allowCliToken: true })).toBeNull();
  });

  it('still takes a dashboard session first', async () => {
    const session = generateToken({ userId: 'm-2', email: 'x@example.com' }, SECRET);
    expect(await getAuthUser(req(`Bearer ${session}`), { allowCliToken: true })).toEqual({ id: 'm-2' });
  });
});
