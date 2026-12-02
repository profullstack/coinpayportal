/**
 * POST /api/x402/settle — Settle an x402 payment
 *
 * On this rail the buyer pays the merchant DIRECTLY. `payTo` in the 402
 * response is the merchant's own wallet (see `buildPaymentRequired` in
 * packages/sdk/src/x402.js), `/verify` records it as `to_address`, and this
 * route's job is to confirm on-chain that the address the proof named really
 * received the amount the proof promised.
 *
 * No CoinPayPortal wallet is in the path. This file used to claim otherwise —
 * "buyer pays the house wallet, we forward to the merchant minus commission" —
 * and carried three `TODO: forward from house wallet` markers plus helpers to
 * look up house mnemonics and fee wallets. None of it was ever wired up,
 * because there is nothing to forward: the money went straight to the
 * merchant. Implementing those TODOs literally would have paid every merchant
 * a second time out of our own float.
 *
 * The real consequence is that the platform fee is NOT collected on this rail.
 * `splitTieredPayment` below still computes it and the response still reports
 * it, which overstates what the platform received and understates what the
 * merchant did. Fixing that needs a product decision about how x402 fees are
 * charged; it is deliberately left visible rather than quietly dropped.
 *
 * Settlement checks by network:
 *   - EVM (ETH, POL, USDC): tx transferred >= amount to the payee
 *   - Bitcoin: outputs to the payee sum to >= amount
 *   - Bitcoin Cash: refused — no verified lookup wired up
 *   - Solana: payee's lamport or SPL balance rose by >= amount
 *   - Nano: block is a confirmed send of >= amount to the payee
 *   - Lightning: preimage proves payment (paid directly, nothing to check)
 *   - Stripe: capture the payment intent (Stripe handles splits)
 */

import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { isBusinessPaidTier } from '@/lib/entitlements/service';
import { splitTieredPayment } from '@/lib/payments/fees';
import { resolveScopedKey, scopesSatisfy } from '@/lib/auth/scoped-keys';
import { checkRateLimitAsync } from '@/lib/web-wallet/rate-limit';
import { addressesEqual } from '@/lib/x402/address';
import { evmChainId, isV2Payment, v2AuthorizationDigest } from '@/lib/x402/v2';
import { findV2SettlementAsset, unsupportedV2AssetError } from '@/lib/x402/v2-assets';
import { EVM_NETWORKS, checkSchemeForNetwork } from '@/lib/x402/networks';
import { verifyNanoBlock } from '@/lib/x402/nano';
import { x402ReplayKey, canonicalTxHash, solanaSettlementAsset } from '@/lib/x402/replay';
import { sanitizeX402Metadata } from '@/lib/x402/metadata';
import { SOLANA_MAX_TX_VERSION, isTransientSolanaRpcError } from '@/lib/blockchain/solana-rpc';
import {
  authoriseAgentSpend,
  confirmAgentSpend,
  releaseAgentSpend,
  type AgentAuthorisation,
} from '@/lib/agents/authorise';

function getSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase not configured');
  return createClient(url, key);
}

/** RPC endpoints by network */
const RPC_URLS: Record<string, string> = {
  base: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
  ethereum: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
  polygon: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
};



/** ERC-20 Transfer(address,address,uint256) topic. */
const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/**
 * Verify an EVM transaction landed AND that it paid the expected recipient the
 * expected amount.
 *
 * Checking only `receipt.status === 1` established that *some* transaction
 * succeeded — nothing more. Any confirmed transaction hash on the chain
 * satisfied that, including a 1 wei transfer between two attacker addresses, so
 * a payment could be settled without the money ever having moved to the house
 * wallet.
 *
 * @param expectedTo  address the funds must have gone to
 * @param expectedAmount amount in the asset's smallest unit (wei / token units)
 * @param asset       ERC-20 contract address, or null/undefined for native
 */
