import type { SupabaseClient } from '@supabase/supabase-js';
import { getCryptoPrice } from '../rates/tatum';
import { quantizeQuote } from './asset-decimals';
import { getUsdFxRate } from '../rates/fx';
import { z } from 'zod';
import { generatePaymentAddress, type SystemBlockchain } from '../wallets/system-wallet';
import { STATIC_NETWORK_FEES_USD, getEstimatedNetworkFee, getStaticNetworkFee } from './network-fees';
import { isBusinessPaidTier } from '../entitlements/service';
import { safeReturnUrl } from './return-url';

// Re-export network fee utilities
export { STATIC_NETWORK_FEES_USD, getEstimatedNetworkFee, getStaticNetworkFee };

/**
 * Supported blockchains
 */
export type Blockchain =
  | 'BTC' | 'BCH' | 'ETH' | 'POL' | 'SOL'
  | 'DOGE' | 'XRP' | 'ADA' | 'BNB' | 'NANO' | 'AKT'
  | 'USDT' | 'USDT_ETH' | 'USDT_POL' | 'USDT_SOL' | 'USDT_TRON'
  | 'USDC'
  | 'USDC_ETH' | 'USDC_POL' | 'USDC_SOL' | 'USDC_BASE';

/**
 * Payment expiration time in minutes
 * Users have 15 minutes to complete their payment
 */
export const PAYMENT_EXPIRATION_MINUTES = 15;

/**
 * Upper bound on a caller-supplied payment window (90 days).
 *
 * The window is how long the quoted crypto amount stands, so a longer one is
 * price risk the merchant carries. Invoices legitimately need days — a 15
 * minute checkout window on an invoice due next Friday guarantees the payment
 * is marked expired long before the customer pays.
 */
export const MAX_PAYMENT_EXPIRATION_MINUTES = 60 * 24 * 90;

/**
 * Floor on a caller-supplied payment window.
 *
 * Only an upper bound was enforced, so `expires_in_minutes: 0.001` produced a
 * quote that expired before the payer could load the page — every payment
 * against it lands late and strands at the intermediary address, which is the
 * failure mode rescanLateDeposits exists to clean up. One minute is already
 * below any usable checkout.
 */
export const MIN_PAYMENT_EXPIRATION_MINUTES = 1;

/**
 * Bounds on `expires_in_minutes` for the public checkout API
 * (POST /api/payments/create).
 *
 * The route used to drop the field and every checkout got 15 minutes, which is
 * not long enough for a buyer who has to fund a wallet or buy the coin first:
 * one merchant saw 14 of 16 outside checkouts expire with nothing sent. A
 * merchant can now ask for up to two hours. The quoted crypto amount is locked
 * for the whole window and settlement still requires the full quoted amount
 * (lib/payments/tolerance.ts), so the merchant always receives exactly what
 * was quoted; on a volatile asset the longer window is fiat price exposure the
 * merchant opts into, which is why the ceiling is two hours rather than the
 * 90 days invoices are allowed. Stablecoins carry none.
 */
export const CHECKOUT_MIN_EXPIRATION_MINUTES = PAYMENT_EXPIRATION_MINUTES;
export const CHECKOUT_MAX_EXPIRATION_MINUTES = 120;

export type CheckoutWindowResult =
  | { ok: true; minutes: number }
  | { ok: false; error: string };

/**
 * Read a caller's `expires_in_minutes` for a checkout.
 *
 * Absent → the 15-minute default (unchanged behaviour). A number is rounded to
 * whole minutes and clamped into [15, 120] rather than refused, so a client
 * asking for 10 or 240 still gets a working checkout. Anything that is not a
 * finite number is a 400: silently ignoring a typo is how this field went
 * unnoticed in the first place.
 */
export function resolveCheckoutWindow(raw: unknown): CheckoutWindowResult {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, minutes: PAYMENT_EXPIRATION_MINUTES };
  }
  const n = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    return {
      ok: false,
      error: `expires_in_minutes must be a number between ${CHECKOUT_MIN_EXPIRATION_MINUTES} and ${CHECKOUT_MAX_EXPIRATION_MINUTES}`,
    };
  }
  const minutes = Math.min(
    Math.max(Math.round(n), CHECKOUT_MIN_EXPIRATION_MINUTES),
    CHECKOUT_MAX_EXPIRATION_MINUTES
  );
  return { ok: true, minutes };
}

