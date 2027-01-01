/**
 * Escrow Service
 *
 * Anonymous CUSTODIAL escrow using platform HD wallet addresses.
 * Both humans and AI agents can create/fund/release/dispute escrows.
 *
 * Custody note: the escrow address is derived from the platform's own seed
 * (`SYSTEM_MNEMONIC_*` via generatePaymentAddress), so for the whole escrow
 * window CoinPay holds the key and could move the funds. That is custodial —
 * this file used to call itself "non-custodial", which was wrong. The
 * non-custodial path is `src/lib/multisig/engine.ts` (2-of-3, CoinPay holds
 * one key). Keep `/custody` and `docs/ESCROW.md` in sync with any change here.
 *
 * Flow:
 * 1. Create escrow → generates HD wallet address for deposit
 * 2. Depositor sends crypto to escrow address
 * 3. Monitor detects deposit → status: funded
 * 4. Depositor releases → funds forwarded to beneficiary (minus fee) → settled
 *    OR dispute → arbiter resolves → settled or refunded
 */

import { isSanctionedAddress, SANCTIONED_ADDRESS_ERROR } from '@/lib/compliance/sanctioned-addresses';
import { isRetiredAddress, RETIRED_ADDRESS_ERROR } from '@/lib/wallets/retired-addresses';
import type { SupabaseClient } from '@supabase/supabase-js';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import {
  generatePaymentAddress,
  isPlatformFeeWallet,
  type SystemBlockchain,
} from '../wallets/system-wallet';
import { isValidPayoutAddress } from '../blockchain/address-format';
import { getFeePercentage } from '../payments/fees';
import { getExchangeRate } from '../rates/tatum';
import { sendEscrowWebhook } from '../webhooks/service';
import { secretsMatch } from '../auth/secret-compare';
import type {
  CreateEscrowInput,
  Escrow,
  EscrowPublic,
  EscrowEvent,
  EscrowEventType,
  EscrowStatus,
  EscrowChain,
  CreateEscrowResult,
  EscrowActionResult,
} from './types';

// ── Validation ──────────────────────────────────────────────

const chainSchema = z.enum([
  'BTC', 'BCH', 'ETH', 'POL', 'SOL',
  'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
  'USDT', 'USDC',
  'USDC_ETH', 'USDC_POL', 'USDC_SOL',
]);

const createEscrowSchema = z.object({
  chain: z.enum([
    'BTC', 'BCH', 'ETH', 'POL', 'SOL',
    'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
    'USDT', 'USDC',
    'USDC_ETH', 'USDC_POL', 'USDC_SOL',
  ], { required_error: 'chain is required', invalid_type_error: 'chain is required' }),
  amount: z.number({ required_error: 'amount is required', invalid_type_error: 'amount must be a number' }).positive('amount must be greater than zero'),
  depositor_address: z.string({ required_error: 'depositor_address is required' }).min(10, 'depositor_address must be at least 10 characters'),
  beneficiary_address: z.string({ required_error: 'beneficiary_address is required' }).min(10, 'beneficiary_address must be at least 10 characters'),
  allow_auto_release: z.boolean({ invalid_type_error: 'allow_auto_release must be a boolean' }).optional(),
  arbiter_address: z.string().min(10, 'arbiter_address must be at least 10 characters').optional(),
  metadata: z.record(z.unknown()).optional(),
  business_id: z.string({ invalid_type_error: 'business_id must be a string' }).uuid('business_id must be a valid UUID').optional(),
  series_id: z.string({ invalid_type_error: 'series_id must be a string' }).uuid('series_id must be a valid UUID').optional(),
  expires_in_hours: z.number({ invalid_type_error: 'expires_in_hours must be a number' }).positive('expires_in_hours must be positive').max(720, 'expires_in_hours must be at most 720 (30 days)').optional(),
  depositor_email: z.string().email('depositor_email must be a valid email').optional(),
  beneficiary_email: z.string().email('beneficiary_email must be a valid email').optional(),
  marketplace_fee_percent: z.number({ invalid_type_error: 'marketplace_fee_percent must be a number' }).positive('marketplace_fee_percent must be greater than zero').max(20, 'marketplace_fee_percent must be at most 20').optional(),
  marketplace_fee_address: z.string().min(10, 'marketplace_fee_address must be at least 10 characters').optional(),
  notify_parties: z.boolean({ invalid_type_error: 'notify_parties must be a boolean' }).optional(),
});

// ── Helpers ─────────────────────────────────────────────────

function generateToken(): string {
  return `esc_${randomBytes(32).toString('hex')}`;
}

