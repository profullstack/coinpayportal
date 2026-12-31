/**
 * Nanswap adapter: swaps into and out of Nano (XNO).
 *
 * The web wallet already holds, sends and receives NANO, but none of the other
 * providers list it (ChangeNOW, THORChain and NEAR Intents carry no XNO). Nanswap
 * does, against the wallet's other assets, so every route here has NANO on
 * exactly one side.
 *
 * Like ChangeNOW it is a deposit-address swap: the user's wallet sends to
 * `payinAddress` and Nanswap pays out to the destination. Estimates and limits
 * need no key; creating an order needs NANSWAP_API_KEY (https://nanswap.com/API),
 * so the adapter stays unconfigured, and the router skips it, until that is set.
 *
 * API: https://api.nanswap.com/v1 (get-limits, get-estimate, create-order,
 * get-order). Amounts come back as JSON numbers, so they are turned into plain
 * decimal strings here before anything else sees them.
 */

import { getAsset } from '../assets';
import { compareDecimal } from '../decimal';
import {
  ExchangeError,
  type ExchangeAdapter,
  type ExchangeAsset,
  type ExchangeOrderStatus,
  type ExchangeQuote,
  type ExchangeQuoteRequest,
  type OrderRef,
  type ProviderOrder,
  type ProviderStatusUpdate,
} from '../types';
import { validateAddress, type WalletChain } from '@/lib/web-wallet/identity';

const BASE_URL = 'https://api.nanswap.com/v1/';
const TIMEOUT_MS = 9_000;
// Estimates carry no expiry; the order is re-priced by Nanswap when funds arrive.
const QUOTE_TTL_MS = 10 * 60 * 1000;

/**
 * CoinPay asset -> Nanswap ticker (the keys of /all-currencies). Every pair was
 * checked live in both directions against get-limits and get-estimate.
 * XRP is left out on purpose: Nanswap needs a destination tag for it and a
 * plain `send` plan carries none.
 */
export const NANSWAP_TICKERS: Readonly<Record<ExchangeAsset, string>> = {
  NANO: 'XNO',
  BTC: 'BTC',
  BCH: 'BCH',
  ETH: 'ETH',
  SOL: 'SOL',
  BNB: 'BNB-BSC',
  DOGE: 'DOGE',
  ADA: 'ADA',
  POL: 'MATIC',
  USDC_ETH: 'USDC-ETH',
  USDT_ETH: 'USDT-ETH',
  USDC_POL: 'USDC-MATIC',
  USDT_POL: 'USDT-MATIC',
  USDC_SOL: 'USDC-SOL',
  USDT_SOL: 'USDT-SOL',
  USDC_BASE: 'USDC-BASE',
};

/** Nanswap's order status words: waiting, exchanging, sending, completed, error. */
const STATUS_MAP: Record<string, ExchangeOrderStatus> = {
  waiting: 'awaiting_user_action',
  exchanging: 'pending',
  sending: 'pending',
  completed: 'completed',
  // No refund status exists; a failed order is settled with Nanswap support.
  error: 'manual_review',
};

const WARNINGS = [
  'Nanswap may pause a swap and request verification under its own policy.',
  'Nanswap orders carry no refund address: a failed swap is refunded through Nanswap support, quoting the order id.',
];

/**
 * A JSON amount as a plain decimal string cut to `decimals` places (rounding
 * down). `String(1e-7)` is "1e-7", which decimal.ts would refuse.
 */
