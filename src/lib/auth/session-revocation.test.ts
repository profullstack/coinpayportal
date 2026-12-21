import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  isRevokedSession,
  noteSessionsRevoked,
  presentedSessionToken,
  sessionClaims,
  _resetSessionRevocationCache,
} from './session-revocation';

const SECRET = 'test-jwt-secret-key-for-testing-purposes-only';

function session(userId: string, iat: number) {
  return jwt.sign({ userId, email: 'm@example.com', iat }, SECRET, { algorithm: 'HS256', expiresIn: '7d' });
}

describe('session revocation after a password reset', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = SECRET;
  });
  beforeEach(() => _resetSessionRevocationCache());

  const now = Math.floor(Date.now() / 1000);

  it('refuses a session issued before sessions_valid_after', async () => {
    const lookup = vi.fn().mockResolvedValue(new Date((now - 60) * 1000));
    expect(await isRevokedSession(session('m1', now - 3600), lookup)).toBe(true);
  });

  it('keeps a session issued after the reset (the new login)', async () => {
    const lookup = vi.fn().mockResolvedValue(new Date((now - 60) * 1000));
    expect(await isRevokedSession(session('m1', now - 10), lookup)).toBe(false);
  });

  it('keeps every session when the account was never reset', async () => {
    const lookup = vi.fn().mockResolvedValue(null);
    expect(await isRevokedSession(session('m1', now - 3600), lookup)).toBe(false);
  });

  it('ignores OAuth access tokens, API keys and forged tokens', async () => {
    const lookup = vi.fn().mockResolvedValue(new Date());
    const oauth = jwt.sign({ sub: 'm1', token_type: 'access', userId: 'm1' }, SECRET);
    const forged = jwt.sign({ userId: 'm1', iat: now - 3600 }, 'other-secret');
    expect(await isRevokedSession(oauth, lookup)).toBe(false);
    expect(await isRevokedSession('cp_live_abc', lookup)).toBe(false);
    expect(await isRevokedSession(forged, lookup)).toBe(false);
    expect(sessionClaims(forged)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('caches the cut-off per merchant and takes a local reset at once', async () => {
    const lookup = vi.fn().mockResolvedValue(null);
    const old = session('m2', now - 3600);
    expect(await isRevokedSession(old, lookup)).toBe(false);
    expect(await isRevokedSession(old, lookup)).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(1);
    noteSessionsRevoked('m2', new Date());
    expect(await isRevokedSession(old, lookup)).toBe(true);
  });

  it('fails open when the lookup errors', async () => {
    const lookup = vi.fn().mockRejectedValue(new Error('db down'));
    expect(await isRevokedSession(session('m3', now - 3600), lookup)).toBe(false);
  });

  it('reads the bearer header before the cookie', () => {
    expect(presentedSessionToken('Bearer a.b.c', 'x.y.z')).toBe('a.b.c');
    expect(presentedSessionToken(null, 'x.y.z')).toBe('x.y.z');
    expect(presentedSessionToken(null, null)).toBeNull();
  });
});