/**
 * Drop the bearer credentials (release/beneficiary tokens) and the key row id
 * before an escrow leaves the API. Every route that returns escrow rows must
 * pass them through here: the tokens alone authorise release and refund.
 */
export function stripTokens(escrow: Escrow): EscrowPublic {
  const {
    release_token: _r,
    beneficiary_token: _b,
    escrow_address_id: _e,
    ...pub
  } = escrow;
  return pub;
}

function mapChainToSystemBlockchain(chain: EscrowChain): SystemBlockchain {
  // The system wallet uses the same chain identifiers
  return chain as SystemBlockchain;
}

// ── Event Logging ───────────────────────────────────────────

async function logEvent(
  supabase: SupabaseClient,
  escrowId: string,
  eventType: EscrowEventType,
  actor: string,
  details: Record<string, unknown> = {}
): Promise<void> {
  await supabase.from('escrow_events').insert({
    escrow_id: escrowId,
    event_type: eventType,
    actor,
    details,
  });
}

// ── Core Service ────────────────────────────────────────────

/**
 * Create a new escrow
 */
export async function createEscrow(
  supabase: SupabaseClient,
  input: CreateEscrowInput,
  isPaidTier: boolean = false
): Promise<CreateEscrowResult> {
  // Validate input
  const parsed = createEscrowSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.errors[0].message };
  }
  let data = parsed.data;

  // Depositor and beneficiary can't be the same
  if (data.depositor_address === data.beneficiary_address) {
    return { success: false, error: 'Depositor and beneficiary must be different addresses' };
  }

  // IA-016: escrow addresses were checked by `.min(10)` and nothing else — no
  // chain-format validation and no reserved-address check — while
  // /api/payments/create validates both for exactly the same kind of payout
  // leg. Sibling asymmetry again (§2.3).
  //
  // Two separate problems. A malformed address means a release broadcasts to
  // somewhere unspendable and the funds are gone with no recourse, which
  // `.min(10)` does nothing about. And naming a platform fee wallet as the
  // depositor or beneficiary makes the escrow leg indistinguishable from a fee
  // payment, corrupting reconciliation on both — the reason payments/create
  // rejects it there.
  const addressLegs: [string, string | undefined][] = [
    ['depositor_address', data.depositor_address],
    ['beneficiary_address', data.beneficiary_address],
    ['arbiter_address', data.arbiter_address],
  ];

  for (const [field, address] of addressLegs) {
    if (!address) continue;

    // `false` = malformed for this chain → reject. `null` = a chain we have no
    // validator for → do not block a legitimate escrow on a check we cannot
    // make. Same three-state contract as payments/create.
    if (isValidPayoutAddress(address, data.chain as SystemBlockchain) === false) {
      return { success: false, error: `Invalid ${data.chain} ${field}` };
    }

    if (isPlatformFeeWallet(address)) {
      return { success: false, error: `${field} may not be a platform wallet` };
    }

    // OFAC SDN screening: no escrow leg (payer, payee or arbiter) may be a
    // sanctioned address.
    if (isSanctionedAddress(address)) {
      return { success: false, error: `${field}: ${SANCTIONED_ADDRESS_ERROR}` };
    }
    if (isRetiredAddress(address)) {
      return { success: false, error: `${field}: ${RETIRED_ADDRESS_ERROR}` };
    }
  }

  // Auto-detect emails from wallet addresses if not provided.
  //
  // Convenient — it lets an escrow notify a counterparty who was identified
  // only by address — but the resolved value must NOT be echoed back to the
  // caller. Doing so turned escrow creation into an oracle mapping any
  // on-chain address to the email of the merchant who owns it, enumerable
  // across the whole merchant base by anyone who could create escrows. That is
  // also the input `NEW-04` needed: a victim's email address.
  //
  // Which emails were resolved rather than supplied is tracked here and
  // redacted from the response below. The row keeps them, so notification still
  // works.
  const autoResolved = { depositor: false, beneficiary: false };

  // notify_parties: false is for a platform that settles escrows on its
  // users' behalf and tells them itself (ugig pays gig invoices through an
  // escrow it releases the moment it is funded). Its counterparties never
  // asked CoinPay for mail, and a 1-hour escrow would trip every expiry
  // reminder at once, so no email is stored, supplied or looked up. Emails
  // only drive notifications (and merchant-JWT read access by email), never
  // where funds go.
  if (data.notify_parties === false) {
    data = { ...data, depositor_email: undefined, beneficiary_email: undefined };
  } else if (!data.depositor_email || !data.beneficiary_email) {
    const lookupEmail = async (address: string): Promise<string | null> => {
      // 1. merchant_wallets → merchants
      try {
        const { data: row } = await supabase
          .from('merchant_wallets')
          .select('merchant_id, merchants!inner(email)')
          .eq('wallet_address', address)
          .eq('is_active', true)
          .limit(1)
          .single();
        const m = Array.isArray(row?.merchants) ? row.merchants[0] : row?.merchants;
        if (m?.email) return m.email;
      } catch { /* not found */ }

      // 2. business_wallets → businesses → merchants
      try {
        const { data: row } = await supabase
          .from('business_wallets')
          .select('business_id, businesses!inner(merchant_id, merchants!inner(email))')
          .eq('wallet_address', address)
          .eq('is_active', true)
          .limit(1)
          .single();
        const biz = Array.isArray(row?.businesses) ? row.businesses[0] : row?.businesses;
        const m = biz ? (Array.isArray(biz.merchants) ? biz.merchants[0] : biz.merchants) : null;
        if (m?.email) return m.email;
      } catch { /* not found */ }

      return null;
    };

    if (!data.depositor_email) {
      const email = await lookupEmail(data.depositor_address);
      if (email) {
        data = { ...data, depositor_email: email };
        autoResolved.depositor = true;
      }
    }
    if (!data.beneficiary_email) {
      const email = await lookupEmail(data.beneficiary_address);
      if (email) {
        data = { ...data, beneficiary_email: email };
        autoResolved.beneficiary = true;
      }
    }
  }

  try {
    // Generate tokens
    const releaseToken = generateToken();
    const beneficiaryToken = generateToken();

    // Create a temporary payment ID for address generation
    // We'll create the escrow row first, then generate the address
    const tempPaymentId = crypto.randomUUID();

    // We need a business_id for generatePaymentAddress — use a system placeholder if none
    const businessId = data.business_id || null;

    // Get USD price for reference
    let amountUsd: number | null = null;
    try {
      const rate = await getExchangeRate(data.chain, 'USD');
      if (rate) {
        amountUsd = data.amount * rate;
      }
    } catch {
      // Price lookup is non-critical
    }

    // Calculate fee.
    //
    // The rate comes from the tier resolved by the caller against the escrow's
    // OWNING business (verified in the route). The result is bounded here so a
    // bad rate — or a future caller passing something unexpected — cannot store
    // a fee that exceeds the escrow itself, which would make the beneficiary
    // leg negative at settlement.
    const feeRate = getFeePercentage(isPaidTier);
    const feeAmount = data.amount * feeRate;

    if (!Number.isFinite(feeAmount) || feeAmount < 0 || feeAmount >= data.amount) {
      return {
        success: false,
        error: `Refusing to create an escrow with an out-of-range fee (${feeAmount} of ${data.amount}).`,
      };
    }

    // Marketplace fee: the owning business's cut of a release, paid as its own
    // leg at settlement. The route resolves the payee from that business's
    // wallets, so an escrow can only ever pay its fee to the business that
    // created it. Both fees together must leave the beneficiary something.
    let marketplaceFeeAmount = 0;
    if (data.marketplace_fee_percent) {
      if (!businessId) {
        return { success: false, error: 'marketplace_fee_percent requires an owning business' };
      }
      if (!data.marketplace_fee_address) {
        return { success: false, error: `No ${data.chain} wallet to receive the marketplace fee` };
      }
      marketplaceFeeAmount = data.amount * (data.marketplace_fee_percent / 100);
      if (
        !Number.isFinite(marketplaceFeeAmount) ||
        marketplaceFeeAmount <= 0 ||
        feeAmount + marketplaceFeeAmount >= data.amount
      ) {
        return {
          success: false,
          error: `Refusing to create an escrow with an out-of-range marketplace fee (${marketplaceFeeAmount} of ${data.amount}).`,
        };
      }
    }

    // Calculate expiry
    const expiresInHours = data.expires_in_hours || 24;
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000).toISOString();

    // Generate escrow address using system wallet
    const blockchain = mapChainToSystemBlockchain(data.chain);

    // We need to generate the address. The generatePaymentAddress function
    // requires a payment_id and business_id for the payment_addresses table.
    // For escrow, we'll create a dummy payment reference or generate the address directly.
    const addrResult = await generateEscrowAddress(
      supabase,
      blockchain,
      data.amount,
      data.beneficiary_address,
      isPaidTier
    );

    if (!addrResult.success || !addrResult.address) {
      return { success: false, error: addrResult.error || 'Failed to generate escrow address' };
    }

    // Insert escrow row
    const { data: escrow, error: insertError } = await supabase
      .from('escrows')
      .insert({
        depositor_address: data.depositor_address,
        beneficiary_address: data.beneficiary_address,
        allow_auto_release: data.allow_auto_release ?? false,
        arbiter_address: data.arbiter_address || null,
        escrow_address_id: addrResult.addressId || null,
        escrow_address: addrResult.address,
        chain: data.chain,
        amount: data.amount,
        amount_usd: amountUsd,
        fee_amount: feeAmount,
        marketplace_fee_percent: data.marketplace_fee_percent ?? null,
        marketplace_fee_amount: marketplaceFeeAmount,
        marketplace_fee_address: marketplaceFeeAmount > 0 ? data.marketplace_fee_address : null,
        status: 'pending',
        metadata: data.metadata || {},
        release_token: releaseToken,
        beneficiary_token: beneficiaryToken,
        business_id: businessId,
        series_id: data.series_id || null,
        expires_at: expiresAt,
        depositor_email: data.depositor_email || null,
        beneficiary_email: data.beneficiary_email || null,
      })
      .select()
      .single();

    if (insertError || !escrow) {
      return { success: false, error: `Failed to create escrow: ${insertError?.message}` };
    }

    // Log creation event
    await logEvent(supabase, escrow.id, 'pending', data.depositor_address, {
      chain: data.chain,
      amount: data.amount,
      amount_usd: amountUsd,
      beneficiary: data.beneficiary_address,
      ...(data.allow_auto_release ? { allow_auto_release: true } : {}),
    });

    // Fire webhook if tied to a business
    await sendEscrowWebhook(supabase, businessId || null, escrow.id, 'escrow.created', escrow);

    // Redact anything the caller did not already know. See the note on
    // `autoResolved` above: echoing a looked-up email back makes this an
    // address-to-email oracle over the merchant base.
    const publicEscrow = {
      ...stripTokens(escrow as Escrow),
      ...(autoResolved.depositor ? { depositor_email: null } : {}),
      ...(autoResolved.beneficiary ? { beneficiary_email: null } : {}),
    };

    return {
      success: true,
      escrow: {
        ...publicEscrow,
        release_token: releaseToken,
        beneficiary_token: beneficiaryToken,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to create escrow',
    };
  }
}