export function plainDecimal(value: unknown, decimals: number): string | null {
  let s: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    s = String(value);
  } else if (typeof value === 'string') {
    s = value.trim();
  } else {
    return null;
  }
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(s);
  if (!m) return null;
  let digits = m[1] + (m[2] ?? '');
  let point = m[1].length + Number(m[3] ?? 0);
  if (point <= 0) {
    digits = '0'.repeat(1 - point) + digits;
    point = 1;
  } else if (point > digits.length) {
    digits = digits.padEnd(point, '0');
  }
  const whole = digits.slice(0, point).replace(/^0+(?=\d)/, '');
  const frac = digits.slice(point, point + decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

function unavailable(message = 'Nanswap is unavailable. Request a new quote.') {
  return new ExchangeError(message, 'provider_unavailable', 502);
}

async function call(path: string, init?: { body?: object; key?: string }): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(BASE_URL + path, {
      method: init?.body ? 'POST' : 'GET',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'coinpayportal-exchange',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.key ? { 'nanswap-api-key': init.key } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw unavailable();
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw unavailable();
  }
  if (!data || typeof data !== 'object') throw unavailable();
  const body = data as Record<string, unknown>;
  // Nanswap answers some refusals with HTTP 200 and an `error` field.
  if (!response.ok || body.error) {
    const said = typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : '';
    throw unavailable(said ? `Nanswap: ${said}` : undefined);
  }
  return body;
}

function query(params: Record<string, string>) {
  return new URLSearchParams(params).toString();
}

export class NanswapAdapter implements ExchangeAdapter {
  readonly id = 'nanswap' as const;
  readonly label = 'Nanswap';

  isConfigured(): boolean {
    return !!process.env.NANSWAP_API_KEY;
  }

  supports(from: ExchangeAsset, to: ExchangeAsset): boolean {
    if (from === to) return false;
    if ((from === 'NANO') === (to === 'NANO')) return false;
    return from in NANSWAP_TICKERS && to in NANSWAP_TICKERS && !!getAsset(from) && !!getAsset(to);
  }

  async quote(req: ExchangeQuoteRequest): Promise<ExchangeQuote> {
    if (!this.supports(req.from, req.to)) {
      throw new ExchangeError(`Nanswap does not support ${req.from}->${req.to}`, 'unsupported');
    }
    const from = NANSWAP_TICKERS[req.from];
    const to = NANSWAP_TICKERS[req.to];
    const inDecimals = getAsset(req.from)!.decimals;
    const outDecimals = getAsset(req.to)!.decimals;

    const limits = await call(`get-limits?${query({ from, to })}`);
    const min = plainDecimal(limits.min, inDecimals);
    const max = limits.max == null ? null : plainDecimal(limits.max, inDecimals);
    if (min && compareDecimal(req.amount, min) < 0) {
      throw new ExchangeError(`Below Nanswap's minimum of ${min} ${req.from}.`, 'below_minimum');
    }
    if (max && compareDecimal(req.amount, max) > 0) {
      throw new ExchangeError(`Above Nanswap's maximum of ${max} ${req.from}.`, 'invalid_request');
    }

    const estimate = await call(`get-estimate?${query({ from, to, amount: req.amount })}`);
    const out = plainDecimal(estimate.amountTo, outDecimals);
    if (!out || compareDecimal(out, '0') <= 0) throw unavailable();

    return {
      provider: this.id,
      from: req.from,
      to: req.to,
      amountIn: req.amount,
      expectedAmountOut: out,
      fees: {}, // Nanswap folds its fee into the rate
      minAmountIn: min ?? undefined,
      expiresAt: Date.now() + QUOTE_TTL_MS,
      etaSeconds: null,
      verification: 'provider_may_require',
      warnings: [...WARNINGS],
      route: { from, to },
    };
  }

  async createOrder(
    _accepted: ExchangeQuote,
    req: ExchangeQuoteRequest & { destinationAddress: string }
  ): Promise<ProviderOrder> {
    if (!this.supports(req.from, req.to)) {
      throw new ExchangeError(`Nanswap does not support ${req.from}->${req.to}`, 'unsupported');
    }
    const key = process.env.NANSWAP_API_KEY;
    if (!key) throw new ExchangeError('Nanswap is not configured', 'provider_unavailable', 503);
    const fromAsset = getAsset(req.from)!;

    const order = await call('create-order', {
      key,
      body: {
        from: NANSWAP_TICKERS[req.from],
        to: NANSWAP_TICKERS[req.to],
        amount: Number(req.amount),
        toAddress: req.destinationAddress,
      },
    });

    const id = typeof order.id === 'string' && order.id ? order.id : null;
    const payin = typeof order.payinAddress === 'string' ? order.payinAddress : '';
    if (!id || !validateAddress(payin, fromAsset.chain as WalletChain)) {
      throw unavailable('Nanswap returned no usable deposit address');
    }
    // A plain send cannot carry a memo; never issue a plan that would lose funds.
    if (order.payinExtraId) {
      throw new ExchangeError('Nanswap asked for a deposit memo this wallet cannot send', 'unsupported', 502);
    }
    const payout = typeof order.payoutAddress === 'string' ? order.payoutAddress : '';
    if (payout.toLowerCase() !== req.destinationAddress.toLowerCase()) {
      throw unavailable('Nanswap order pays out to a different address');
    }
    // The order must be for the amount the wallet is about to send.
    const echoed = plainDecimal(order.expectedAmountFrom, fromAsset.decimals);
    if (echoed && Math.abs(Number(echoed) - Number(req.amount)) > Number(req.amount) * 1e-9) {
      throw unavailable('Nanswap order amount does not match the quote');
    }

    const expectedOut = plainDecimal(order.expectedAmountTo, getAsset(req.to)!.decimals);
    return {
      providerOrderId: id,
      plan: {
        kind: 'send',
        chain: req.from,
        to: payin,
        amount: req.amount,
        expiresAt: null,
      },
      details: {
        depositAddress: payin,
        ...(expectedOut ? { expectedAmountOut: expectedOut } : {}),
        ...(typeof order.fullLink === 'string' ? { trackingUrl: order.fullLink } : {}),
      },
    };
  }

  async getStatus(ref: OrderRef): Promise<ProviderStatusUpdate | null> {
    if (!ref.providerOrderId) return null;
    const order = await call(`get-order?${query({ id: ref.providerOrderId })}`);
    const word = String(order.status ?? '');
    const status = STATUS_MAP[word] ?? 'manual_review';
    const inTxHash = typeof order.payinHash === 'string' && order.payinHash ? order.payinHash : undefined;
    if (status === 'completed') {
      // "completed" with no payout hash is a claim, not evidence: park it.
      const outTxHash = typeof order.payoutHash === 'string' && order.payoutHash ? order.payoutHash : null;
      if (!outTxHash) return { status: 'manual_review', providerStatus: `${word}:no_payout_hash`, inTxHash };
      // 18 places: the scale of exchange_orders.amount_out.
      const amountOut = plainDecimal(order.amountTo, 18) ?? undefined;
      return { status, providerStatus: word, inTxHash, outTxHash, amountOut };
    }
    return { status, providerStatus: word, inTxHash };
  }
}