/**
 * Whole minutes between a payment's creation and its expiry, for messages
 * such as the payment.expired webhook reason. Falls back to the default
 * window when either timestamp is missing or unreadable.
 */
export function paymentWindowMinutes(
  createdAt: string | null | undefined,
  expiresAt: string | null | undefined
): number {
  const start = createdAt ? Date.parse(createdAt) : NaN;
  const end = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return PAYMENT_EXPIRATION_MINUTES;
  }
  return Math.max(1, Math.round((end - start) / 60_000));
}

/**
 * Validation schemas
 */
const blockchainSchema = z.enum([
  'BTC', 'BCH', 'ETH', 'POL', 'SOL',
  'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
  'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL', 'USDT_TRON',
  'USDC',
  'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
]);
const amountSchema = z.number().positive('Amount must be greater than zero');
const businessIdSchema = z.string().uuid('Invalid business ID');

/**
 * Types
 */
export interface CreatePaymentInput {
  business_id: string;
  amount: number;
  currency: string;
  blockchain: Blockchain;
  /**
   * Server-controlled retry key. Keep this separate from caller metadata so a
   * public integration cannot reserve another flow's idempotency namespace.
   */
  idempotency_key?: string;
  /**
   * Override for where the merchant's net leg forwards to.
   *
   * Optional, and omitting it does NOT mean the platform keeps the money: the
   * create-payment route resolves the business's own wallet for the chain, falls
   * back to the account-global one, and refuses the payment with "No <coin>
   * wallet configured for this business" when neither exists. The comment here
   * used to say "will use platform wallet if not provided", which is not what any
   * caller does and led at least one integration to hardcode a payee it did not
   * need. See getPaymentReceivingWallet.
   */
  merchant_wallet_address?: string;
  metadata?: Record<string, any>;
  /**
   * Payment window in minutes. Defaults to the 15-minute checkout window.
   * Callers whose payer is not standing at a checkout page (invoices, in
   * particular) must widen this or the payment expires before it can be paid.
   */
  expires_in_minutes?: number;
}

export interface Payment {
  id: string;
  business_id: string;
  amount: number;
  currency: string;
  blockchain: Blockchain;
  status: string;
  crypto_amount?: number;
  crypto_currency?: string;
  /** Resolved payee: the override, else the business or account-global wallet. */
  merchant_wallet_address?: string;
  payment_address?: string;
  tx_hash?: string;
  confirmations?: number;
  metadata?: Record<string, any>;
  created_at: string;
  expires_at?: string;
}

/**
 * Public payment data - safe to expose without authentication.
 * Excludes: business_id, merchant_wallet_address, and all of metadata
 * except the checkout URL the customer is meant to be sent to.
 */
export interface PublicPayment {
  id: string;
  amount: number;
  currency: string;
  blockchain: Blockchain;
  status: string;
  crypto_amount?: number;
  crypto_currency?: string;
  payment_address?: string;
  confirmations?: number;
  created_at: string;
  expires_at?: string;
  /** Customer's deposit transaction. Null until the payment is detected. */
  tx_hash?: string | null;
  /** Forward of the funds to the merchant. Null until the payment is forwarded. */
  forward_tx_hash?: string | null;
  /**
   * Pruned metadata. Published: the card checkout URL (the pay page reads it to
   * offer a "Pay with Card" tab) and the merchant's own return links,
   * redirect_url (after a completed payment) and cancel_url (back to the shop
   * from an expired or abandoned checkout), each only when it is an http(s)
   * URL. These are links the merchant supplied for the customer to follow, so
   * the customer seeing them is the point. The rest of the row's metadata
   * (wallet source, fee breakdown, user ids) stays private.
   */
  metadata?: PublicPaymentMetadata | null;
  /** The merchant's display name, for "Payment to …" and "Back to …". */
  merchant_name?: string | null;
}

export interface PublicPaymentMetadata {
  stripe_checkout_url?: string;
  redirect_url?: string;
  cancel_url?: string;
  /** The hosted checkout session this payment came from, so the buyer can switch method. */
  checkout_url?: string;
}

export { safeReturnUrl };

export interface PaymentResult {
  success: boolean;
  payment?: Payment;
  /** True when an existing payment satisfied an idempotent retry. */
  replayed?: boolean;
  error?: string;
}

export interface PublicPaymentResult {
  success: boolean;
  payment?: PublicPayment;
  error?: string;
}