/**
 * Generate an escrow address using the system HD wallet.
 * Similar to generatePaymentAddress but without requiring a payment_id.
 */
async function generateEscrowAddress(
  supabase: SupabaseClient,
  cryptocurrency: SystemBlockchain,
  amount: number,
  beneficiaryWallet: string,
  isPaidTier: boolean
): Promise<{
  success: boolean;
  address?: string;
  addressId?: string;
  error?: string;
}> {
  // Import the address minting function
  const { mintSystemAddress, getCommissionWallet, getCommissionRate } = await import(
    '../wallets/system-wallet'
  );

  try {
    // The index comes from the shared compare-and-swap helper
    // (`acquireFamilyIndex`, keyed by derivation FAMILY like the payment
    // flow) inside `mintSystemAddress`, so escrow and payment counters can
    // never hand out the same address. While the operator keys are locked the
    // address comes from the pre-derived pool; its key is sealed to the
    // operator vault either way (ENCRYPTION_KEY only before the vault exists).
    const derived = await mintSystemAddress(supabase, cryptocurrency);
    const nextIndex = derived.index;
    const encryptedPrivateKey = derived.storedKey;

    // Calculate fee split
    const commissionWallet = getCommissionWallet(cryptocurrency);
    const commissionRate = getCommissionRate(isPaidTier);
    const commissionAmount = amount * commissionRate;
    const beneficiaryAmount = amount - commissionAmount;

    // Store in payment_addresses (reuse existing table for escrow addresses too)
    // We use a special escrow reference pattern for payment_id
    const { data: addrData, error: addrError } = await supabase
      .from('payment_addresses')
      .insert({
        payment_id: null,
        business_id: null,
        cryptocurrency,
        address: derived.address,
        derivation_index: nextIndex,
        derivation_path: derived.derivationPath,
        key_generation: derived.keyGeneration,
        encrypted_private_key: encryptedPrivateKey,
        merchant_wallet: beneficiaryWallet,
        commission_wallet: commissionWallet,
        amount_expected: amount,
        commission_amount: commissionAmount,
        merchant_amount: beneficiaryAmount,
        is_used: false,
        is_escrow: true,
      })
      .select('id')
      .single();

    if (addrError) {
      return { success: false, error: `Failed to store escrow address: ${addrError.message}` };
    }

    return {
      success: true,
      address: derived.address,
      addressId: addrData?.id,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to generate escrow address',
    };
  }
}

