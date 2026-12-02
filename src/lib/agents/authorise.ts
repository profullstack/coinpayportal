/**
 * The one call the settle route makes: may this payer spend this much?
 *
 * Joins the pure rule in ./limits to the rows in ./store so the route stays a
 * route. Everything here is written to fail in the safe direction: a payer that
 * is not an agent is allowed through untouched, and an agent whose payment we
 * cannot measure is refused rather than waved past unmeasured.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { checkAgentLimits, type RefusalReason } from './limits';
import { confirmSpend, findAgentByAddress, releaseSpend, reserveSpend, usdFromTokenUnits } from './store';

/** Why a spend was refused, including the reasons that are not limits. */
export type AgentRefusal = RefusalReason | 'unpriceable_asset' | 'reservation_failed' | 'duplicate_nonce';

export interface AgentAuthorisation {
  allowed: boolean;
  /** Null when the payer is not a registered agent, which is the common case. */
  agentId: string | null;
  agentName: string | null;
  /** The payment in USD, once we could price it. */
  amountUsd: number | null;
  network: string;
  nonce: string | null;
  reason: AgentRefusal | null;
  message: string | null;
  limitUsd: number | null;
  remainingUsd: number | null;
  /**
   * The `agent_spends` row held for this payment while it is broadcast. Set
   * only when an agent was allowed; confirm it after the transfer, release it
   * only when nothing was broadcast.
   */
  reservationId: string | null;
}

const allow = (network: string, extra: Partial<AgentAuthorisation> = {}): AgentAuthorisation => ({
  allowed: true,
  agentId: null,
  agentName: null,
  amountUsd: null,
  network,
  nonce: null,
  reason: null,
  message: null,
  limitUsd: null,
  remainingUsd: null,
  reservationId: null,
  ...extra,
});

/**
 * Decide whether to broadcast, and if the payer is an agent, reserve the spend.
 *
 * The agent is looked up among the SETTLING business's agents only: limits are
 * that merchant's policy, and another business's row for the same address has
 * no say over this settlement.
 *
 * A database failure while looking the agent up resolves to "not an agent", so
 * an outage in this table cannot take payments down for everyone. Once an agent
 * IS found, though, every failure refuses: its owner opted into limits, and a
 * reservation we could not make is a limit we could not enforce.
 *
 * `amountUnits` must be the VERIFIED authorization value, the exact amount the
 * relayer is about to move, not a figure from anywhere else.
 */
export async function authoriseAgentSpend(
  supabase: SupabaseClient,
  payment: {
    businessId: string;
    payer: string;
    amountUnits: bigint | string;
    network: string;
    nonce?: string | null;
  },
): Promise<AgentAuthorisation> {
  const agent = await findAgentByAddress(supabase, payment.payer, payment.businessId);
  if (!agent) return allow(payment.network);

  const nonce = payment.nonce ?? null;
  const amountUsd = usdFromTokenUnits(payment.amountUnits);
  const refusal = (
    reason: AgentRefusal,
    message: string,
    extra: Partial<AgentAuthorisation> = {},
  ): AgentAuthorisation => ({
    allowed: false,
    agentId: agent.id,
    agentName: agent.name,
    amountUsd,
    network: payment.network,
    nonce,
    reason,
    message,
    limitUsd: null,
    remainingUsd: null,
    reservationId: null,
    ...extra,
  });

  if (amountUsd === null) {
    // An agent's limits are in dollars. If we cannot say what this payment is
    // worth, we cannot say it is under the limit, so it does not go out.
    return refusal(
      'unpriceable_asset',
      'This payment is in an asset the agent spending limits cannot be measured in, so it was not sent.',
    );
  }

  let reservation;
  try {
    reservation = await reserveSpend(supabase, {
      agentWalletId: agent.id,
      businessId: payment.businessId,
      amountUsd,
      network: payment.network,
      nonce,
    });
  } catch {
    return refusal(
      'reservation_failed',
      'The agent spending limits could not be checked right now, so this payment was not sent. Try again shortly.',
    );
  }

  if (!reservation.found) {
    // Deleted between lookup and lock; nothing left to enforce, nothing reserved.
    return allow(payment.network);
  }

  // The database decided under its lock; this re-derives the same decision from
  // the snapshot it saw, for the message. Both must allow for the spend to go.
  const decision = checkAgentLimits(reservation.status, reservation.limits, reservation.spending, amountUsd);

  if (reservation.reserved && decision.allowed) {
    return {
      allowed: true,
      agentId: agent.id,
      agentName: agent.name,
      amountUsd,
      network: payment.network,
      nonce,
      reason: null,
      message: null,
      limitUsd: null,
      remainingUsd: null,
      reservationId: reservation.spendId,
    };
  }

  if (reservation.reserved && reservation.spendId) {
    // The two disagreed; refusing is the safe answer, and the hold goes back.
    try {
      await releaseSpend(supabase, reservation.spendId);
    } catch {
      /* an orphaned hold only understates the allowance */
    }
  }

  if (!decision.allowed) {
    return refusal(decision.reason as AgentRefusal, decision.message ?? 'Refused by agent limits.', {
      limitUsd: decision.limitUsd,
      remainingUsd: decision.remainingUsd,
    });
  }
  if (reservation.reason === 'duplicate_nonce') {
    return refusal('duplicate_nonce', 'This authorization has already been counted against the agent.');
  }
  return refusal(
    (reservation.reason as AgentRefusal) ?? 'reservation_failed',
    'This payment is over the agent spending limits, so it was not sent.',
  );
}

/**
 * Turn the reservation into a confirmed spend, after the transfer was mined.
 *
 * Never throws. A ledger write that fails must not turn a payment that has
 * already moved on chain into an error the caller will retry. If this write is
 * lost the row stays `reserved`, which still counts against every limit.
 */
export async function confirmAgentSpend(
  supabase: SupabaseClient,
  authorisation: AgentAuthorisation,
  txHash?: string | null,
): Promise<void> {
  if (!authorisation.reservationId) return;
  try {
    await confirmSpend(supabase, authorisation.reservationId, txHash ?? null);
  } catch {
    /* see above */
  }
}

/**
 * Give a reservation back. Call ONLY when the settlement is known to have
 * broadcast nothing; a possibly-broadcast spend keeps its hold. Never throws.
 */
export async function releaseAgentSpend(
  supabase: SupabaseClient,
  authorisation: AgentAuthorisation | null,
): Promise<void> {
  if (!authorisation?.reservationId) return;
  try {
    await releaseSpend(supabase, authorisation.reservationId);
  } catch {
    /* an orphaned hold only understates the allowance */
  }
}