async function verifyEvmTx(
  network: string,
  txHash: string,
  expectedTo: string,
  expectedAmount: bigint,
  asset?: string | null,
) {
  const rpcUrl = RPC_URLS[network];
  if (!rpcUrl) throw new Error(`No RPC configured for ${network}`);

  const { ethers } = await import('ethers');
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  const [receipt, tx] = await Promise.all([
    provider.getTransactionReceipt(txHash),
    provider.getTransaction(txHash),
  ]);

  if (!receipt || receipt.status !== 1) {
    throw new Error('Transaction not confirmed or failed');
  }
  if (!tx) {
    throw new Error('Transaction not found');
  }

  const wanted = expectedTo.toLowerCase();

  if (asset && asset !== ZERO_ADDRESS_X402) {
    // Token payment: the value is in a Transfer log emitted by the token
    // contract, not in tx.value.
    const transferred = receipt.logs
      .filter(
        (log) =>
          log.address.toLowerCase() === asset.toLowerCase() &&
          log.topics[0] === ERC20_TRANSFER_TOPIC &&
          log.topics.length >= 3 &&
          // topics[2] is the indexed `to`, left-padded to 32 bytes.
          `0x${log.topics[2].slice(26)}`.toLowerCase() === wanted,
      )
      .reduce((sum, log) => sum + BigInt(log.data === '0x' ? '0x0' : log.data), 0n);

    if (transferred < expectedAmount) {
      throw new Error(
        `Transaction did not transfer the expected amount to ${expectedTo} ` +
          `(got ${transferred}, expected ${expectedAmount})`,
      );
    }
  } else {
    if ((tx.to || '').toLowerCase() !== wanted) {
      throw new Error(`Transaction recipient is ${tx.to}, expected ${expectedTo}`);
    }
    if (tx.value < expectedAmount) {
      throw new Error(
        `Transaction paid ${tx.value}, expected at least ${expectedAmount}`,
      );
    }
  }

  return { confirmed: true, txHash };
}

/** Sentinel used by the x402 payloads for "native asset, not a token". */
const ZERO_ADDRESS_X402 = '0x0000000000000000000000000000000000000000';

/**
 * Verify a Bitcoin/BCH transaction.
 */
async function verifyUtxoTx(
  network: string,
  txId: string,
  expectedTo: string,
  expectedAmount: bigint,
) {
  if (network === 'bitcoin') {
    const res = await fetch(`https://mempool.space/api/tx/${txId}`);
    if (!res.ok) {
      throw new Error(`Could not look up transaction ${txId}`);
    }
    const tx = await res.json();

    // Sum the outputs paying the expected address. Previously only the
    // transaction's existence was checked, so any Bitcoin transaction settled
    // any x402 payment.
    // Compare under Bitcoin's casing rules. `expectedTo` used to arrive
    // lowercased, which no base58 or bech32 address ever matches, so this sum
    // was always 0 and every Bitcoin settlement failed as an underpayment.
    const paid = (tx.vout || [])
      .filter((out: { scriptpubkey_address?: string }) =>
        addressesEqual(network, out.scriptpubkey_address, expectedTo),
      )
      .reduce((sum: bigint, out: { value?: number }) => sum + BigInt(out.value ?? 0), 0n);

    if (paid < expectedAmount) {
      throw new Error(
        `Transaction paid ${paid} sats to ${expectedTo}, expected at least ${expectedAmount}`,
      );
    }

    // An unconfirmed mempool transaction is not a payment yet: under BIP-125 /
    // full-RBF the payer can replace it with one paying themselves. It used to
    // come back without `pending`, and the handler gates finality on `pending`
    // alone, so a 0-conf transaction was recorded `settled` (report CPP-02).
    const confirmed = !!tx.status?.confirmed;
    return {
      confirmed,
      pending: !confirmed,
      txHash: txId,
      confirmations: confirmed ? 1 : 0,
    };
  }

  // BCH has no verified lookup wired up here. Settling on an unverified txId
  // would credit a payment nobody has checked, so refuse instead.
  throw new Error(
    `${network} settlement is not supported: no way to verify the recipient and amount on-chain`,
  );
}

/**
 * Verify a Solana transaction.
 */
