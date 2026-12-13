import { afterEach, expect, it, vi } from 'vitest';
import { NearIntentsAdapter, nearQuote } from './near-intents';
import { nearAssets } from '../near-assets';

const adapter = new NearIntentsAdapter();
const req = {
  from: 'ETH',
  to: 'USDC_BASE',
  amount: '0.1',
  destinationAddress: '0x' + '2'.repeat(40),
  refundAddress: '0x' + '3'.repeat(40),
};
const depositAddress = '0x' + '4'.repeat(40);
const fake = (patch = {}) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      const output = body.swapType === 'EXACT_OUTPUT';
      return Response.json({
        quoteRequest: { ...body, depositMode: 'SIMPLE' },
        quote: {
          amountIn: '100000000000000000',
          amountOut: output ? body.amount : '150000000',
          minAmountOut: output ? body.amount : '149250000',
          depositAddress,
          deadline: body.deadline,
          timeWhenInactive: body.deadline,
          ...patch,
        },
      });
    })
  );
afterEach(() => vi.unstubAllGlobals());
it('pins chains and prices a dry request without leaking an address', async () => {
  fake();
  const result = await nearQuote({ ...req, amount: '100.000001' }, 'EXACT_OUTPUT', true);
  const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(body).toMatchObject({
    amount: '100000001',
    originAsset: nearAssets.ETH,
    destinationAsset: nearAssets.USDC_BASE,
    dry: true,
  });
  expect(body.recipient).not.toEqual(req.destinationAddress);
  expect(result.deposit).toBeUndefined();
});
it('re-quotes before issuing a simple transfer and protects the minimum', async () => {
  fake();
  const quote = await adapter.quote(req);
  expect((await adapter.createOrder(quote, req)).plan).toMatchObject({
    kind: 'send',
    amount: '0.1',
    to: depositAddress,
  });
  fake({ minAmountOut: '149249999' });
  await expect(adapter.createOrder(quote, req)).rejects.toMatchObject({ code: 'quote_expired' });
});
it.each([
  { depositMemo: '123' },
  { depositAddress: 'wrong' },
  { deadline: 'bad' },
  { amountIn: '1' },
  { timeWhenInactive: new Date(0).toISOString() },
])('refuses unsafe deposits %o', async (patch) => {
  fake(patch);
  await expect(nearQuote(req, 'EXACT_INPUT', false)).rejects.toThrow();
});
it('rejects short settlement and invalid precision', async () => {
  fake({ minAmountOut: '99999' });
  await expect(nearQuote(req, 'EXACT_OUTPUT', false)).rejects.toThrow();
  await expect(nearQuote({ ...req, amount: '1.0000001' }, 'EXACT_OUTPUT', true)).rejects.toThrow();
  await expect(nearQuote({ ...req, refundAddress: '' }, 'EXACT_OUTPUT', false)).rejects.toThrow();
});
it.each([
  ['SUCCESS', undefined, 'manual_review'],
  ['REFUNDED', undefined, 'refunded'],
  ['SUCCESS', 'hash', 'completed'],
])('handles %s %s', async (status, hash, expected) => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      status,
      quoteResponse: { quote: { depositAddress } },
      swapDetails: { amountOut: '150000000', destinationChainTxHashes: [{ hash }] },
    })
  );
  expect(
    await adapter.getStatus({
      providerOrderId: depositAddress,
      inTxHash: null,
      route: { minimum: '149', destination: 'USDC_BASE' },
    })
  ).toMatchObject({ status: expected });
});
