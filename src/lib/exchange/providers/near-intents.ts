import bs58 from 'bs58';
import { isAddress } from 'ethers';
import { validateAddress } from '@/lib/web-wallet/identity';
import { getAsset } from '../assets';
import { fromBaseUnits, toBaseUnits } from '../decimal';
import { nearAssets, isNearAsset, type NearAsset } from '../near-assets';
import {
  ExchangeError,
  type ExchangeAdapter,
  type ExchangeQuote,
  type ExchangeQuoteRequest,
  type OrderRef,
  type ProviderOrder,
  type ProviderStatusUpdate,
} from '../types';

const endpoint = 'https://1click.chaindefuser.com/v0/';
const unavailable = () =>
  new ExchangeError('NEAR Intents route unavailable. Request a new quote.', 'provider_unavailable', 502);
const positive = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,60}$/.test(v);

export function validTarget(asset: NearAsset, address: unknown): address is string {
  return (
    typeof address === 'string' &&
    validateAddress(address, asset) &&
    !/^(0x0{40}|1{32})$/i.test(address) &&
    (asset === 'SOL' || asset === 'USDC_SOL' ? bs58.decode(address).length === 32 : isAddress(address))
  );
}

function previewAddress(asset: NearAsset) {
  // 1Click requires both fields even for anonymous, non-executable price requests.
  return asset === 'SOL' || asset === 'USDC_SOL'
    ? 'So11111111111111111111111111111111111111112'
    : '0x1111111111111111111111111111111111111111';
}

async function request(path: string, body?: object) {
  const jwt = process.env.NEAR_INTENTS_JWT;
  try {
    const response = await fetch(endpoint + path, {
      method: body ? 'POST' : 'GET',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: 'Bearer ' + jwt } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(9000),
    });
    if (!response.ok) throw unavailable();
    return await response.json();
  } catch {
    throw unavailable();
  }
}

export async function nearQuote(
  req: ExchangeQuoteRequest,
  mode: 'EXACT_INPUT' | 'EXACT_OUTPUT',
  dry: boolean,
  deadline = Date.now() + 300_000
) {
  const { from, to } = req;
  if (!isNearAsset(from) || !isNearAsset(to) || from === to)
    throw new ExchangeError('Unsupported pair', 'unsupported');
  const refundTo = dry ? previewAddress(from) : req.refundAddress;
  const recipient = dry ? previewAddress(to) : req.destinationAddress;
  if (!validTarget(from, refundTo) || !validTarget(to, recipient)) {
    throw new ExchangeError('Check the refund and destination addresses.', 'invalid_request');
  }
  const exactIn = mode === 'EXACT_INPUT';
  const decimals = getAsset(exactIn ? from : to)!.decimals;
  if (
    !/^\d{1,20}(\.\d{1,38})?$/.test(req.amount) ||
    /[1-9]/.test(req.amount.split('.')[1]?.slice(decimals) ?? '')
  ) {
    throw new ExchangeError('Invalid amount or precision', 'invalid_request');
  }
  const amount = toBaseUnits(req.amount, decimals).toString();
  if (!positive(amount)) throw new ExchangeError('Amount must be positive', 'invalid_request');
  const body = {
    dry,
    swapType: mode,
    slippageTolerance: 50,
    originAsset: nearAssets[from],
    destinationAsset: nearAssets[to],
    depositType: 'ORIGIN_CHAIN',
    recipientType: 'DESTINATION_CHAIN',
    refundType: 'ORIGIN_CHAIN',
    refundTo,
    recipient,
    amount,
    deadline: new Date(deadline).toISOString(),
  };
  const result = await request('quote', body);
  const q = result?.quote;
  const echo = result?.quoteRequest;
  if (
    !echo ||
    Object.entries(body).some(([k, v]) => echo[k] !== v) ||
    !positive(q?.amountIn) ||
    !positive(q?.amountOut) ||
    !positive(q?.minAmountOut) ||
    BigInt(q.minAmountOut) > BigInt(q.amountOut) ||
    (exactIn ? q.amountIn !== amount : q.amountOut !== amount || q.minAmountOut !== amount)
  )
    throw unavailable();
  const expiresAt = dry
    ? Date.now() + 45_000
    : Math.min(deadline, Date.parse(q.deadline), Date.parse(q.timeWhenInactive));
  if (
    !dry &&
    (!validTarget(from, q.depositAddress) ||
      q.depositMemo ||
      echo.depositMode !== 'SIMPLE' ||
      !Number.isFinite(expiresAt) ||
      expiresAt < Date.now() + 30_000)
  )
    throw unavailable();
  return {
    amountIn: fromBaseUnits(q.amountIn, getAsset(from)!.decimals),
    amountOut: fromBaseUnits(q.amountOut, getAsset(to)!.decimals),
    minimum: fromBaseUnits(q.minAmountOut, getAsset(to)!.decimals),
    expiresAt,
    deposit: dry ? undefined : String(q.depositAddress),
    eta: Number.isSafeInteger(q.timeEstimate) ? Number(q.timeEstimate) : null,
  };
}