/**
 * Get escrow by ID (public view)
 */
export async function getEscrow(
  supabase: SupabaseClient,
  escrowId: string
): Promise<{ success: boolean; escrow?: EscrowPublic; error?: string }> {
  const { data, error } = await supabase
    .from('escrows')
    .select('*')
    .eq('id', escrowId)
    .single();

  if (error || !data) {
    return { success: false, error: 'Escrow not found' };
  }

  return { success: true, escrow: stripTokens(data as Escrow) };
}

/**
 * Get escrow events (audit log)
 */
export async function getEscrowEvents(
  supabase: SupabaseClient,
  escrowId: string
): Promise<{ success: boolean; events?: EscrowEvent[]; error?: string }> {
  const { data, error } = await supabase
    .from('escrow_events')
    .select('*')
    .eq('escrow_id', escrowId)
    .order('created_at', { ascending: true });

  if (error) {
    return { success: false, error: 'Failed to fetch escrow events' };
  }

  return { success: true, events: (data || []) as EscrowEvent[] };
}

/**
 * List escrows with optional filters
 */
export async function listEscrows(
  supabase: SupabaseClient,
  filters: {
    business_id?: string;
    business_ids?: string[];
    status?: EscrowStatus;
    depositor_address?: string;
    depositor_addresses?: string[];
    beneficiary_address?: string;
    beneficiary_addresses?: string[];
    limit?: number;
    offset?: number;
  } = {}
): Promise<{ success: boolean; escrows?: EscrowPublic[]; total?: number; error?: string }> {
  let query = supabase.from('escrows').select('*', { count: 'exact' });

  if (filters.business_id) query = query.eq('business_id', filters.business_id);
  if (filters.business_ids) query = query.in('business_id', filters.business_ids);
  if (filters.status) query = query.eq('status', filters.status);
  if (filters.depositor_address) query = query.eq('depositor_address', filters.depositor_address);
  if (filters.depositor_addresses?.length) query = query.in('depositor_address', filters.depositor_addresses);
  if (filters.beneficiary_address) query = query.eq('beneficiary_address', filters.beneficiary_address);
  if (filters.beneficiary_addresses?.length) query = query.in('beneficiary_address', filters.beneficiary_addresses);

  query = query
    .order('created_at', { ascending: false })
    .range(filters.offset || 0, (filters.offset || 0) + (filters.limit || 20) - 1);

  const { data, error, count } = await query;

  if (error) {
    return { success: false, error: 'Failed to list escrows' };
  }

  return {
    success: true,
    escrows: (data || []).map((e) => stripTokens(e as Escrow)),
    total: count || 0,
  };
}