async function verifySolanaTx(
  txSignature: string,
  expectedTo: string,
  expectedAmount: bigint,
  asset: unknown,
) {
  const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';

  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [
        txSignature,
        {
          encoding: 'jsonParsed',
          commitment: 'confirmed',
          maxSupportedTransactionVersion: SOLANA_MAX_TX_VERSION,
        },
      ],
    }),
  });

  // A throttled or briefly unhealthy RPC is not a verdict on the payment:
  // stay pending so the settlement can be re-checked.
  if (res.status === 429 || res.status >= 500) {
    return { confirmed: false, txHash: txSignature, pending: true };
  }

  const data = await res.json();

  // A JSON-RPC error is an answer, not "not found yet". Reading it as pending
  // is what left version 1 transactions pending forever (#521).
  if (data.error) {
    if (isTransientSolanaRpcError(data.error)) {
      return { confirmed: false, txHash: txSignature, pending: true };
    }
    throw new Error(
      `Solana RPC error ${data.error.code ?? ''}: ${data.error.message || 'unknown error'}`.trim(),
    );
  }

  if (data.result?.meta?.err) {
    throw new Error(`Solana transaction failed: ${JSON.stringify(data.result.meta.err)}`);
  }
  if (!data.result) {
    return { confirmed: false, txHash: txSignature, pending: true };
  }

  // Confirm the expected recipient's balance actually increased by the expected
  // amount. A successful signature on its own proves nothing about who was
  // paid — any confirmed Solana transaction satisfied the old check.
  const accountKeys: Array<{ pubkey?: string } | string> =
    data.result.transaction?.message?.accountKeys ?? [];
  // Solana pubkeys are mixed-case base58. `expectedTo` used to arrive
  // lowercased, so the payee was never found among the account keys and every
  // Solana settlement failed with "Transaction does not involve".
  //
  // What counts as payment is decided by the asset the proof was VERIFIED in,
  // never by what the transaction happens to contain. This used to fall back
  // from lamports to "any SPL token credited to the payee" with no mint check,
  // so a worthless self-minted token settled a USDC or SOL order (report
  // CPP-01). Native SOL is lamports only; a token order is that exact mint only.
  const settlement = solanaSettlementAsset(asset);

  if (settlement.native) {
    const index = accountKeys.findIndex((key) =>
      addressesEqual('solana', typeof key === 'string' ? key : key?.pubkey, expectedTo),
    );
    if (index === -1) {
      throw new Error(`Transaction does not involve ${expectedTo}`);
    }
    const pre = BigInt(data.result.meta?.preBalances?.[index] ?? 0);
    const post = BigInt(data.result.meta?.postBalances?.[index] ?? 0);
    const gained = post - pre;
    if (gained < expectedAmount) {
      throw new Error(
        `Transaction credited ${gained} lamports to ${expectedTo}, expected at least ${expectedAmount}`,
      );
    }
  } else {
    const tokenGain = solanaTokenGain(data.result.meta, expectedTo, settlement.mint);
    if (tokenGain < expectedAmount) {
      throw new Error(
        `Transaction credited ${tokenGain} of mint ${settlement.mint} to ${expectedTo}, ` +
          `expected at least ${expectedAmount}`,
      );
    }
  }

  return { confirmed: true, txHash: txSignature };
}

/** Net amount of SPL `mint` credited to `owner` by a parsed transaction's meta. */
function solanaTokenGain(meta: any, owner: string, mint: string): bigint {
  // `owner` is compared under Solana's casing rules for the same reason the
  // lamport path is: a lowercased pubkey matches no token-balance owner, so
  // SPL gains were invisible and USDC settlement failed as an underpayment.
  const before = new Map<string, bigint>();
  for (const entry of meta?.preTokenBalances ?? []) {
    if (addressesEqual('solana', entry.owner, owner) && entry.mint === mint) {
      before.set(String(entry.accountIndex), BigInt(entry.uiTokenAmount?.amount ?? '0'));
    }
  }

  let gain = 0n;
  for (const entry of meta?.postTokenBalances ?? []) {
    if (!addressesEqual('solana', entry.owner, owner)) continue;
    if (entry.mint !== mint) continue;
    const post = BigInt(entry.uiTokenAmount?.amount ?? '0');
    gain += post - (before.get(String(entry.accountIndex)) ?? 0n);
  }
  return gain;
}

/**
 * Settle a Lightning payment — preimage already proves payment.
 */
