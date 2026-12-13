import type { NextRequest } from 'next/server';
import { getPaymentPublic } from '@/lib/payments/service';
import { requestCountry, exchangeSupabase, json, errorResponse } from '@/lib/exchange/http';
import { engineMode, evaluatePolicy } from '@/lib/exchange/policy';
import { isNearAsset } from '@/lib/exchange/near-assets';
import { nearQuote, nearStatus, validTarget } from '@/lib/exchange/providers/near-intents';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { getClientIp } from '@/lib/web-wallet/client-ip';
import { compareDecimal } from '@/lib/exchange/decimal';

// Anonymous requests can only preview a price. Deposits are bound to an existing
// pending CoinPay payment. Never accept a recipient or settlement amount override.
export async function POST(request: NextRequest) {
  if (engineMode() !== 'public') return json({ error: 'Exchange unavailable' }, 503);
  const input = await request.json().catch(() => null);
  if (!input || !isNearAsset(input.from) || !['preview', 'deposit', 'status'].includes(input.action)) {
    return json({ error: 'Invalid request' }, 400);
  }
  const { from, action, paymentId, refundAddress } = input;
  const rate = await checkRateLimitAsync(
    getClientIp(request) || 'unknown',
    action === 'deposit' ? 'exchange_order' : 'exchange_quote'
  );
  if (!rate.allowed) return json({ error: 'Too many requests. Try again shortly.' }, 429);
  try {
    if (
      (paymentId !== undefined || action !== 'preview') &&
      (typeof paymentId !== 'string' || !/^[a-f0-9-]{36}$/i.test(paymentId))
    ) {
      return json({ error: 'A valid payment ID is required.' }, 400);
    }
    const load = () => getPaymentPublic(exchangeSupabase(), paymentId);
    const payment = paymentId ? (await load()).payment : undefined;
    if (paymentId && !payment) return json({ error: 'Payment unavailable.' }, 404);
    const to = payment ? payment.blockchain : input.to;
    if (!isNearAsset(to) || !to.startsWith('USDC_') || from === to)
      return json({ error: 'Select another network.' }, 400);
    const policy = evaluatePolicy({
      rail: 'crypto_crypto',
      from,
      to,
      provider: 'near_intents',
      country: requestCountry(request),
    });
    if (!policy.allow) return json({ error: 'This route is unavailable.' }, 403);
    if (action === 'status') {
      if (!payment || !validTarget(from, input.deposit)) return json({ error: 'Invalid deposit' }, 400);
      const data = await nearStatus(input.deposit);
      if (data.quoteResponse.quoteRequest?.recipient !== payment.payment_address)
        return json({ error: 'Unknown deposit' }, 404);
      return json({ status: data.status });
    }
    const now = Date.now();
    const deadline = payment
      ? Math.min(now + 300_000, Date.parse(payment.expires_at ?? '') - 120_000)
      : now + 300_000;
    if (
      payment &&
      (payment.status !== 'pending' ||
        payment.tx_hash ||
        !Number.isFinite(deadline) ||
        deadline < now + 90_000 ||
        !validTarget(to, payment.payment_address))
    ) {
      return json({ error: 'Payment unavailable or too close to expiry.' }, 409);
    }
    const amount = payment ? String(payment.crypto_amount) : input.amount;
    if (typeof amount !== 'string' || !/^\d{1,12}(\.\d{1,6})?$/.test(amount))
      return json({ error: 'Enter a USDC amount with up to six decimals.' }, 400);
    const dry = action === 'preview';
    const q = await nearQuote(
      { from, to, amount, refundAddress, destinationAddress: payment?.payment_address },
      'EXACT_OUTPUT',
      dry,
      deadline
    );
    if (!dry && payment) {
      const latest = (await load()).payment;
      if (
        latest?.status !== 'pending' ||
        latest.tx_hash ||
        latest.payment_address !== payment.payment_address ||
        latest.blockchain !== to ||
        String(latest.crypto_amount) !== amount ||
        latest.expires_at !== payment.expires_at ||
        typeof input.maxAmountIn !== 'string' ||
        !/^\d{1,20}(\.\d{1,18})?$/.test(input.maxAmountIn) ||
        compareDecimal(q.amountIn, input.maxAmountIn) > 0
      ) {
        return json({ error: 'Payment or price changed. Get a fresh quote.' }, 409);
      }
    }
    return json({ ...q, from, to });
  } catch (error) {
    return errorResponse(error, 'near-intents');
  }
}