// ── Actions ─────────────────────────────────────────────────

/**
 * Authenticate an escrow action.
 * Returns the role of the caller: 'depositor', 'beneficiary', 'arbiter', or null.
 */
function authenticateEscrowAction(
  escrow: Escrow,
  token: string
): 'depositor' | 'beneficiary' | 'arbiter' | null {
  // Constant-time: these tokens are bearer credentials that release funds, so
  // a byte-by-byte `===` is a usable oracle for anyone who can time the call.
  if (secretsMatch(token, escrow.release_token)) return 'depositor';
  if (secretsMatch(token, escrow.beneficiary_token)) return 'beneficiary';
  // Arbiter auth would be signature-based in v2
  return null;
}

/**
 * Release funds to beneficiary.
 * Only the depositor (via release_token) can do this.
 */
export async function releaseEscrow(
  supabase: SupabaseClient,
  escrowId: string,
  releaseToken: string
): Promise<EscrowActionResult> {
  // Fetch escrow with tokens
  const { data, error } = await supabase
    .from('escrows')
    .select('*')
    .eq('id', escrowId)
    .single();

  if (error || !data) {
    return { success: false, error: 'Escrow not found' };
  }

  const escrow = data as Escrow;

  // Authenticate
  const role = authenticateEscrowAction(escrow, releaseToken);
  if (role !== 'depositor') {
    return { success: false, error: 'Unauthorized: invalid release token' };
  }

  // Only funded or disputed escrows can be released
  if (escrow.status !== 'funded' && escrow.status !== 'disputed') {
    return { success: false, error: `Cannot release escrow in status: ${escrow.status}` };
  }

  // Update status to released
  const { data: updated, error: updateError } = await supabase
    .from('escrows')
    .update({
      status: 'released',
      released_at: new Date().toISOString(),
    })
    .eq('id', escrowId)
    .eq('status', escrow.status) // optimistic lock
    .select()
    .single();

  if (updateError || !updated) {
    return { success: false, error: 'Failed to release escrow (concurrent modification?)' };
  }

  await logEvent(supabase, escrowId, 'released', escrow.depositor_address, {
    beneficiary: escrow.beneficiary_address,
    amount: escrow.deposited_amount || escrow.amount,
  });

  await sendEscrowWebhook(supabase, escrow.business_id, escrowId, 'escrow.released', updated);

  return { success: true, escrow: stripTokens(updated as Escrow) };
}

