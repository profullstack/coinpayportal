import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POST } from './route';
import { getPaymentPublic } from '@/lib/payments/service';
import { nearQuote } from '@/lib/exchange/providers/near-intents';

vi.mock('@/lib/exchange/http', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  exchangeSupabase: () => ({}),
}));
vi.mock('@/lib/payments/service', () => ({ getPaymentPublic: vi.fn() }));
vi.mock('@/lib/web-wallet/rate-limit', () => ({ checkRateLimitAsync: async () => ({ allowed: true }) }));
vi.mock('@/lib/exchange/providers/near-intents', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  nearQuote: vi.fn(),
}));
const payment = {
  id: crypto.randomUUID(),
  amount: 20,
  currency: 'USD',
  blockchain: 'USDC_BASE' as const,
  crypto_amount: 20.01,
  status: 'pending',
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 900000).toISOString(),
  payment_address: '0x' + '2'.repeat(40),
};
const input = {
  action: 'deposit',
  paymentId: payment.id,
  amount: '1',
  to: 'USDC_POL',
  from: 'ETH',
  maxAmountIn: '1',
  refundAddress: '0x' + '3'.repeat(40),
};
const post = (body: object) =>
  POST(
    new NextRequest('https://example.com/api/intents/quote', { method: 'POST', body: JSON.stringify(body) })
  );
beforeEach(() => {
  vi.stubEnv('EXCHANGE_ENGINE_ENABLED', 'true');
  vi.mocked(getPaymentPublic).mockResolvedValue({ success: true, payment });
  vi.mocked(nearQuote).mockResolvedValue({
    deposit: 'test',
    amountIn: '1',
    amountOut: '20.01',
    minimum: '20.01',
    expiresAt: Date.now() + 300000,
    eta: 20,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it('binds the recipient, amount and network to the payment', async () => {
  expect((await post(input)).status).toBe(200);
  expect(nearQuote).toHaveBeenCalledWith(
    expect.objectContaining({
      amount: '20.01',
      to: 'USDC_BASE',
      destinationAddress: payment.payment_address,
    }),
    'EXACT_OUTPUT',
    false,
    expect.any(Number)
  );
});
it('rejects unbound, disabled and expired deposits', async () => {
  expect((await post({ ...input, paymentId: undefined })).status).toBe(400);
  vi.mocked(getPaymentPublic).mockResolvedValue({
    success: true,
    payment: { ...payment, expires_at: new Date().toISOString() },
  });
  expect((await post(input)).status).toBe(409);
  vi.stubEnv('EXCHANGE_DISABLED_PROVIDERS', 'near_intents');
  expect((await post(input)).status).toBe(403);
  expect(nearQuote).not.toHaveBeenCalled();
});
it('withholds a deposit on price increase or a concurrent payment', async () => {
  expect((await post({ ...input, maxAmountIn: '0.99' })).status).toBe(409);
  vi.mocked(getPaymentPublic)
    .mockResolvedValueOnce({ success: true, payment })
    .mockResolvedValueOnce({ success: true, payment: { ...payment, status: 'confirmed' } });
  expect((await post(input)).status).toBe(409);
});
