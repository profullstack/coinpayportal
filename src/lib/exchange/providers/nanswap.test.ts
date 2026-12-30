import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NanswapAdapter, NANSWAP_TICKERS, plainDecimal } from './nanswap';
import { getAsset, normalizeAsset } from '../assets';
import { ExchangeError } from '../types';

const adapter = new NanswapAdapter();
const NANO_ADDR = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
const BTC_ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const ETH_ADDR = '0x' + '4'.repeat(40);

type Reply = Record<string, unknown> | ((url: URL, init?: RequestInit) => Record<string, unknown>);

function fakeNanswap(routes: Record<string, Reply>, status = 200) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      calls.push({ url, init });
      const name = url.pathname.replace('/v1/', '');
      const reply = routes[name];
      if (!reply) return Response.json({ error: 'Not found' }, { status: 404 });
      return Response.json(typeof reply === 'function' ? reply(url, init) : reply, { status });
    })
  );
  return calls;
}

beforeEach(() => vi.stubEnv('NANSWAP_API_KEY', 'test-key'));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('assets', () => {
  it('lists NANO with its 30 decimals and accepts the XNO ticker', () => {
    expect(getAsset('NANO')).toMatchObject({ chain: 'NANO', decimals: 30 });
    expect(normalizeAsset('xno')).toBe('NANO');
    expect(normalizeAsset('nano')).toBe('NANO');
  });

  it('maps only assets the wallet holds, and never XRP', () => {
    for (const asset of Object.keys(NANSWAP_TICKERS)) expect(getAsset(asset)).toBeDefined();
    expect(NANSWAP_TICKERS).not.toHaveProperty('XRP');
  });
});

describe('plainDecimal', () => {
  it('expands exponent notation and cuts to the asset precision', () => {
    expect(plainDecimal(1e-7, 8)).toBe('0.0000001');
    expect(plainDecimal(4.2e-9, 8)).toBe('0');
    expect(plainDecimal(219.71039660682737, 30)).toBe('219.71039660682737');
    expect(plainDecimal(0.0004155, 8)).toBe('0.0004155');
    expect(plainDecimal(1.5e21, 18)).toBe('1500000000000000000000');
    expect(plainDecimal('12.3400', 6)).toBe('12.34');
  });

  it('refuses what is not an amount', () => {
    expect(plainDecimal(-1, 8)).toBeNull();
    expect(plainDecimal(Number.NaN, 8)).toBeNull();
    expect(plainDecimal('1,5', 8)).toBeNull();
    expect(plainDecimal(null, 8)).toBeNull();
  });
});

describe('NanswapAdapter.supports', () => {
  it('routes only pairs with NANO on exactly one side', () => {
    expect(adapter.supports('BTC', 'NANO')).toBe(true);
    expect(adapter.supports('NANO', 'USDC_BASE')).toBe(true);
    expect(adapter.supports('BTC', 'ETH')).toBe(false);
    expect(adapter.supports('NANO', 'NANO')).toBe(false);
    expect(adapter.supports('XRP', 'NANO')).toBe(false);
  });

  it('is configured only with an API key', () => {
    expect(adapter.isConfigured()).toBe(true);
    vi.stubEnv('NANSWAP_API_KEY', '');
    expect(adapter.isConfigured()).toBe(false);
  });
});

describe('NanswapAdapter.quote', () => {
  it('prices with the chain-specific tickers and returns plain decimals', async () => {
    const calls = fakeNanswap({
      'get-limits': { min: 0.0000147, max: 0.0833 },
      'get-estimate': { amountTo: 219.71039660682737, amountFrom: 0.001 },
    });
    const q = await adapter.quote({ from: 'BTC', to: 'NANO', amount: '0.001' });
    expect(q).toMatchObject({
      provider: 'nanswap',
      amountIn: '0.001',
      expectedAmountOut: '219.71039660682737',
      minAmountIn: '0.0000147',
      verification: 'provider_may_require',
    });
    expect(calls[1].url.searchParams.get('from')).toBe('BTC');
    expect(calls[1].url.searchParams.get('to')).toBe('XNO');
    expect(calls.every((c) => !new Headers(c.init?.headers).has('nanswap-api-key'))).toBe(true);
  });

  it('sends USDC on Polygon as USDC-MATIC and reads a tiny output exactly', async () => {
    const calls = fakeNanswap({
      'get-limits': { min: 14.58208, max: null },
      'get-estimate': { amountTo: 4.2e-7, amountFrom: 20 },
    });
    const q = await adapter.quote({ from: 'NANO', to: 'BTC', amount: '20' });
    expect(q.expectedAmountOut).toBe('0.00000042');
    expect(calls[0].url.searchParams.get('from')).toBe('XNO');

    fakeNanswap({ 'get-limits': { min: 0.27, max: 4600 }, 'get-estimate': { amountTo: 99.5 } });
    await adapter.quote({ from: 'USDC_POL', to: 'NANO', amount: '20' });
    expect(new URL(String(vi.mocked(fetch).mock.calls[0][0])).searchParams.get('from')).toBe('USDC-MATIC');
  });

  it('refuses an amount below the minimum before asking for an estimate', async () => {
    const calls = fakeNanswap({ 'get-limits': { min: 14.58208, max: 18957.3 } });
    await expect(adapter.quote({ from: 'NANO', to: 'BTC', amount: '10' })).rejects.toMatchObject({
      code: 'below_minimum',
    });
    expect(calls).toHaveLength(1);
  });

  it('turns an error body sent with HTTP 200 into provider_unavailable', async () => {
    fakeNanswap({
      'get-limits': { min: 1, max: null },
      'get-estimate': { error: true, message: 'Not available' },
    });
    const err = await adapter.quote({ from: 'ETH', to: 'NANO', amount: '1' }).catch((e) => e);
    expect(err).toBeInstanceOf(ExchangeError);
    expect(err).toMatchObject({ code: 'provider_unavailable', message: 'Nanswap: Not available' });
  });

  it('refuses unsupported pairs without a request', async () => {
    const calls = fakeNanswap({});
    await expect(adapter.quote({ from: 'BTC', to: 'ETH', amount: '1' })).rejects.toMatchObject({ code: 'unsupported' });
    expect(calls).toHaveLength(0);
  });
});

