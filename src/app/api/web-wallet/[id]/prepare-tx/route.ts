import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { prepareTransaction } from '@/lib/web-wallet/prepare-tx';
import { checkTransactionAllowed } from '@/lib/web-wallet/settings';
import { authenticateWalletRequest } from '@/lib/web-wallet/auth';
import { walletSuccess, WalletErrors } from '@/lib/web-wallet/response';
import { checkRateLimit } from '@/lib/web-wallet/rate-limit';
import type { WalletChain } from '@/lib/web-wallet/identity';
import { isValidChain } from '@/lib/web-wallet/identity';

/**
 * POST /api/web-wallet/:id/prepare-tx
 * Prepare an unsigned transaction for client-side signing.
 * Requires authentication.
 * Rate limited: 60 requests/minute per IP, then 1000/hour per authenticated
 * wallet — sized so the extension's bulk payouts can run to completion.
 *
 * Body:
 *   from_address - Sender address (must belong to wallet)
 *   to_address   - Recipient address
 *   chain        - Target chain (BTC, ETH, etc.)
 *   amount       - Amount to send (in native units)
 *   priority     - Fee priority: low | medium | high (default: medium)
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    // Rate limit by IP
    const clientIp = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const rateCheck = checkRateLimit(clientIp, 'prepare_tx');
    if (!rateCheck.allowed) {
      console.log(`[PrepareTx] POST /prepare-tx rate limited for IP ${clientIp}`);
      return WalletErrors.rateLimited(rateCheck.resetAt - Math.floor(Date.now() / 1000));
    }

    console.log(`[PrepareTx] POST /prepare-tx for wallet ${id}`);

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseKey) {
      return WalletErrors.configError();
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // Read raw body for signature verification
    const rawBody = await request.text();

    // Authenticate
    const authHeader = request.headers.get('authorization');
    const auth = await authenticateWalletRequest(
      supabase,
      authHeader,
      'POST',
      `/api/web-wallet/${id}/prepare-tx`,
      rawBody
    );

    if (!auth.success) {
      return WalletErrors.unauthorized(auth.error);
    }

    if (auth.walletId !== id) {
      return WalletErrors.forbidden('Cannot access another wallet');
    }

    // The per-wallet budget is the one that actually bounds abuse: the IP above
    // is shared by everyone behind a NAT, so it has to stay loose enough for a
    // legitimate batch. Checked here because it needs a verified wallet id.
    const walletRateCheck = checkRateLimit(id, 'prepare_tx_wallet');
    if (!walletRateCheck.allowed) {
      console.log(`[PrepareTx] POST /prepare-tx rate limited for wallet ${id}`);
      return WalletErrors.rateLimited(walletRateCheck.resetAt - Math.floor(Date.now() / 1000));
    }

    // Parse body
    const body = JSON.parse(rawBody);
    const { from_address, to_address, chain, amount, priority } = body;
    // NANO only: pocket receivable funds without sending. Moves nothing out of
    // the wallet, so the spend-limit / whitelist check does not apply.
    const receiveOnly = chain === 'NANO' && body.receive_only === true;

    if (receiveOnly) {
      if (!from_address) {
        return WalletErrors.badRequest('MISSING_FIELDS', 'from_address and chain are required');
      }
    } else if (!from_address || !to_address || !chain || !amount) {
      return WalletErrors.badRequest('MISSING_FIELDS', 'from_address, to_address, chain, and amount are required');
    }

    // Check security settings (spend limits, whitelist)
    if (isValidChain(chain) && !receiveOnly) {
      const securityCheck = await checkTransactionAllowed(
        supabase,
        id,
        to_address,
        parseFloat(amount),
        chain as WalletChain
      );
      if (!securityCheck.allowed) {
        return WalletErrors.badRequest('SECURITY_CHECK_FAILED', securityCheck.reason);
      }
    }

    // Prepare the unsigned transaction
    const result = await prepareTransaction(supabase, id, {
      from_address,
      to_address: receiveOnly ? from_address : to_address,
      chain,
      amount: receiveOnly ? '0' : amount,
      priority,
      ...(receiveOnly ? { receive_only: true } : {}),
    });

    if (!result.success) {
      if (
        result.code === 'INVALID_CHAIN' || result.code === 'INVALID_ADDRESS' || result.code === 'INVALID_AMOUNT' ||
        ((chain === 'NANO' || chain === 'AKT') && (result.code === 'INSUFFICIENT_BALANCE' || result.code === 'NOTHING_TO_RECEIVE'))
      ) {
        return WalletErrors.badRequest(result.code, result.error);
      }
      if (result.code === 'ADDRESS_NOT_FOUND') {
        return WalletErrors.notFound('address');
      }
      return WalletErrors.serverError(result.error);
    }

    return walletSuccess(result.data as any, 201);
  } catch (error) {
    console.error('Prepare transaction error:', error);
    return WalletErrors.serverError();
  }
}