export async function nearStatus(address: string) {
  const data = await request('status?depositAddress=' + encodeURIComponent(address));
  if (data?.quoteResponse?.quote?.depositAddress !== address || typeof data.status !== 'string')
    throw unavailable();
  return data;
}

export class NearIntentsAdapter implements ExchangeAdapter {
  readonly id = 'near_intents';
  readonly label = 'NEAR Intents';
  isConfigured() {
    return true;
  } // 1Click supports public quotes and deposits without a JWT.
  supports(from: string, to: string) {
    return from !== to && isNearAsset(from) && isNearAsset(to);
  }
  async quote(req: ExchangeQuoteRequest): Promise<ExchangeQuote> {
    const q = await nearQuote(req, 'EXACT_INPUT', true);
    return {
      provider: this.id,
      from: req.from,
      to: req.to,
      amountIn: req.amount,
      expectedAmountOut: q.amountOut,
      fees: {},
      expiresAt: q.expiresAt,
      etaSeconds: q.eta,
      verification: 'provider_may_require',
      warnings: [
        '1Click handles the deposit. Provider fees are included. Minimum output ' + q.minimum + ' ' + req.to,
      ],
      route: { minimum: q.minimum },
    };
  }
  async createOrder(
    accepted: ExchangeQuote,
    req: ExchangeQuoteRequest & { destinationAddress: string }
  ): Promise<ProviderOrder> {
    const q = await nearQuote(req, 'EXACT_INPUT', false);
    const min = accepted.route.minimum;
    if (typeof min !== 'string' || toBaseUnits(q.minimum, 18) < toBaseUnits(min, 18)) {
      throw new ExchangeError('Price changed. Get a fresh quote.', 'quote_expired', 409);
    }
    return {
      providerOrderId: q.deposit!,
      plan: { kind: 'send', chain: req.from, amount: q.amountIn, to: q.deposit!, expiresAt: q.expiresAt },
      details: { minimum: q.minimum, destination: req.to },
    };
  }
  async getStatus(ref: OrderRef): Promise<ProviderStatusUpdate | null> {
    if (!ref.providerOrderId) return null;
    const data = await nearStatus(ref.providerOrderId);
    const providerStatus = String(data.status);
    const details = data.swapDetails;
    const outTxHash = details?.destinationChainTxHashes?.[0]?.hash;
    const inTxHash = details?.originChainTxHashes?.[0]?.hash;
    switch (providerStatus) {
      case 'PENDING_DEPOSIT':
        return null;
      case 'KNOWN_DEPOSIT_TX':
      case 'PROCESSING':
        return { status: 'pending', providerStatus, inTxHash };
      case 'REFUNDED':
        return { status: 'refunded', providerStatus, inTxHash };
      case 'SUCCESS': {
        if (
          typeof outTxHash === 'string' &&
          outTxHash &&
          isNearAsset(ref.route.destination) &&
          positive(details.amountOut)
        ) {
          const amountOut = fromBaseUnits(details.amountOut, getAsset(ref.route.destination)!.decimals);
          if (
            typeof ref.route.minimum === 'string' &&
            toBaseUnits(amountOut, 18) >= toBaseUnits(ref.route.minimum, 18)
          )
            return { status: 'completed', providerStatus, outTxHash, inTxHash, amountOut };
        }
        return { status: 'manual_review', providerStatus };
      }
      default:
        return { status: 'manual_review', providerStatus };
    }
  }
}