/**
 * Enable/disable auto-release on expiry.
 * Only the depositor (via release_token) can toggle this.
 */
export async function setEscrowAutoRelease(
  supabase: SupabaseClient,
  escrowId: string,
  releaseToken: string,
  allowAutoRelease: boolean
): Promise<EscrowActionResult> {
  const { data, error } = await supabase
    .from('escrows')
    .select('*')
    .eq('id', escrowId)
    .single();

  if (error || !data) {
    return { success: false, error: 'Escrow not found' };
  }

  const escrow = data as Escrow;

  const role = authenticateEscrowAction(escrow, releaseToken);
  if (role !== 'depositor') {
    return { success: false, error: 'Unauthorized: invalid release token' };
  }

  if (['released', 'settled', 'refunded', 'expired'].includes(escrow.status)) {
    return { success: false, error: `Cannot change auto-release in status: ${escrow.status}` };
  }

  if (Boolean(escrow.allow_auto_release) === allowAutoRelease) {
    return { success: true, escrow: stripTokens(escrow) };
  }

  const { data: updated, error: updateError } = await supabase
    .from('escrows')
    .update({ allow_auto_release: allowAutoRelease })
    .eq('id', escrowId)
    .eq('status', escrow.status)
    .select()
    .single();

  if (updateError || !updated) {
    return { success: false, error: 'Failed to update auto-release setting' };
  }

  await logEvent(supabase, escrowId, 'metadata_updated', escrow.depositor_address, {
    field: 'allow_auto_release',
    allow_auto_release: allowAutoRelease,
  });

  return { success: true, escrow: stripTokens(updated as Escrow) };
}

/**
 * Resolve a disputed escrow as arbiter.
 *
 * ESC-NEW-01: `dispute_resolution` and `dispute_status` exist in the production
 * schema and, until this function, **had no writer anywhere in the codebase**.
 * `disputeEscrow` set `status = 'disputed'` and `dispute_reason` and stopped
 * there, so a dispute recorded a grievance and changed nothing else.
 *
 * The consequence was worse than a missing audit field. A disputed escrow could
 * only be *released* — and only by the depositor, the party who had just been
 * disputed against or had just disputed. Refund required `funded`, so raising a
 * dispute removed the refund path entirely. Whoever raised it had made their
 * own position strictly worse, and the beneficiary had no path at all. In
 * practice a disputed escrow sat until someone gave up.
 *
 * This is the missing third exit. It is deliberately not self-service: the two
 * parties disagree by definition, so neither can be the one who decides. The
 * route that calls this is admin-gated, which makes the platform the arbiter of
 * record — the same role `arbiter_address` describes for the multisig model,
 * played by the only party with standing here.
 *
 * The money movement reuses the existing paths rather than inventing a third:
 * `release` settles to the beneficiary, `refund` returns to the depositor, and
 * both are picked up by the settlement monitor exactly as a cooperative
 * outcome would be.
 */