export interface PaymentListResult {
  success: boolean;
  payments?: Payment[];
  error?: string;
}

function getIdempotencyKey(input: CreatePaymentInput): string | null {
  const value = input.idempotency_key;
  if (typeof value !== 'string') return null;

  const key = value.trim();
  return key || null;
}

async function findIdempotentPayment(
  supabase: SupabaseClient,
  businessId: string,
  idempotencyKey: string
): Promise<{ payment: Payment | null; error: string | null }> {
  const { data, error } = await supabase
    .from('payments')
    .select('*')
    .eq('business_id', businessId)
    .eq('metadata->>idempotency_key', idempotencyKey)
    .maybeSingle();

  return {
    payment: data ? (data as Payment) : null,
    error: error?.message || null,
  };
}

function matchesIdempotentRequest(payment: Payment, input: CreatePaymentInput): boolean {
  const samePayee =
    input.merchant_wallet_address === undefined ||
    (payment.merchant_wallet_address || '') === input.merchant_wallet_address;

  return (
    Number(payment.amount) === input.amount &&
    payment.currency.toUpperCase() === input.currency.toUpperCase() &&
    payment.blockchain === input.blockchain &&
    samePayee
  );
}

function replayPayment(payment: Payment, input: CreatePaymentInput): PaymentResult {
  if (!matchesIdempotentRequest(payment, input)) {
    return {
      success: false,
      error: 'Idempotency key was already used with different payment parameters',
    };
  }

  return { success: true, payment, replayed: true };
}

/**
 * Create a new payment
 */
