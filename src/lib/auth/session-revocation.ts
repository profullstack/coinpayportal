import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyToken } from './jwt';
import { getJwtSecret } from '@/lib/secrets';
import { tryCreateServiceClient } from '@/lib/supabase/service-client';

/**
 * Dashboard session JWTs are stateless and live for 7 days. Before this, a
 * password reset changed the hash and nothing else: every token already issued
 * (another browser, a stolen cookie) kept working until it expired, so
 * resetting the password could not lock an intruder out.
 *
 * merchants.sessions_valid_after is the cut-off. A session token whose `iat`
 * is older than it is refused at the proxy, before any route runs, so the 60+
 * routes that call verifyToken() directly are covered without each of them
 * doing a database read.
 */

/** How long one merchant's cut-off is trusted from memory, per process. */
const CACHE_MS = 10_000;
const MAX_ENTRIES = 50_000;

type Entry = { at: number; validAfterSec: number | null };
const cache = new Map<string, Entry>();

export type ValidAfterLookup = (userId: string) => Promise<Date | null>;

export interface SessionClaims {
  userId: string;
  iat: number;
}

/**
 * The subject and issue time of a dashboard session token, or null for
 * anything else (OAuth access tokens, API keys, garbage, expired tokens).
 */
export function sessionClaims(token: string | null | undefined): SessionClaims | null {
  if (!token || token.split('.').length !== 3) return null;
  let decoded: unknown;
  try {
    decoded = verifyToken(token, getJwtSecret());
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object') return null;
  const p = decoded as Record<string, unknown>;
  if (p.token_type === 'access') return null;
  if (typeof p.userId !== 'string' || !p.userId) return null;
  if (typeof p.iat !== 'number') return null;
  return { userId: p.userId, iat: p.iat };
}

let warnedMissingColumn = false;

async function dbLookup(userId: string): Promise<Date | null> {
  const supabase: SupabaseClient | null = tryCreateServiceClient();
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('merchants')
    .select('sessions_valid_after')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    if (!warnedMissingColumn) {
      warnedMissingColumn = true;
      console.error('[session-revocation] lookup failed:', error.message);
    }
    throw new Error(error.message);
  }
  const v = (data as { sessions_valid_after?: string | null } | null)?.sessions_valid_after;
  return v ? new Date(v) : null;
}

function toSec(d: Date | null): number | null {
  return d ? Math.floor(d.getTime() / 1000) : null;
}

/**
 * True when the token is a dashboard session issued before the merchant's
 * sessions were revoked. Fails open on a lookup error (logged): the routes
 * behind this would not be reachable either if the database were down.
 */
export async function isRevokedSession(
  token: string | null | undefined,
  lookup: ValidAfterLookup = dbLookup,
  now: number = Date.now()
): Promise<boolean> {
  const claims = sessionClaims(token);
  if (!claims) return false;

  let entry = cache.get(claims.userId);
  if (!entry || now - entry.at > CACHE_MS) {
    try {
      entry = { at: now, validAfterSec: toSec(await lookup(claims.userId)) };
    } catch {
      return false;
    }
    if (cache.size >= MAX_ENTRIES) cache.clear();
    cache.set(claims.userId, entry);
  }
  return entry.validAfterSec !== null && claims.iat < entry.validAfterSec;
}

/** Make a revocation take effect in this process at once, not after CACHE_MS. */
export function noteSessionsRevoked(userId: string, at: Date): void {
  cache.set(userId, { at: Date.now(), validAfterSec: toSec(at) });
}

/** Test helper. */
export function _resetSessionRevocationCache(): void {
  cache.clear();
}

/** Bearer header first, then the dashboard's `token` cookie. */
export function presentedSessionToken(
  authorization: string | null,
  cookieToken: string | null | undefined
): string | null {
  if (authorization?.startsWith('Bearer ')) {
    const t = authorization.slice(7).trim();
    if (t) return t;
  }
  return cookieToken || null;
}