describe('NanswapAdapter.createOrder', () => {
  const quote = { provider: 'nanswap' } as never;

  it('creates the order with the key and returns a send plan to the deposit address', async () => {
    const calls = fakeNanswap({
      'create-order': (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return {
          id: 'zYkxDxfmYRM',
          from: body.from,
          to: body.to,
          expectedAmountFrom: body.amount,
          expectedAmountTo: 219.7,
          payinAddress: BTC_ADDR,
          payoutAddress: body.toAddress,
          fullLink: 'https://nanswap.com/transaction/zYkxDxfmYRM',
        };
      },
    });
    const po = await adapter.createOrder(quote, { from: 'BTC', to: 'NANO', amount: '0.001', destinationAddress: NANO_ADDR });
    expect(po).toEqual({
      providerOrderId: 'zYkxDxfmYRM',
      plan: { kind: 'send', chain: 'BTC', to: BTC_ADDR, amount: '0.001', expiresAt: null },
      details: {
        depositAddress: BTC_ADDR,
        expectedAmountOut: '219.7',
        trackingUrl: 'https://nanswap.com/transaction/zYkxDxfmYRM',
      },
    });
    const sent = calls[0];
    expect(sent.init?.method).toBe('POST');
    expect(new Headers(sent.init?.headers).get('nanswap-api-key')).toBe('test-key');
    expect(JSON.parse(String(sent.init?.body))).toEqual({ from: 'BTC', to: 'XNO', amount: 0.001, toAddress: NANO_ADDR });
  });

  it('pays a NANO deposit to a Nano address', async () => {
    fakeNanswap({
      'create-order': (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return { id: 'o1', expectedAmountFrom: 20, payinAddress: NANO_ADDR, payoutAddress: body.toAddress };
      },
    });
    const po = await adapter.createOrder(quote, { from: 'NANO', to: 'USDC_BASE', amount: '20', destinationAddress: ETH_ADDR });
    expect(po.plan).toMatchObject({ kind: 'send', chain: 'NANO', to: NANO_ADDR, amount: '20' });
  });

  const refusals: [string, Record<string, unknown>][] = [
    ['a deposit memo', { payinExtraId: '1234' }],
    ['a payout to another address', { payoutAddress: 'nano_1111111111111111111111111111111111111111111111111111hifc8npp' }],
    ['a deposit address for another chain', { payinAddress: NANO_ADDR }],
    ['a different amount', { expectedAmountFrom: 0.002 }],
    ['no order id', { id: '' }],
  ];
  for (const [what, patch] of refusals) {
    it(`refuses an order with ${what}`, async () => {
      fakeNanswap({
        'create-order': {
          id: 'o2',
          expectedAmountFrom: 0.001,
          payinAddress: BTC_ADDR,
          payoutAddress: NANO_ADDR,
          ...patch,
        },
      });
      await expect(
        adapter.createOrder(quote, { from: 'BTC', to: 'NANO', amount: '0.001', destinationAddress: NANO_ADDR })
      ).rejects.toBeInstanceOf(ExchangeError);
    });
  }

  it('does not create an order without a key', async () => {
    const calls = fakeNanswap({});
    vi.stubEnv('NANSWAP_API_KEY', '');
    await expect(
      adapter.createOrder(quote, { from: 'BTC', to: 'NANO', amount: '0.001', destinationAddress: NANO_ADDR })
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(calls).toHaveLength(0);
  });
});

describe('NanswapAdapter.getStatus', () => {
  const ref = { providerOrderId: 'o3', inTxHash: null, route: {} };

  it('maps the status words', async () => {
    for (const [word, status] of [
      ['waiting', 'awaiting_user_action'],
      ['exchanging', 'pending'],
      ['sending', 'pending'],
      ['error', 'manual_review'],
      ['something-new', 'manual_review'],
    ]) {
      fakeNanswap({ 'get-order': { id: 'o3', status: word, payinHash: 'abc' } });
      expect(await adapter.getStatus(ref)).toEqual({ status, providerStatus: word, inTxHash: 'abc' });
    }
  });

  it('accepts completed only with a payout hash', async () => {
    fakeNanswap({ 'get-order': { id: 'o3', status: 'completed', amountTo: 219.7, payinHash: 'in' } });
    expect(await adapter.getStatus(ref)).toMatchObject({ status: 'manual_review', providerStatus: 'completed:no_payout_hash' });

    fakeNanswap({ 'get-order': { id: 'o3', status: 'completed', amountTo: 4.2e-7, payinHash: 'in', payoutHash: 'out' } });
    expect(await adapter.getStatus(ref)).toEqual({
      status: 'completed',
      providerStatus: 'completed',
      inTxHash: 'in',
      outTxHash: 'out',
      amountOut: '0.00000042',
    });
  });

  it('has nothing to poll without an order id', async () => {
    expect(await adapter.getStatus({ providerOrderId: null, inTxHash: null, route: {} })).toBeNull();
  });
});