export async function createPayment(
  supabase: SupabaseClient,
  input: CreatePaymentInput
): Promise<PaymentResult> {
  try {
    // Validate amount first
    const amountResult = amountSchema.safeParse(input.amount);
    if (!amountResult.success) {
      return {
        success: false,
        error: amountResult.error.errors[0].message,
      };
    }

    // Validate blockchain
    const blockchainResult = blockchainSchema.safeParse(input.blockchain);
    if (!blockchainResult.success) {
      return {
        success: false,
        error: 'Invalid blockchain type',
      };
    }

    // Validate business ID
    const businessIdResult = businessIdSchema.safeParse(input.business_id);
    if (!businessIdResult.success) {
      return {
        success: false,
        error: businessIdResult.error.errors[0].message,
      };
    }

    const idempotencyKey = getIdempotencyKey(input);
    if (idempotencyKey && idempotencyKey.length > 255) {
      return {
        success: false,
        error: 'Idempotency key must be at most 255 characters',
      };
    }

    // This guard is also enforced by a unique database index. The read avoids
    // rate lookups and address allocation for ordinary retries; the conflict
    // recovery below handles two requests that pass this read concurrently.
    if (idempotencyKey) {
      const existing = await findIdempotentPayment(supabase, input.business_id, idempotencyKey);
      if (existing.payment) {
        return replayPayment(existing.payment, input);
      }
    }

    // Calculate crypto amount
    const cryptoCurrency = input.blockchain.startsWith('USDC_')
      ? 'USDC'
      : input.blockchain.startsWith('USDT_')
        ? 'USDT'
        : input.blockchain;
    
    // Add the estimated network fee so the merchant receives the full amount
    // after forwarding.
    //
    // `input.amount` is denominated in `input.currency`; getEstimatedNetworkFee
    // returns USD. Adding them directly and then converting the sum *as
    // input.currency* mixed units: for a weak currency the fee was divided by
    // the FX rate and the platform absorbed almost all of the forwarding cost,
    // and for a strong currency the payer was overcharged. Convert the fee into
    // the invoice currency first so both terms share a unit.
    const networkFeeUsd = await getEstimatedNetworkFee(input.blockchain);
    const usdToCurrency = await getUsdFxRate(input.currency);
    const networkFeeInCurrency = networkFeeUsd * usdToCurrency;
    const totalInCurrency = input.amount + networkFeeInCurrency;
    // The same total expressed in USD, for consumers that reason in USD
    // (gas-affordability checks, the payer-facing breakdown).
    const totalAmountUsd = totalInCurrency / usdToCurrency;

    // Quoted at the precision the ASSET can carry, not a blanket eight places:
    // a six-decimal token quoted to eight is an amount no wallet can send, and
    // the payment expires unpaid with the money at the deposit address. See
    // lib/payments/asset-decimals.ts.
    const cryptoAmount = quantizeQuote(
      await getCryptoPrice(totalInCurrency, input.currency, cryptoCurrency),
      input.blockchain
    );

    console.log(`[Payment] Amount: ${input.amount} ${input.currency}, Network fee: $${networkFeeUsd} (${networkFeeInCurrency} ${input.currency}), Total: ${totalInCurrency} ${input.currency}, Crypto: ${cryptoAmount} ${cryptoCurrency}`);

    // Calculate expiration. Defaults to the 15-minute checkout window; callers
    // with a longer-lived payer (invoices) pass their own, clamped so a bad
    // value can't create an effectively immortal quote.
    const requestedWindow = Number(input.expires_in_minutes);
    const windowMinutes = Number.isFinite(requestedWindow) && requestedWindow > 0
      ? Math.min(
          Math.max(requestedWindow, MIN_PAYMENT_EXPIRATION_MINUTES),
          MAX_PAYMENT_EXPIRATION_MINUTES
        )
      : PAYMENT_EXPIRATION_MINUTES;
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + windowMinutes);

    // Never trust the metadata bag to control payment idempotency. Public
    // integrations pass metadata through this service, while the first-class
    // field above is populated only by the route or an internal workflow.
    const paymentMetadata = { ...input.metadata };
    delete paymentMetadata.idempotency_key;

    // Build payment data - merchant_wallet_address is optional
    const paymentData: Record<string, any> = {
      business_id: input.business_id,
      amount: input.amount, // Original amount (without network fee)
      currency: input.currency,
      blockchain: input.blockchain,
      status: 'pending',
      crypto_amount: cryptoAmount, // Includes network fee
      crypto_currency: cryptoCurrency,
      metadata: {
        ...paymentMetadata,
        ...(idempotencyKey && { idempotency_key: idempotencyKey }),
        network_fee_usd: networkFeeUsd,
        // network_fee_amount and total_amount are denominated in
        // input.currency; total_amount_usd is the same total in USD.
        network_fee_amount: networkFeeInCurrency,
        total_amount: totalInCurrency,
        total_amount_currency: input.currency,
        total_amount_usd: totalAmountUsd,
      },
      expires_at: expiresAt.toISOString(),
    };
    
    // Only include merchant_wallet_address if provided
    if (input.merchant_wallet_address) {
      paymentData.merchant_wallet_address = input.merchant_wallet_address;
    }

    // Insert payment
    const { data: payment, error } = await supabase
      .from('payments')
      .insert(paymentData)
      .select()
      .single();

    if (error || !payment) {
      // A concurrent request may have inserted the same idempotency key after
      // our pre-read. Return its row and never allocate another HD address.
      if (idempotencyKey && error?.code === '23505') {
        const existing = await findIdempotentPayment(supabase, input.business_id, idempotencyKey);
        if (existing.payment) {
          return replayPayment(existing.payment, input);
        }

        return {
          success: false,
          error: existing.error || 'Idempotent payment is still being created; retry shortly',
        };
      }

      return {
        success: false,
        error: error?.message || 'Failed to create payment',
      };
    }

    // Generate a unique payment address using the system wallet
    // This is the address customers will pay to
    const paymentAddressCryptocurrency = input.blockchain as SystemBlockchain;

    // Only generate system wallet address for supported blockchains
    const supportedBlockchains: SystemBlockchain[] = [
      'BTC', 'BCH', 'ETH', 'POL', 'SOL', 'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
      'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL', 'USDT_TRON',
      'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
    ];
    if (supportedBlockchains.includes(paymentAddressCryptocurrency)) {
      // Check if merchant has a paid subscription tier for commission rate
      // Paid tier (Professional) = 0.5% commission, Free tier (Starter) = 1% commission
      const isPaidTier = await isBusinessPaidTier(supabase, input.business_id);

      const addressResult = await generatePaymentAddress(
        supabase,
        payment.id,
        input.business_id,
        paymentAddressCryptocurrency,
        input.merchant_wallet_address || '', // Merchant's wallet for forwarding
        cryptoAmount,
        isPaidTier // Pass subscription tier for tiered commission rates
      );

      if (!addressResult.success) {
        // Payment was created but address generation failed.
        //
        // This wrote `status: 'failed'`, which `payments_status_check` does not
        // allow — the permitted values are pending, confirmed, forwarding,
        // forwarded, forwarding_failed and expired, confirmed against the live
        // schema. Postgres rejected the UPDATE, the result was never checked,
        // and the row was left `pending` forever: a payment with no address, on
        // no dashboard's problem list, that nothing would ever reconcile.
        //
        // `expired` is the terminal state the schema actually has for a payment
        // that can never be completed, and the monitor already ignores it. The
        // reason is recorded in metadata either way.
        const failedMetadata = {
          ...(payment.metadata && typeof payment.metadata === 'object'
            ? payment.metadata
            : paymentMetadata),
          error: addressResult.error,
          failure_reason: 'address_generation_failed',
        };
        // Releasing the key is essential: otherwise the unique index makes a
        // transient address-allocation failure poison every future retry.
        delete failedMetadata.idempotency_key;

        const { error: markError } = await supabase
          .from('payments')
          .update({
            status: 'expired',
            metadata: failedMetadata,
          })
          .eq('id', payment.id);

        if (markError) {
          // Unchecked before. If this fails the row really is stranded, so say
          // so rather than reporting only the original error.
          console.error(
            `[Payments] Could not mark payment ${payment.id} as expired after address generation failed:`,
            markError
          );
        }

        return {
          success: false,
          error: `Payment created but address generation failed: ${addressResult.error}`,
        };
      }

      // Return payment with the generated address
      return {
        success: true,
        payment: {
          ...payment,
          payment_address: addressResult.address,
        } as Payment,
      };
    }

    // For unsupported blockchains, return without system wallet address
    return {
      success: true,
      payment: payment as Payment,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Payment creation failed',
    };
  }
}