async function settleLightning(
  payment: any,
  supabase: SupabaseClient,
  businessId: string,
  expectedAmount: bigint,
) {
  // This used to be a one-liner returning the payer's own `paymentHash` as the
  // settlement tx and `confirmed: true`. The route then answered
  // `settled: true` having confirmed nothing whatsoever — a consumer had no way
  // to tell a real settlement from this.
  //
  // Lightning genuinely is instant, so there is no broadcast to perform here.
  // What there is, is a fact to check: our node recorded an incoming settled
  // payment for this hash. Verification already checks it; re-checking at
  // settle keeps the two calls independently sound.
  const { paymentHash } = payment.payload;
  if (!paymentHash) throw new Error('Missing paymentHash for Lightning settlement');

  const { data: received, error } = await supabase
    .from('ln_payments')
    .select('payment_hash, business_id, direction, status, amount_msat')
    .eq('payment_hash', paymentHash)
    .maybeSingle();

  if (error) throw new Error('Could not read the Lightning ledger — refusing to report settlement');
  if (!received) throw new Error('No settled Lightning payment matches this payment hash');
  if (received.direction !== 'incoming' || received.status !== 'settled') {
    throw new Error(`Lightning payment is ${received.direction}/${received.status}, not a settled incoming payment`);
  }
  if (received.business_id && received.business_id !== businessId) {
    throw new Error('Lightning payment belongs to a different business');
  }
  if (BigInt(received.amount_msat) < expectedAmount) {
    throw new Error(
      `Underpayment: Lightning payment is ${received.amount_msat} msat, resource costs ${expectedAmount} msat`
    );
  }

  return { txHash: paymentHash, instant: true, confirmed: true };
}

/**
 * Settle a Stripe payment — capture the payment intent.
 */
