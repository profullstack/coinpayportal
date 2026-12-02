/**
 * POST /api/dashboard/agent-wallets/challenge — a message for the agent's
 * address to sign, proving control of it before it is registered.
 *
 * Body: { businessId, address }. The business must be one the signed-in
 * merchant owns. The returned `message` is signed with the wallet (EIP-191
 * personal_sign for EVM, signMessage for Solana) and sent back as
 * `ownershipProof: { nonce, signature }` when creating the agent wallet.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, isMerchantAuth } from '@/lib/auth/middleware';
import { listBusinesses } from '@/lib/business/service';
import { createServiceClient } from '@/lib/supabase/service-client';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { issueOwnershipChallenge } from '@/lib/agents/ownership';

export async function POST(request: NextRequest) {
  const supabase = createServiceClient();
  const result = await authenticateRequest(supabase, request.headers.get('authorization'));
  if (!result.success || !result.context || !isMerchantAuth(result.context)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const businesses = await listBusinesses(supabase, result.context.merchantId);
  const owned = businesses.success ? businesses.businesses ?? [] : [];

  const body = await request.json().catch(() => null);
  const businessId = typeof body?.businessId === 'string' ? body.businessId : owned[0]?.id;
  if (!businessId || !owned.some((b) => b.id === businessId)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const rate = await checkRateLimitAsync(businessId, 'agent_wallet_challenge');
  if (!rate.allowed) return NextResponse.json({ error: 'Rate limit exceeded' }, { status: 429 });

  const issued = await issueOwnershipChallenge(supabase, businessId, body?.address);
  if (!issued.ok) return NextResponse.json({ error: issued.error }, { status: issued.status });
  return NextResponse.json({ challenge: issued.challenge }, { status: 201 });
}