/**
 * Get a payment by ID
 */
export async function getPayment(
  supabase: SupabaseClient,
  paymentId: string
): Promise<PaymentResult> {
  try {
    const { data: payment, error } = await supabase
      .from('payments')
      .select('*')
      .eq('id', paymentId)
      .single();

    if (error || !payment) {
      return {
        success: false,
        error: error?.message || 'Payment not found',
      };
    }

    return {
      success: true,
      payment: payment as Payment,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get payment',
    };
  }
}

/**
 * Public fields safe to expose without authentication.
 * Excludes: business_id, merchant_wallet_address, metadata
 *
 * Transaction hashes are included deliberately. They are already public — the
 * whole point of a hash is that anyone can look it up on a block explorer, and
 * `payment_address` (also public here) exposes the same chain activity. Both
 * parties to a payment need them to verify settlement themselves, and the
 * authenticated list endpoint is JWT-only, so an integrator polling this
 * endpoint has no other way to obtain them.
 */
const PUBLIC_PAYMENT_FIELDS = [
  'id',
  'amount',
  'currency',
  'blockchain',
  'status',
  'crypto_amount',
  'crypto_currency',
  'payment_address',
  'confirmations',
  'created_at',
  'expires_at',
  'tx_hash',
  'forward_tx_hash',
  // Fetched only so the card checkout URL and return links can be projected
  // out of it below. Never return this column as-is: it holds internal fee
  // math and user ids.
  'metadata',
  // The merchant's display name, embedded through payments_business_id_fkey so
  // business_id itself never leaves the server.
  'businesses(name)',
].join(',');

/**
 * Get payment with only public fields (no auth required).
 * Use for customer-facing payment status pages.
 */