export async function resolveDispute(
  supabase: SupabaseClient,
  escrowId: string,
  input: {
    /** Which way the dispute was decided. */
    resolution: 'release' | 'refund';
    /** Why — recorded on the escrow and in the event log. */
    note: string;
    /** Identifies the human who decided, for the audit trail. */
    resolvedBy: string;
  }
): Promise<EscrowActionResult> {
  const note = (input.note || '').trim();
  if (note.length < 10) {
    return {
      success: false,
      error: 'A resolution note of at least 10 characters is required — it is the record of why this was decided.',
    };
  }

  if (input.resolution !== 'release' && input.resolution !== 'refund') {
    return { success: false, error: "resolution must be 'release' or 'refund'" };
  }

  const { data, error } = await supabase
    .from('escrows')
    .select('*')
    .eq('id', escrowId)
    .single();

  if (error || !data) {
    return { success: false, error: 'Escrow not found' };
  }

  const escrow = data as Escrow;

  if (escrow.status !== 'disputed') {
    return {
      success: false,
      error: `Only a disputed escrow can be arbitrated; this one is ${escrow.status}.`,
    };
  }

  const nextStatus = input.resolution === 'release' ? 'released' : 'refunded';
  const timestampField = input.resolution === 'release' ? 'released_at' : 'refunded_at';

  // Conditioned on the escrow still being disputed, so two arbiters acting at
  // once cannot both apply an outcome to the same escrow.
  const { data: updated } = await supabase
    .from('escrows')
    .update({
      status: nextStatus,
      [timestampField]: new Date().toISOString(),
      dispute_status: 'resolved',
      dispute_resolution: note,
    })
    .eq('id', escrowId)
    .eq('status', 'disputed')
    .select()
    .single();

  if (!updated) {
    return { success: false, error: 'Escrow was resolved by someone else while this request was in flight.' };
  }

  await logEvent(supabase, escrowId, nextStatus === 'released' ? 'released' : 'refunded', input.resolvedBy, {
    arbitrated: true,
    resolution: input.resolution,
    note,
  });

  await sendEscrowWebhook(
    supabase,
    escrow.business_id,
    escrowId,
    nextStatus === 'released' ? 'escrow.released' : 'escrow.refunded',
    updated as Escrow
  );

  return { success: true, escrow: stripTokens(updated as Escrow) };
}

/**
 * Request refund (depositor only, before release).
 * Only allowed in 'funded' status.
 */
export async function refundEscrow(
  supabase: SupabaseClient,
  escrowId: string,
  releaseToken: string
): Promise<EscrowActionResult> {
  const { data, error } = await supabase
    .from('escrows')
    .select('*')
    .eq('id', escrowId)
    .single();

  if (error || !data) {
    return { success: false, error: 'Escrow not found' };
  }

  const escrow = data as Escrow;

  // CP-025: a refund is no longer something the depositor can simply take.
  //
  // This accepted the depositor's token and refunded on the spot, at any moment
  // while the escrow was funded. That is the buyer pulling their money back
  // whenever they like — so the escrow protected the buyer from the seller and
  // the seller from nobody. A seller who delivered had no more assurance than
  // if they had been paid directly, which is the entire thing an escrow is for.
  //
  // Two refunds are legitimate, and both are still allowed:
  //
  //   - The beneficiary gives the money back. They are relinquishing their own
  //     claim, so their token is sufficient, at any time.
  //   - The deadline passes without release. The depositor should not be locked
  //     in forever, so once `expires_at` is behind us their token works. (The
  //     monitor usually gets there first and auto-refunds; this is the manual
  //     equivalent, and the path that still works if the cron is behind.)
  //
  // What is gone is the depositor refunding *during* the window the seller is
  // performing in.
  const role = authenticateEscrowAction(escrow, releaseToken);
  if (role !== 'depositor' && role !== 'beneficiary') {
    return { success: false, error: 'Unauthorized: invalid token' };
  }

  if (role === 'depositor') {
    // An unreadable expiry is treated as "not yet expired". `new Date(undefined)`
    // is an Invalid Date and every comparison against one is false, so a naive
    // `expires_at > now` check would silently grant the very refund this gate
    // exists to withhold.
    const expiresAt = new Date(escrow.expires_at).getTime();
    const hasExpired = Number.isFinite(expiresAt) && expiresAt <= Date.now();

    if (!hasExpired) {
      return {
        success: false,
        error:
          'Cannot refund before the escrow expires. Ask the beneficiary to refund, or wait for expiry.',
      };
    }
  }

  // ESC-NEW-01: `disputed` is refundable, not a dead end.
  //
  // This required `funded`, while `releaseEscrow` accepts `funded` or
  // `disputed`. So raising a dispute removed the refund path entirely: the only
  // remaining exit was the depositor releasing the money to the beneficiary,
  // which is the opposite of what someone raising a dispute wants. A
  // beneficiary who concedes could not hand the funds back.
  if (escrow.status !== 'funded' && escrow.status !== 'disputed') {
    return { success: false, error: `Cannot refund escrow in status: ${escrow.status}` };
  }

  const { data: updated, error: updateError } = await supabase
    .from('escrows')
    .update({
      status: 'refunded',
      refunded_at: new Date().toISOString(),
    })
    .eq('id', escrowId)
    .eq('status', escrow.status) // optimistic lock on what was read
    .select()
    .single();

  if (updateError || !updated) {
    return { success: false, error: 'Failed to refund escrow' };
  }

  await logEvent(supabase, escrowId, 'refunded', escrow.depositor_address, {
    refund_to: escrow.depositor_address,
    amount: escrow.deposited_amount || escrow.amount,
  });

  await sendEscrowWebhook(supabase, escrow.business_id, escrowId, 'escrow.refunded', updated);

  return { success: true, escrow: stripTokens(updated as Escrow) };
}

