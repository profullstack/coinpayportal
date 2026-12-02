/**
 * POST /api/v1/agents/challenge — a message for the agent's address to sign.
 *
 * Body: { address }. The business is the API key's. Sign the returned
 * `message` with the agent's key (EIP-191 personal_sign for EVM, ed25519
 * signMessage for Solana) and send `ownershipProof: { nonce, signature }` to
 * POST /api/v1/agents. Challenges expire after ten minutes and are single-use.
 *
 * Same `payouts:create` scope as registering the agent itself.
 */

import { NextRequest, NextResponse } from 'next/server';
import { resolveScopedKey, scopesSatisfy } from '@/lib/auth/scoped-keys';
import { createServiceClient } from '@/lib/supabase/service-client';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { issueOwnershipChallenge } from '@/lib/agents/ownership';

export async function POST(request: NextRequest) {
  try {
    const apiKey = request.headers.get('x-api-key') || request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!apiKey) return NextResponse.json({ error: 'API key required' }, { status: 401 });
    const supabase = createServiceClient();
    const resolved = await resolveScopedKey(supabase, apiKey);
    if (!resolved) return NextResponse.json({ error: 'Invalid or inactive API key' }, { status: 401 });
    if (!scopesSatisfy(resolved.scopes, 'payouts:create')) {
      return NextResponse.json({ error: 'This API key lacks the payouts:create scope' }, { status: 403 });
    }
    const businessId = resolved.business.id;

    const rate = await checkRateLimitAsync(businessId, 'agent_wallet_challenge');
    if (!rate.allowed) return NextResponse.json({ error: 'Rate limit exceeded' }, { status: 429 });

    const body = await request.json().catch(() => null);
    const issued = await issueOwnershipChallenge(supabase, businessId, body?.address);
    if (!issued.ok) return NextResponse.json({ error: issued.error }, { status: issued.status });
    return NextResponse.json({ challenge: issued.challenge }, { status: 201 });
  } catch {
    return NextResponse.json({ error: 'Could not issue an ownership challenge' }, { status: 500 });
  }
}