async function settleStripe(payment: any) {
  const { paymentIntentId } = payment.payload;
  if (!paymentIntentId) throw new Error('Missing paymentIntentId');

  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) throw new Error('Stripe not configured');

  const res = await fetch(`https://api.stripe.com/v1/payment_intents/${paymentIntentId}/capture`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${stripeKey}` },
  });

  const pi = await res.json();
  if (pi.status === 'succeeded') {
    return { txHash: paymentIntentId, confirmed: true };
  }

  throw new Error(`Stripe capture failed: ${pi.status} — ${pi.last_payment_error?.message || ''}`);
}

export async function POST(request: NextRequest) {
  try {
    const apiKey = request.headers.get('x-api-key');
    if (!apiKey) {
      return NextResponse.json({ error: 'API key required' }, { status: 401 });
    }

    const supabase = getSupabase();

    // Authenticate the API key.
    //
    // This used to query a table called `api_keys` that does not exist, with
    // `.eq('key_hash', apiKey)` comparing a RAW key against a hash column.
    // Real key material lives in `business_api_keys`, keyed by an HMAC of the
    // raw key; resolveScopedKey is the one place that knows how to check it.
    const resolved = await resolveScopedKey(supabase, apiKey);
    if (!resolved) {
      return NextResponse.json({ error: 'Invalid or inactive API key' }, { status: 401 });
    }
    // Scopes were resolved and then ignored, so ANY valid key — including a
    // read-only `wallet:read` one issued to an integrator for a single narrow
    // job — could settle x402 payments, which on the Stripe rail means capturing
    // real PaymentIntents. A key must not do more than it was issued for.
    //
    // `payments:create` is the closest existing scope: x402 verification writes
    // a payment record and settlement completes that same flow. There is no
    // x402-specific scope in `API_SCOPES`; adding one would invalidate every
    // key already issued, so this reuses the scope that describes the action.
    if (!scopesSatisfy(resolved.scopes, 'payments:create')) {
      return NextResponse.json(
        { error: 'This API key lacks the payments:create scope' },
        { status: 403 },
      );
    }

    const keyData = { id: resolved.keyId, business_id: resolved.business.id, active: true };

    // No rate limit or size cap on this route. An authenticated caller could
    // bloat the x402 ledger indefinitely, and on the Stripe rail each call
    // costs a request against our own Stripe API quota. Keyed by business so
    // one integrator cannot spend everyone else's headroom.
    const rate = await checkRateLimitAsync(keyData.business_id, 'x402_settle');
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'Rate limit exceeded' },
        { status: 429 },
      );
    }

    const body = await request.json();
    const { payment } = body;
    // Optional seller annotation: which property and page this sale bought.
    const metadata = sanitizeX402Metadata(body?.metadata);

    if (!payment?.payload) {
      return NextResponse.json({ error: 'Invalid payment data' }, { status: 400 });
    }

    // v2 proofs carry the network at the top level and the replay key inside
    // `authorization`, so the v1 accessors below find neither. Reading them
    // the v1 way would look up `unique_key IS NULL` on network `undefined` and
    // report the payment as never verified.
    const isV2 = isV2Payment(payment);

    const network: string = isV2 ? payment.network : payment.payload.network;
    const scheme: string = isV2 ? (payment.scheme ?? 'exact') : payment.payload.scheme;

    // Same consistency rule the verify route applies: `scheme` and `network`
    // are independent fields on the proof, so a scheme the named network does
    // not support means the proof is malformed, not that it should be routed
    // somewhere else.
    //
    // A v2 proof names its chain as CAIP-2 (`eip155:8453`), which the v1 table
    // does not list, so the v1 check refused every v2 proof at the door with
    // "Unsupported network" — after verify had already accepted and recorded
    // it. Found 2026-09-05 by paying rssamplifier.com's gateway from a Node
    // client: the buyer's money was authorized and nothing settled. A v2 proof
    // is `exact` on an EVM chain by construction, and `evmChainId` is what
    // settlement itself dispatches on, so that is the whole check for it.
    const schemeError = isV2
      ? scheme !== 'exact'
        ? `Scheme ${scheme} is not valid for an x402 v2 proof`
        : evmChainId(network) === null
          ? `Unsupported network: ${network}`
          : null
      : checkSchemeForNetwork(network, scheme);
    if (schemeError) {
      return NextResponse.json({ error: schemeError }, { status: 400 });
    }
    // Same derivation as /verify (src/lib/x402/replay.ts). A payer-chosen
    // `nonce` no longer shadows the real payment identifier (report CPP-03).
    const uniqueKey: string | null = isV2
      ? payment.payload.authorization?.nonce || null
      : x402ReplayKey(network, payment.payload);

    // Required on every rail. Without it the lookup below fell back to "any
    // verified payment for this business on this network" and could claim
    // someone else's.
    if (!uniqueKey) {
      return NextResponse.json(
        { error: `Missing payment identifier for ${network} settlement` },
        { status: 400 }
      );
    }

    // Find the verified payment record
    const { data: verifiedPayment, error: vpError } = await supabase
      .from('x402_payments')
      .select('*')
      .eq('network', network)
      .eq('business_id', keyData.business_id)
      .eq('unique_key', uniqueKey)
      .single();

    if (vpError || !verifiedPayment) {
      return NextResponse.json(
        { error: 'Payment not found. Call /api/x402/verify first.' },
        { status: 400 }
      );
    }

    if (verifiedPayment.status === 'settled') {
      return NextResponse.json(
        { error: 'Payment already settled', txHash: verifiedPayment.tx_hash },
        { status: 409 }
      );
    }

    // `pending_confirmation` is settleable again: it means the transaction was
    // seen but not final (unconfirmed Bitcoin, Solana not yet indexed), and a
    // later call is how it becomes final. Refusing it stranded those rows.
    const claimableFrom = ['verified', 'pending_confirmation'];
    if (!claimableFrom.includes(verifiedPayment.status)) {
      return NextResponse.json(
        { error: `Cannot settle payment in status: ${verifiedPayment.status}` },
        { status: 400 }
      );
    }

    // v2: settle exactly the authorization that was verified, nothing else.
    //
    // The ledger row is found by nonce, and a nonce is chosen by the payer, so
    // finding a row proves only that SOME authorization with this nonce was
    // verified. Without this check a request could present a different
    // authorization under the same nonce (another payer, payee or amount) and
    // the relayer would broadcast it while the ledger and the agent limits saw
    // the verified one. /verify stored a digest of everything it checked; the
    // authorization presented here must hash to the same digest.
    if (isV2) {
      const chainId = evmChainId(network);
      const authorization = payment.payload.authorization;
      const signature = payment.payload.signature;
      if (!findV2SettlementAsset(chainId, verifiedPayment.asset)) {
        return NextResponse.json(
          { error: unsupportedV2AssetError(chainId, verifiedPayment.asset) },
          { status: 400 }
        );
      }
      if (!verifiedPayment.authorization_digest) {
        return NextResponse.json(
          {
            error:
              'This payment was verified without a settlement binding and cannot be settled. ' +
              'Sign and verify a new authorization.',
          },
          { status: 409 }
        );
      }
      const presented = chainId === null
        ? null
        : v2AuthorizationDigest({ chainId, asset: verifiedPayment.asset, authorization, signature });
      const sameParties =
        !!authorization &&
        typeof authorization.from === 'string' &&
        typeof authorization.to === 'string' &&
        // EVM addresses are case-insensitive; the ledger keeps whatever case
        // the proof used, so fold both sides.
        authorization.from.toLowerCase() === String(verifiedPayment.from_address ?? '').toLowerCase() &&
        authorization.to.toLowerCase() === String(verifiedPayment.to_address ?? '').toLowerCase() &&
        (() => {
          try {
            return BigInt(String(authorization.value)) === BigInt(String(verifiedPayment.amount));
          } catch {
            return false;
          }
        })();
      if (!presented || presented !== verifiedPayment.authorization_digest || !sameParties) {
        return NextResponse.json(
          { error: 'Authorization does not match the verified payment' },
          { status: 400 }
        );
      }

      // Our relayer pays the gas for every v2 settle, so each business gets
      // an hourly broadcast quota on top of the per-minute route limit.
      const relayQuota = await checkRateLimitAsync(keyData.business_id, 'x402_v2_relay');
      if (!relayQuota.allowed) {
        return NextResponse.json(
          { error: 'Gas relay quota exceeded for this business; try again later' },
          { status: 429 }
        );
      }
    }

    // Claim the payment before any on-chain verification or capture. The two
    // status checks above are reads; without this, concurrent settle calls both
    // pass them and both capture.
    const { data: settleClaim } = await supabase
      .from('x402_payments')
      .update({ status: 'settling', updated_at: new Date().toISOString() })
      .eq('id', verifiedPayment.id)
      .eq('status', verifiedPayment.status)
      .select('id');

    if (!settleClaim || settleClaim.length === 0) {
      return NextResponse.json(
        { error: 'Payment is already being settled' },
        { status: 409 }
      );
    }

    /** Hand the claim back when settlement fails before anything was captured. */
    const releaseSettleClaim = async () => {
      await supabase
        .from('x402_payments')
        .update({ status: verifiedPayment.status, updated_at: new Date().toISOString() })
        .eq('id', verifiedPayment.id)
        .eq('status', 'settling');
    };

    // The recipient and amount the proof was verified against. Settlement must
    // check the chain against THESE, not merely that some transaction exists.
    const expectedTo: string | null = verifiedPayment.to_address;
    const expectedAmount = (() => {
      try {
        return BigInt(verifiedPayment.amount);
      } catch {
        return null;
      }
    })();

    if (!expectedTo || expectedAmount === null || expectedAmount <= 0n) {
      await releaseSettleClaim();
      return NextResponse.json(
        {
          error:
            'Verified payment record is missing a recipient or a valid amount; refusing to settle.',
        },
        { status: 400 }
      );
    }

    // Check merchant tier for commission rate
    const isPaidTier = await isBusinessPaidTier(supabase, keyData.business_id);
    const { merchantAmount, platformFee, feePercentage } = splitTieredPayment(
      parseFloat(verifiedPayment.amount),
      isPaidTier
    );

    console.log(`[x402 Settle] Commission: ${feePercentage * 100}% (${isPaidTier ? 'paid' : 'free'} tier) — merchant gets ${merchantAmount}, platform keeps ${platformFee}`);

    // Route to the appropriate settlement method
    let result: { txHash: string; pending?: boolean; confirmed?: boolean; instant?: boolean; confirmations?: number };

    // Set on the v2 path only, which is the only rail where refusing is still
    // possible: every other one settles a transfer the payer already broadcast.
    let agentCheck: AgentAuthorisation | null = null;

    try {
      if (isV2) {
        // v2: nothing has been broadcast yet. Settling IS the broadcast — the
        // token verifies the payer's signature itself and moves the funds,
        // with our relayer paying the gas so the payer needs no native
        // currency. The asset comes from the ledger rather than the request,
        // so the caller cannot redirect settlement at a different token than
        // the one the proof was verified against.
        const authorization = payment.payload.authorization;
        const signature = payment.payload.signature;
        if (!authorization || !signature) {
          throw new Error('v2 settlement needs payload.authorization and payload.signature');
        }

        // If the payer is an agent wallet THIS business registered, this is
        // the last moment its spending limits can be enforced: nothing has
        // moved yet, and the next line is the broadcast. The amount is the
        // verified authorization's own value (bound by the digest check
        // above), and the spend is reserved atomically before broadcasting so
        // concurrent settles cannot jointly exceed a cap.
        agentCheck = await authoriseAgentSpend(supabase, {
          businessId: keyData.business_id,
          payer: authorization.from,
          amountUnits: BigInt(String(authorization.value)),
          network,
          nonce: authorization.nonce,
        });
        if (!agentCheck.allowed) {
          await releaseSettleClaim();
          return NextResponse.json(
            {
              error: agentCheck.message,
              reason: agentCheck.reason,
              agent: { id: agentCheck.agentId, name: agentCheck.agentName },
              limitUsd: agentCheck.limitUsd,
              remainingUsd: agentCheck.remainingUsd,
            },
            { status: 403 }
          );
        }

        // Imported here rather than at module scope: this pulls in the gas
        // relayer and, through it, the system wallet, which drags ethers' `ws`
        // dependency into every consumer of this route.
        const { settleExactEvmV2 } = await import('@/lib/x402/settle-v2');

        const settled = await settleExactEvmV2({
          network,
          asset: verifiedPayment.asset,
          authorization,
          signature,
        });
        result = { txHash: settled.txHash, confirmed: true };

        // The reservation becomes a confirmed spend now the transfer is mined.
        await confirmAgentSpend(supabase, agentCheck, result.txHash);
      } else if (network === 'lightning') {
        // Lightning: funds already arrived at the merchant's node. Confirm our
        // own ledger says so rather than taking the payer's word.
        //
        // Dispatch is on `network` alone. It used to also fire on
        // `scheme === 'bolt12'`, and scheme is an independent attacker-set
        // field, so a proof could name an EVM network and still take this
        // branch.
        result = await settleLightning(payment, supabase, keyData.business_id, expectedAmount);
      } else if (network === 'stripe') {
        // Stripe: capture payment intent, Stripe handles the split
        result = await settleStripe(payment);
      } else if (EVM_NETWORKS.has(network)) {
        // EVM: confirm the tx moved the amount to the merchant's own address.
        const txHash = payment.payload.txHash || payment.payload.txId;
        if (!txHash) throw new Error('Missing txHash for EVM settlement');
        result = await verifyEvmTx(
          network,
          txHash,
          expectedTo,
          expectedAmount,
          verifiedPayment.asset,
        );
      } else if (network === 'bitcoin' || network === 'bitcoin-cash') {
        // UTXO: confirm outputs to the merchant's own address cover the amount.
        const txId = payment.payload.txId;
        if (!txId) throw new Error('Missing txId for UTXO settlement');
        result = await verifyUtxoTx(network, txId, expectedTo, expectedAmount);
      } else if (network === 'solana') {
        // Solana: confirm the merchant's own balance rose by the amount.
        const txSig = payment.payload.txSignature;
        if (!txSig) throw new Error('Missing txSignature for Solana settlement');
        result = await verifySolanaTx(txSig, expectedTo, expectedAmount, verifiedPayment.asset);
      } else if (network === 'nano') {
        // Nano: re-check the block against the recorded payee and amount.
        // The payer already published it; there is nothing to broadcast.
        const checked = await verifyNanoBlock({
          blockHash: uniqueKey,
          payTo: expectedTo,
          amountRaw: expectedAmount.toString(),
        });
        if (!checked.valid) throw new Error(checked.error);
        result = { txHash: checked.blockHash, confirmed: true };
      } else {
        await releaseSettleClaim();
        return NextResponse.json(
          { error: `Unsupported network for settlement: ${network}` },
          { status: 400 }
        );
      }
    } catch (txError: any) {
      // Give an agent's reservation back only when we know nothing reached the
      // chain. A possibly-broadcast spend keeps its hold against the limits.
      if (agentCheck?.reservationId && txError?.broadcast === false) {
        await releaseAgentSpend(supabase, agentCheck);
      }
      await supabase
        .from('x402_payments')
        .update({ status: 'settlement_failed', error: txError.message })
        .eq('id', verifiedPayment.id);

      return NextResponse.json(
        { error: 'Settlement failed', details: txError.message },
        { status: 500 }
      );
    }

    // Final only when the rail says so. `confirmed === false` is treated as
    // pending too, so a verifier that forgets to set `pending` fails safe
    // rather than settling an unconfirmed transaction (report CPP-02).
    const isPending = Boolean(result.pending || result.confirmed === false);
    const finalStatus = isPending ? 'pending_confirmation' : 'settled';
    const txHash = canonicalTxHash(network, result.txHash);

    // One transaction pays one ledger row. On EVM v1 the replay key is the
    // signed nonce, which says nothing about the transaction, so a single
    // transfer could otherwise be presented under any number of signed
    // authorizations (report CPP-03). The unique index on (network, tx_hash)
    // enforces this under concurrency; this read gives the clear answer.
    const { data: alreadyPaid } = await supabase
      .from('x402_payments')
      .select('id')
      .eq('network', network)
      .eq('tx_hash', txHash)
      .neq('id', verifiedPayment.id)
      .limit(1);
    if (alreadyPaid && alreadyPaid.length > 0) {
      await supabase
        .from('x402_payments')
        .update({ status: 'settlement_failed', error: 'Transaction already settled another x402 payment' })
        .eq('id', verifiedPayment.id);
      return NextResponse.json(
        { error: 'This transaction has already settled another x402 payment' },
        { status: 409 }
      );
    }

    const { error: settleWriteError } = await supabase
      .from('x402_payments')
      .update({
        status: finalStatus,
        tx_hash: txHash,
        settled_at: isPending ? null : new Date().toISOString(),
      })
      .eq('id', verifiedPayment.id);

    if (settleWriteError) {
      if (settleWriteError.code === '23505') {
        await supabase
          .from('x402_payments')
          .update({ status: 'settlement_failed', error: 'Transaction already settled another x402 payment' })
          .eq('id', verifiedPayment.id);
        return NextResponse.json(
          { error: 'This transaction has already settled another x402 payment' },
          { status: 409 }
        );
      }
      console.error('x402 settle: could not record settlement', settleWriteError.message);
      return NextResponse.json({ error: 'Could not record settlement' }, { status: 503 });
    }

    // A separate write, so a missing column or a bad value can never undo the
    // status update above (PostgREST refuses a whole UPDATE over one unknown
    // column, and the route would not notice).
    if (metadata) {
      const { error: metaError } = await supabase
        .from('x402_payments')
        .update({ metadata })
        .eq('id', verifiedPayment.id);
      if (metaError) console.error('x402 settle: could not record metadata', metaError.message);
    }

    return NextResponse.json({
      settled: !isPending,
      status: finalStatus,
      txHash,
      network,
      asset: payment.payload.asset || payment.payload.extra?.assetSymbol,
      commission: {
        rate: `${feePercentage * 100}%`,
        tier: isPaidTier ? 'professional' : 'starter',
        merchantAmount: merchantAmount.toString(),
        platformFee: platformFee.toString(),
        // The buyer paid the merchant directly, so nothing was withheld: the
        // merchant received the full `amount`, not `merchantAmount`, and the
        // platform received nothing. These figures are what the tier WOULD
        // charge, not what changed hands. Reporting them without this flag
        // told merchants they had been charged a fee they had not paid.
        collected: false,
      },
    });
  } catch (error) {
    console.error('x402 settle error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