/**
 * Open a dispute. Either party can do this.
 */
export async function disputeEscrow(
  supabase: SupabaseClient,
  escrowId: string,
  token: string,
  reason: string
): Promise<EscrowActionResult> {
  const { data, error } = await supabase
    .from('escrows')
    .select('*')
    .eq('id', escrowId)
    .single();

  if (error || !data) {
    return { success: false, error: 'Escrow not found' };
  }

  const escrow = data as Escrow;

  const role = authenticateEscrowAction(escrow, token);
  if (!role || role === 'arbiter') {
    return { success: false, error: 'Unauthorized' };
  }

  if (escrow.status !== 'funded') {
    return { success: false, error: `Cannot dispute escrow in status: ${escrow.status}` };
  }

  if (!reason || reason.trim().length < 10) {
    return { success: false, error: 'Dispute reason must be at least 10 characters' };
  }

  const { data: updated, error: updateError } = await supabase
    .from('escrows')
    .update({
      status: 'disputed',
      disputed_at: new Date().toISOString(),
      dispute_reason: reason,
    })
    .eq('id', escrowId)
    .eq('status', 'funded')
    .select()
    .single();

  if (updateError || !updated) {
    return { success: false, error: 'Failed to dispute escrow' };
  }

  await logEvent(supabase, escrowId, 'disputed', escrow[`${role}_address`] as string, {
    role,
    reason,
  });

  await sendEscrowWebhook(supabase, escrow.business_id, escrowId, 'escrow.disputed', updated);

  return { success: true, escrow: stripTokens(updated as Escrow) };
}

/**
 * Mark escrow as funded (called by balance monitor when deposit is detected).
 */
export async function markEscrowFunded(
  supabase: SupabaseClient,
  escrowId: string,
  depositedAmount: number,
  txHash: string
): Promise<EscrowActionResult> {
  const { data: updated, error } = await supabase
    .from('escrows')
    .update({
      status: 'funded',
      funded_at: new Date().toISOString(),
      deposited_amount: depositedAmount,
      deposit_tx_hash: txHash,
    })
    .eq('id', escrowId)
    .eq('status', 'pending')
    .select()
    .single();

  if (error || !updated) {
    return { success: false, error: 'Failed to mark escrow as funded' };
  }

  await logEvent(supabase, escrowId, 'funded', 'system', {
    deposited_amount: depositedAmount,
    tx_hash: txHash,
  });

  // Fire webhook
  const escrowFull = updated as Escrow;
  await sendEscrowWebhook(supabase, escrowFull.business_id, escrowId, 'escrow.funded', updated);

  return { success: true, escrow: stripTokens(updated as Escrow) };
}

/**
 * Mark escrow as settled (called after funds are forwarded on-chain).
 */
export async function markEscrowSettled(
  supabase: SupabaseClient,
  escrowId: string,
  settlementTxHash: string,
  feeTxHash?: string
): Promise<EscrowActionResult> {
  const { data: updated, error } = await supabase
    .from('escrows')
    .update({
      status: 'settled',
      settled_at: new Date().toISOString(),
      settlement_tx_hash: settlementTxHash,
      fee_tx_hash: feeTxHash || null,
    })
    .eq('id', escrowId)
    .eq('status', 'released')
    .select()
    .single();

  if (error || !updated) {
    return { success: false, error: 'Failed to mark escrow as settled' };
  }

  await logEvent(supabase, escrowId, 'settled', 'system', {
    settlement_tx_hash: settlementTxHash,
    fee_tx_hash: feeTxHash,
  });

  const escrowFull = updated as Escrow;
  await sendEscrowWebhook(supabase, escrowFull.business_id, escrowId, 'escrow.settled', updated);

  return { success: true, escrow: stripTokens(updated as Escrow) };
}

/**
 * Expire escrows that were never funded.
 * Called by cron job.
 */
export async function expireStaleEscrows(
  supabase: SupabaseClient
): Promise<{ expired: number }> {
  const { data, error } = await supabase
    .from('escrows')
    .update({
      status: 'expired',
    })
    .eq('status', 'pending')
    .lt('expires_at', new Date().toISOString())
    .select('id');

  if (error || !data) {
    return { expired: 0 };
  }

  // Log events for each expired escrow
  for (const escrow of data) {
    await logEvent(supabase, escrow.id, 'expired', 'system', {});
  }

  return { expired: data.length };
}