export async function getPaymentPublic(
  supabase: SupabaseClient,
  paymentId: string
): Promise<PublicPaymentResult> {
  try {
    const { data: payment, error } = await supabase
      .from('payments')
      .select(PUBLIC_PAYMENT_FIELDS)
      .eq('id', paymentId)
      .single();

    if (error || !payment) {
      return {
        success: false,
        error: error?.message || 'Payment not found',
      };
    }

    // Cast through unknown since Supabase returns generic type
    const { metadata, businesses, ...publicFields } = payment as unknown as Omit<
      PublicPayment,
      'metadata'
    > & {
      metadata?: Record<string, unknown> | null;
      businesses?: { name?: unknown } | Array<{ name?: unknown }> | null;
    };

    const publicMetadata: PublicPaymentMetadata = {};
    const checkoutUrl = metadata?.stripe_checkout_url;
    if (typeof checkoutUrl === 'string' && checkoutUrl.length > 0) {
      publicMetadata.stripe_checkout_url = checkoutUrl;
    }
    const redirectUrl = safeReturnUrl(metadata?.redirect_url);
    if (redirectUrl) publicMetadata.redirect_url = redirectUrl;
    const cancelUrl = safeReturnUrl(metadata?.cancel_url);
    if (cancelUrl) publicMetadata.cancel_url = cancelUrl;
    // Only our own hosted checkout page, never a caller-supplied URL.
    const sessionId = metadata?.checkout_session_id;
    if (typeof sessionId === 'string' && /^cs_[A-Za-z0-9]{16,64}$/.test(sessionId)) {
      publicMetadata.checkout_url = `/checkout/${sessionId}`;
    }

    const business = Array.isArray(businesses) ? businesses[0] : businesses;
    const merchantName =
      typeof business?.name === 'string' && business.name.trim() ? business.name.trim() : null;

    return {
      success: true,
      payment: {
        ...publicFields,
        metadata: Object.keys(publicMetadata).length > 0 ? publicMetadata : null,
        merchant_name: merchantName,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get payment',
    };
  }
}

/**
 * List payments for a business
 */
export async function listPayments(
  supabase: SupabaseClient,
  businessId: string
): Promise<PaymentListResult> {
  try {
    const { data: payments, error } = await supabase
      .from('payments')
      .select('*')
      .eq('business_id', businessId)
      .order('created_at', { ascending: false });

    if (error) {
      return {
        success: false,
        error: error.message,
      };
    }

    return {
      success: true,
      payments: (payments || []) as Payment[],
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to list payments',
    };
  }
}

/**
 * Check if a payment has expired
 */
export function isPaymentExpired(payment: Payment): boolean {
  if (!payment.expires_at) return false;
  return new Date(payment.expires_at) < new Date();
}

/**
 * Get time remaining for a payment in seconds
 * Returns 0 if expired
 */
export function getPaymentTimeRemaining(payment: Payment): number {
  if (!payment.expires_at) return 0;
  const expiresAt = new Date(payment.expires_at);
  const now = new Date();
  const remaining = Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
  return remaining;
}

/**
 * Format time remaining as MM:SS
 */
export function formatTimeRemaining(seconds: number): string {
  if (seconds <= 0) return '00:00';
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Expire a pending payment
 */
export async function expirePayment(
  supabase: SupabaseClient,
  paymentId: string
): Promise<PaymentResult> {
  try {
    const { data: payment, error } = await supabase
      .from('payments')
      .update({
        status: 'expired',
        updated_at: new Date().toISOString(),
      })
      .eq('id', paymentId)
      .eq('status', 'pending') // Only expire pending payments
      .select()
      .single();

    if (error) {
      return {
        success: false,
        error: error.message,
      };
    }

    if (!payment) {
      return {
        success: false,
        error: 'Payment not found or already processed',
      };
    }

    return {
      success: true,
      payment: payment as Payment,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to expire payment',
    };
  }
}

/**
 * Get payment with expiration status
 * Automatically marks expired payments
 */
export async function getPaymentWithExpirationCheck(
  supabase: SupabaseClient,
  paymentId: string
): Promise<PaymentResult> {
  try {
    const result = await getPayment(supabase, paymentId);
    
    if (!result.success || !result.payment) {
      return result;
    }

    // Check if payment should be expired
    if (result.payment.status === 'pending' && isPaymentExpired(result.payment)) {
      // Expire the payment
      const expireResult = await expirePayment(supabase, paymentId);
      if (expireResult.success && expireResult.payment) {
        return {
          success: true,
          payment: expireResult.payment,
        };
      }
    }

    return result;
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get payment',
    };
  }
}

/**
 * Batch expire all pending payments that have exceeded their time limit
 */
export async function batchExpirePayments(
  supabase: SupabaseClient
): Promise<{ success: boolean; expiredCount: number; error?: string }> {
  try {
    const now = new Date().toISOString();
    
    const { data, error } = await supabase
      .from('payments')
      .update({
        status: 'expired',
        updated_at: now,
      })
      .eq('status', 'pending')
      .lt('expires_at', now)
      .select('id');

    if (error) {
      return {
        success: false,
        expiredCount: 0,
        error: error.message,
      };
    }

    return {
      success: true,
      expiredCount: data?.length || 0,
    };
  } catch (error) {
    return {
      success: false,
      expiredCount: 0,
      error: error instanceof Error ? error.message : 'Failed to batch expire payments',
    };
  }
}
