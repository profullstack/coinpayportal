---
openprd: "0.3"
id: "0004"
title: Add pull-based customer subscriptions for USDC and USDT on Solana
status: Draft
authors:
  - riotcoder
repo: profullstack/coinpayportal
created: "2027-01-01"
updated: "2027-01-01"
discussion: null
implementation: null
tags: [coinpay, subscriptions, recurring, solana, usdc, usdt, spl-token, api, sdk, cli, mcp]
supersedes: null
superseded-by: null
---

## Problem

### Summary

Merchants on CoinPay cannot sell a subscription to their own customers. What we have today is push, not pull:

- "Recurring escrow" (`escrow_series`, created through `/api/escrow/series`, run by `src/app/api/cron/monitor-payments/series-monitor.ts` and `runRecurringEscrowCycle` in `src/lib/payments/monitor-escrow.ts`) opens a new escrow every week or month, and the customer has to come back and pay it by hand.
- "Subscription plans & entitlements" (`subscription_plans`, `/api/subscriptions/*`, `src/lib/subscriptions/`, documented in `docs/SUBSCRIPTIONS.md`) is CoinPay billing its own merchants for Starter and Professional. It is not a product merchants can resell.

The Solana Foundation subscriptions program (github.com/solana-foundation/subscriptions, MIT, program ID `De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44`, deployed and executable on mainnet, audited three times by Cantina, latest 2026-07-30) gives us a non-custodial pull: the payer approves once in their wallet, funds stay in the payer's wallet, and an authorized puller takes one period's amount each period. It works for SPL Token and Token-2022, so USDC and USDT on Solana.

This PRD adds "Subscriptions (USDC on Solana)": a merchant creates a plan, a payer subscribes in CoinPay checkout with Phantom, Solflare or Backpack, and each period CoinPay pulls the amount into a fresh per-period CoinPay payment address. From there the existing confirm, forward, 1% / 0.5% fee split and webhook path runs unchanged.

The ask came from Anthony after Mesub (mesub.io) pointed us at the program. The evaluation (2027-01-01) found it a good fit for this one rail and recommended a 1-2 day devnet spike before building.

## Goals

- G1. A merchant can sell a fixed-price recurring plan in USDC_SOL or USDT_SOL and get paid every period without the customer returning.
- G2. Each pulled period becomes an ordinary CoinPay `payments` row, so confirmation, forwarding (`src/lib/payments/forwarding.ts`, `src/lib/wallets/secure-forwarding.ts`), the tiered fee (`src/lib/payments/fees.ts`: `FEE_PERCENTAGE_FREE = 0.01`, `FEE_PERCENTAGE_PAID = 0.005`), reconciliation and `payment.*` webhooks need no new settlement code.
- G3. CoinPay never holds the payer's funds between periods. We hold funds only for the seconds between a pull and the forward, exactly as for any payment today.
- G4. Failed pulls are retried, the merchant sees past-due status and gets webhooks, and the payer can cancel from a hosted page without contacting anyone.
- G5. The same feature is reachable from the dashboard, REST API, SDK, CLI and MCP.

## Non-Goals

- BTC, BCH, EVM chains (ETH, POL, Base), Tron, Lightning and native SOL. The program moves SPL and Token-2022 tokens only; native SOL has no delegate.
- Custodial subscriptions (payer prefunds a CoinPay balance that we debit). We will not hold customer funds between periods.
- Card subscriptions via Stripe. `escrow_series` with `payment_method = 'card'` stays as it is.
- Usage-based, metered, tiered or prorated billing. v1 is one fixed amount per fixed period.
- Free trials and coupons in v1 (a trial is possible later as a delayed first pull).
- Replacing or migrating `escrow_series`. Recurring escrow keeps working for the cases where a per-period escrow is what the merchant wants.
- Changing CoinPay's own merchant billing (`subscription_plans`).
- Running our own fork of the program.

## Users

- **Merchant.** A CoinPay business (`businesses` row) that already has a Solana payout wallet for USDC_SOL or USDT_SOL. Wants predictable recurring revenue in stablecoins, a webhook when a period is paid or fails, and a dashboard list of subscribers. Examples: SaaS seats, memberships, API plans, our own fleet products.
- **Payer.** The merchant's customer, holding USDC or USDT in a Solana wallet (Phantom, Solflare, Backpack, or a Squads/Swig smart wallet). Wants to approve once, see exactly what will be charged and when, and cancel on their own.
- **CoinPay operator.** Us. Owns the plan authority and puller keys in the operator vault, keeps the SOL fee payer funded, watches pull failures and program upgrades, and can pause all pulls with one switch.

## Requirements

### User flows

**F1. Merchant creates a plan.** Dashboard (or API/CLI/MCP): name, price in USD, asset (`USDC_SOL` or `USDT_SOL`), interval (weekly = 168 h, monthly = 720 h, yearly = 8760 h, or custom hours up to 8760), optional end date, grace days (default 7). CoinPay writes a `customer_subscription_plans` row, then sends `create_plan` signed by the CoinPay plan authority with: `mint`, `terms.amount` in token base units (6 decimals for both stablecoins), `terms.period_hours`, `end_ts`, `destinations` all zero, `pullers = [CoinPay puller]`, and `metadataUri` pointing at a CoinPay-hosted plan metadata JSON (schema `plan-metadata.v1`). The plan shows as active once the transaction confirms.

**F2. Payer subscribes in checkout.** The merchant sends the payer to a hosted page `/subscribe/[sessionId]` (created by API, payment link or a checkout button). The page shows plan name, merchant, amount, asset, period, the first charge (today) and the next charge date, and a plain warning that the wallet will show an unlimited token approval (see Security). The payer connects a wallet (existing connector in `src/lib/wallets/connect-web-wallet.ts`). The server builds one transaction: `init_subscription_authority` (only if the payer has none for this mint) plus `subscribe` with the real `expected_*` terms and the real `init_id` when known. The CoinPay fee payer can be set as the transaction fee payer so the payer needs no SOL for fees (rent payer is a decision point). The payer signs and sends; the server verifies the signature and on-chain state, then immediately performs the first pull (F3). Checkout succeeds only when the first period is pulled.

**F3. Period pull.** A pull job runs inside the existing monitor cron (`src/lib/payments/monitor.ts`, next to `runRecurringEscrowCycle`) as `runCustomerSubscriptionCycle`. For each subscription with `next_pull_at <= now`:

1. Preflight: read the payer token account, the Subscription Authority, the SubscriptionDelegation and the Plan. Check delegate is the SA PDA, balance >= amount, subscription not cancelled, plan not expired. Fail fast with a specific reason if not.
2. Insert a `customer_subscription_charges` row keyed on `(subscription_id, period_index)` so a period can never be charged twice, even if the job runs twice.
3. Create a normal payment through the same service that `/api/payments/create` uses (`src/lib/payments/service.ts`), with `blockchain = USDC_SOL` or `USDT_SOL`, the plan's USD amount, the merchant's payout wallet, and `metadata.customer_subscription_id` / `metadata.charge_id`. This allocates a fresh CoinPay deposit address from `payment_addresses` as usual.
4. Send one transaction signed by the puller (and the fee payer for fees): `createAssociatedTokenAccountIdempotent` for the deposit address, then `transfer_subscription` of exactly `terms.amount` into that ATA.
5. The existing payment monitor sees the balance, confirms, and forwarding splits 99% / 99.5% to the merchant and 1% / 0.5% to the commission wallet, then fires `payment.confirmed` and `payment.forwarded` as today.
6. After forwarding, close the empty deposit ATA with the deposit key so its rent returns to the fee payer. This is the one addition to the Solana token forward in `secure-forwarding.ts`, and only for payments that carry `metadata.charge_id`.
7. Set `next_pull_at` from the on-chain `current_period_start_ts + period_hours * 3600` and emit `customer_subscription.renewed`.

**F4. Cancel.**

- Payer cancel: hosted manage page `/subscribe/manage/[token]` (link in every receipt email and in the merchant's customer portal) builds `cancel_subscription`, which keeps the current paid period and sets `expires_at_ts` to its end. Status becomes `cancel_scheduled`, then `canceled` when the period ends. The page also offers `revoke_subscription_authority` to drop the approval entirely and reclaim rent once nothing else uses it.
- Payer resume before period end: `resume_subscription`.
- Merchant cancel (dashboard or API): CoinPay stops pulling immediately (off-chain status `canceled`) and emails the payer a link to close the on-chain subscription and reclaim rent. An immediate on-chain cancel needs both signatures (`cancel_subscription_now`), so we offer it on the manage page but never depend on it.
- Plan sunset: `update_plan` to Sunset with a finite `end_ts`. No new subscribers; existing ones are pulled until `end_ts`.

**F5. Failed pull.** See Failure, cancel and dunning below.

### On-chain design

- **Program.** `De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44` on mainnet-beta; the same ID on devnet for the spike. Upgradeable through a Solana Foundation Squads multisig.
- **Subscription Authority (SA).** One PDA per (payer wallet, mint). It becomes the single SPL delegate on the payer's token account with a `u64::MAX` approval and can move tokens only when a delegation or subscription allows it. One delegate per token account means subscribing replaces any other delegate the payer set on that ATA, which the checkout page must say.
- **Plan.** Owned by a CoinPay plan authority key (not the merchant), so CoinPay can rotate pullers, sunset plans and co-sign `cancel_subscription_now` without asking merchants to run a Solana wallet. Core terms (mint, amount, period_hours, created_at, destinations) are immutable; changing the price means a new plan and asking subscribers to move.
- **Pullers.** `pullers = [CoinPay puller key]`, leaving three slots for rotation. The plan owner can always pull too, but we never use the owner key for pulls.
- **Destinations.** All zero ("any destination"), because every period goes to a fresh deposit address. This is what lets the existing payment path run unchanged, and it is also the main risk: whoever holds the puller key can send one period per subscriber anywhere. Mitigations are in Security; the alternative (a fixed per-plan collection address in `destinations`) is a decision point.
- **SOL fee payer.** The gen-6 fee payer (`SYSTEM_MNEMONIC_FEE_PAYER_SOL`, derivation `m/44'/501'/0'/1'`, loaded by `loadSolanaFeePayer` in `src/lib/wallets/system-wallet.ts`) pays transaction fees for create_plan, the optional subscribe sponsorship, every pull and the ATA rent. The existing SOL keeper and `relayer-health.ts` low-balance alert cover it.
- **Rent and who pays** (recoverable on close; figures from the program README):

| Account | Rent (SOL) | Created when | Proposed payer | Comes back when |
| --- | --- | --- | --- | --- |
| Plan | 0.00430824 | Merchant creates plan | CoinPay fee payer | `delete_plan` after the last subscriber ends |
| SubscriptionAuthority | 0.00162864 | First subscription for this mint | Payer | Payer closes or revokes the SA |
| SubscriptionDelegation | 0.00196968 | Subscribe | Payer | `revoke_delegation` after cancel |
| Deposit ATA | about 0.00204 | Every pull | CoinPay fee payer | Closed right after forward (F3 step 6) |

Per-period cost to CoinPay after the ATA is closed is transaction fees only (about 0.00001 to 0.00003 SOL with priority fee). The fee payer float must cover ATA rent for every pull in flight at once. If CoinPay sponsors payer rent, it is locked for as long as the subscription lives on a perpetual plan, so sponsored plans should have a finite `end_ts`.

- **Client library.** `@solana/subscriptions` (0.5.0 at evaluation) is a `@solana/kit` plugin. The app uses `@solana/web3.js` 1.x today, so the pull and checkout builders live in a small isolated module (`src/lib/customer-subscriptions/chain.ts`) that uses kit internally and hands back signed transactions. Pin the exact version; do not float.

### Data model

New tables (Supabase migration under `supabase/migrations/`). Names avoid `subscription_plans` and `subscription_history`, which already mean CoinPay's own merchant billing.

- `customer_subscription_plans`: `id uuid pk`, `business_id uuid references businesses`, `name`, `description`, `asset text check in ('USDC_SOL','USDT_SOL')`, `mint text`, `amount_usd numeric(20,2)`, `amount_units bigint`, `period_hours int check (period_hours between 1 and 8760)`, `end_at timestamptz null`, `grace_days int default 7`, `status text check in ('draft','active','sunset','ended','failed')`, `chain_plan_address text unique`, `chain_plan_id numeric`, `owner_pubkey`, `pullers text[]`, `destinations_mode text default 'any'`, `metadata_uri`, `create_tx`, `program_hash text` (build hash verified at creation), timestamps.
- `customer_subscriptions`: `id uuid pk`, `plan_id`, `business_id`, `payer_wallet`, `payer_token_account`, `authority_pda`, `subscription_pda unique`, `init_id numeric`, `customer_email`, `customer_ref` (merchant's own id), `status text check in ('incomplete','active','past_due','cancel_scheduled','canceled','ended','authorization_revoked')`, `current_period_start`, `next_pull_at`, `cancel_at`, `canceled_at`, `cancel_reason`, `failed_attempts int`, `grace_until`, `manage_token_hash`, `subscribe_tx`, `metadata jsonb`, timestamps. Index on `(status, next_pull_at)` for the cron.
- `customer_subscription_charges`: `id uuid pk`, `subscription_id`, `period_index int`, `period_start`, `payment_id uuid references payments null`, `pull_tx`, `status text check in ('scheduled','pulling','pulled','failed','skipped')`, `attempt int`, `error_code`, `error_detail`, `next_retry_at`, timestamps, `unique (subscription_id, period_index)`.
- `customer_subscription_events`: append-only log (`subscription_id`, `plan_id`, `type`, `source` = `api` / `cron` / `chain`, `signature`, `payload jsonb`, `created_at`). Also stores decoded program events (SubscriptionCreated, SubscriptionCancelled, TransferSubscription) so off-chain state can be reconciled against the chain.

RLS follows the existing `businesses` ownership pattern. No changes to `payments` beyond using `metadata`.

### API, SDK, CLI and MCP surface

REST (API key or session auth, same as `/api/payments/create`):

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/customer-subscriptions/plans` | Create plan (DB + `create_plan`) |
| GET | `/api/customer-subscriptions/plans` | List plans for the business |
| GET | `/api/customer-subscriptions/plans/[id]` | Plan with subscriber counts |
| PATCH | `/api/customer-subscriptions/plans/[id]` | Name, description, grace days (off-chain fields only) |
| POST | `/api/customer-subscriptions/plans/[id]/sunset` | Stop new subscribers, set `end_ts` |
| POST | `/api/customer-subscriptions/checkout` | Create a subscribe session; returns `checkout_url` |
| POST | `/api/customer-subscriptions/checkout/[id]/transaction` | Public: build the subscribe tx for `payer_wallet` |
| POST | `/api/customer-subscriptions/checkout/[id]/confirm` | Public: submit signature, verify, first pull |
| GET | `/api/customer-subscriptions` | List (filters: `plan_id`, `status`, `customer_ref`) |
| GET | `/api/customer-subscriptions/[id]` | One subscription with charges |
| POST | `/api/customer-subscriptions/[id]/cancel` | Merchant cancel (stop pulling) |
| POST | `/api/customer-subscriptions/[id]/retry` | Retry a failed period now |

SDK (`packages/sdk`, `@profullstack/coinpay`, new `src/customer-subscriptions.js` + `.d.ts`): `createSubscriptionPlan`, `listSubscriptionPlans`, `getSubscriptionPlan`, `sunsetSubscriptionPlan`, `createSubscriptionCheckout`, `listCustomerSubscriptions`, `getCustomerSubscription`, `cancelCustomerSubscription`, `retrySubscriptionCharge`.

CLI (`packages/sdk/bin/coinpay.js`, new `subs` command beside `escrow series`):

```sh
coinpay subs plan create --name "Pro" --amount 20 --asset USDC_SOL --interval monthly [--end 2027-12-31] [--grace 7]
coinpay subs plan list
coinpay subs plan get <plan-id>
coinpay subs plan sunset <plan-id> --end 2027-06-30
coinpay subs checkout <plan-id> --email buyer@example.com [--ref cust_123]
coinpay subs list [--plan <plan-id>] [--status past_due]
coinpay subs get <subscription-id>
coinpay subs cancel <subscription-id>
coinpay subs retry <subscription-id>
```

MCP (served at `https://coinpayportal.com/mcp`, tools in `src/lib/mcp/tools.ts`, schemas kept equal to the SDK per `tools.test.ts`): `subscription_plan_list`, `subscription_plan_get`, `subscription_plan_create` (kind `create`), `subscription_checkout_create` (kind `create`), `subscription_list`, `subscription_get`. Cancel and retry stay out of MCP in v1, matching today's read/create-only tool set.

### Dashboard

- Business page (`/businesses/[id]`): new "Subscriptions" tab, shown only for businesses with a Solana stablecoin payout wallet and the feature flag.
- Plans list: name, price, asset, interval, status, active subscribers, MRR, "copy checkout link", "sunset".
- Subscribers list: payer wallet (short), customer ref/email, status, next charge, last charge result, lifetime paid; filter by status; CSV export.
- Subscription detail: timeline from `customer_subscription_events`, each charge linked to its payment page and explorer transaction, cancel and retry buttons.
- Operator view (`/admin`, next to Operator vault): global pull queue, failure reasons, fee payer balance and in-flight ATA rent, program hash status, the pause switch.

### Webhooks and events

Existing `payment.confirmed` and `payment.forwarded` fire for every pulled period, with `metadata.customer_subscription_id` and `metadata.charge_id`. New `WebhookEvent` values in `src/lib/webhooks/service.ts`, delivered through the same hub and retry queue (`queueBusinessWebhook`, `retry-queue.ts`):

- `customer_subscription.created`: first period pulled, status `active`.
- `customer_subscription.renewed`: a later period pulled (carries `payment_id`, `period_index`, `period_start`).
- `customer_subscription.payment_failed`: an attempt failed (carries `error_code`, `attempt`, `next_retry_at`).
- `customer_subscription.past_due`: first failure of a period; service decision is the merchant's.
- `customer_subscription.cancel_scheduled` and `customer_subscription.resumed`.
- `customer_subscription.canceled`: by payer, merchant, grace expiry or plan end (carries `cancel_reason`).
- `customer_subscription.authorization_revoked`: delegate removed or SA closed.
- `customer_subscription_plan.created`, `customer_subscription_plan.sunset`.

Payer emails (existing email lib, cross-promo footer per house rule): receipt per period with the manage link, a reminder 3 days before each charge, and failure notices with a one-click fix link.

### Failure, cancel and dunning

| Failure | Detected by | What we do |
| --- | --- | --- |
| Insufficient balance | Preflight or program error | Retry at +1 h, +6 h, +24 h, +48 h, +72 h, then daily until `grace_until` (default 7 days after the due time). Status `past_due` from the first failure. After grace: status `canceled`, reason `unpaid`. |
| Delegate revoked or SA closed | Preflight (delegate is not the SA PDA) | No blind retries. Status `authorization_revoked`, email a re-authorize link (same subscribe page, existing plan). Cancel after grace. |
| Token account frozen or closed | Preflight | Same as revoked. |
| Subscription cancelled on-chain | Preflight or program event | Sync status to `cancel_scheduled` or `canceled`; never pull. |
| Plan expired (`end_ts`) | Preflight | Status `ended`. |
| Fee payer low on SOL | `SolanaFeeShortfallError`, relayer health | Pause pulls globally (not per subscription, no attempt counted), alert operator; the SOL keeper tops up. Resume from the same period. |
| RPC or network error, blockhash expired | Send or confirm error | Retry the same charge row with a new blockhash; look up the signature first so a landed pull is never sent twice. |
| Pull landed, payment pipeline failed | Payment status | Normal forwarding retry (`payment_forwarding_queue`, `retryFailedForwarding`). The charge stays `pulled`. |
| Program upgraded (hash changed) | Startup and hourly hash check | Kill switch: stop all pulls and new subscribes, alert. Resume only after an operator reviews the new build and pins its hash. |

"Active" on-chain does not mean collectable, so the off-chain status (driven by preflight and pull results) is what the merchant sees and what webhooks report. Pulls are only ever for the current period: if we miss a period entirely (outage longer than one period), the program's period rollover means the missed period is not collectable and we record it `skipped`, never double-charge the next one.

### Security

- **Unlimited approval UX.** The wallet will show a `u64::MAX` approval to the SA. The subscribe page says before the wallet opens, in plain words: "Your wallet will show an unlimited approval. It goes to the Solana subscriptions program, which can only take 20 USDC per 30 days for this plan, and only until you cancel." It links to the audited program and shows how to cancel. We never build a subscribe with the sentinel `init_id` when the real one is known.
- **Pin to the audited deployed build, not main.** The README lists audit fixes verified through commit `debb4f75ff7571218b39de3b633074dd843e70db`; main is 65 commits past it. We pin the client package version and record the expected ProgramData hash of the build that is actually deployed (verified with `solana-verify` against the audited commit during the spike). If the deployed build cannot be matched to an audited commit, that is a stop for public beta.
- **Verify the program hash at startup.** On app start and hourly, fetch the ProgramData account, hash the executable bytes and compare with the pinned hash in config. Mismatch trips the kill switch and alerts. Also alert if the upgrade authority changes from the known Squads address.
- **Upgrade-authority risk.** A Foundation multisig can upgrade the program under every subscriber. We accept this for v1 because the program is the Foundation's reference implementation with public audits, and we limit damage with the hash check, the kill switch, and per-plan caps during beta (for example at most 100 USD per period). We do not fork or redeploy the program.
- **Puller key custody.** The puller key is a new float key in the operator vault (proposed `SYSTEM_MNEMONIC_SUBS_PULLER_SOL`, added to `FLOAT_KEY_VARS` in `src/lib/wallets/operator-keys.ts`), and the plan authority a separate key that signs only plan admin actions. Both are sealed in the operator vault and read at run time, never from env files or the repo. The puller holds no SOL (the fee payer pays), so a leaked puller key cannot drain the float.
- **Blast radius with open destinations.** A leaked puller key could pull one period per active subscriber to an arbitrary address. Defenses: an indexer job compares every TransferSubscription event for our plans with our `customer_subscription_charges`; any pull we did not make trips the kill switch and alerts. Rotating is one `update_plan` per plan from the plan authority, which the runbook scripts. The period cap bounds the loss to one period.
- **Untrusted metadata.** Our plans point `metadataUri` at CoinPay-hosted JSON. The checkout shows amount, mint and period from the Plan account, never from metadata.
- **Held signed transactions.** The program documents that a signed but unsubmitted subscribe, resume or authority action can land later. Our checkout submits what the payer signs immediately and uses recent blockhashes only (no durable nonces).
- **No secrets in env.** Keys come from the operator vault; RPC credentials come from the existing provider config in `src/lib/blockchain/providers.ts`.
- **AI.** None in this feature. If we ever add generated copy (for example dunning emails), it runs on c0mpute only.

### Rollout

1. **Devnet spike (1-2 days).** One test merchant, one USDC plan with a 1-hour period, subscribe from Phantom on a local checkout page, cron pulls into a fresh payment address, and the normal confirm, forward and webhook path fires end to end. Also: measure real fees and rent, test revoke, cancel and insufficient balance, confirm the devnet and mainnet builds and the hash check. Exit: a written go or no-go with numbers.
2. **Internal mainnet beta.** Feature flag per business; only our own products that already take CoinPay. Small caps (plan price up to 100 USD per period, up to 50 subscribers per plan). Two full billing cycles with zero double charges and zero unexplained pulls.
3. **Public beta.** Opt-in flag for any merchant with a Solana stablecoin payout wallet, docs page, SDK and CLI release, MCP tools live, pricing page line "Subscriptions (USDC on Solana)". Caps raised after 30 days without incidents.

### Requirement list

- R1 [P0] Plans: create, list, sunset, backed by `create_plan` and `update_plan`.
- R2 [P0] Hosted subscribe page with wallet connect, clear approval disclosure and immediate first pull.
- R3 [P0] Period pull job with idempotent charge rows, fresh payment address per period and ATA close after forward.
- R4 [P0] Dunning, grace, status machine and the failure table above.
- R5 [P0] Program hash check, kill switch and unknown-pull detector.
- R6 [P0] Webhooks and payer emails listed above.
- R7 [P1] Dashboard tab and operator view.
- R8 [P1] SDK, CLI and MCP surface.
- R9 [P2] Merchant-owned plans, trials, plan change (upgrade or downgrade).

## UX Notes

- Checkout states: connect wallet, review (amount, period, next charge, approval note), signing, confirming, first payment pulled (success), or a specific error (no USDC in wallet, wrong network, rejected signature, balance too low for the first period).
- Show every charge date in the payer's local time, and say "every 30 days", not "monthly", because the program counts hours, not calendar months.
- Manage page: status, next charge, past charges with explorer links, cancel, resume, revoke approval and reclaim rent.
- Merchant sees plain reasons ("Payer's wallet has 3.10 USDC, needs 20.00") rather than program error codes.
- Auto-renewal disclosure: price, period, that it renews until cancelled, and how to cancel, shown before signing and in every receipt.

## Tech Stack

Built inside the existing CoinPay app (Next.js, Supabase Postgres, the cron monitor, operator vault); this is an existing product, so it stays on its stack. New dependencies: `@solana/subscriptions` and `@solana/kit`, pinned, isolated in `src/lib/customer-subscriptions/`. Existing `@solana/web3.js` 1.x code paths (forwarding, fee payer) stay untouched apart from the ATA close. No paid third-party service beyond the Solana RPC providers we already use. Must not depend on main of the upstream repo or any unaudited program build.

## Monetization

Each pulled period is a normal payment, so CoinPay earns the existing tiered fee: 1% on Starter, 0.5% on Professional, taken in the forward split. No new price is proposed here. CoinPay's cost per period is Solana transaction fees (cents or less); plan and ATA rent are recoverable. Whether to charge plan-creation rent to merchants, or a different fee for subscriptions, is a decision point, not assumed.

## Success Metrics

- Checkout conversion: subscribe page opened to first period pulled.
- First-attempt pull success rate (target 95% or better in beta).
- Recovery rate: failed periods recovered within grace.
- Involuntary churn (canceled for `unpaid` or `authorization_revoked`) and voluntary churn per month.
- Subscription volume and MRR, and fee revenue from pulled periods.
- Time from pull to `payment.forwarded` (target under 2 minutes at p95).
- SOL cost per pulled period and in-flight ATA rent.
- Incidents: double charges, unexplained pulls, hash mismatches (target zero).

## Risks & Open Questions

### Open questions

- Which commit is the deployed mainnet build, and does it match an audited commit? (Asked Mesub how they pin; we verify ourselves in the spike either way.)
- How do Phantom, Solflare and Backpack render the subscribe transaction, and does any wallet block or scare on the `u64::MAX` approval?
- Do Squads and Swig smart wallets work through our checkout, or only in the program's own tests?
- The claim that Helius bills on this program is unverified. It does not block us.
- Does the forwarder need any change beyond the ATA close for pulls that arrive as a single exact-amount transfer? (Expect no; confirm in the spike.)
- Auto-renewal consumer rules: we keep to clear disclosure and self-serve cancel; anything that would need a lawyer is out of scope.

### Risks

- Upgrade authority sits with the Foundation multisig (mitigated by hash check and kill switch).
- Open destinations widen the blast radius of a puller key leak (mitigated by detection, rotation and caps; see decision 2).
- One delegate per token account: a payer using another delegate-based app on the same USDC account will break one of them.
- Wallet approval warnings may depress conversion.
- Fee payer float: every in-flight pull locks about 0.002 SOL of ATA rent until the forward closes it.
- Mixing `@solana/kit` and `@solana/web3.js` 1.x in one app adds bundle size and two mental models.

### Decision points

1. Approve the 1-2 day devnet spike.
2. Destinations: open ("any", fresh address per period, existing path unchanged; recommended for beta) or a fixed per-plan collection address (smaller blast radius, but payments must then be matched by signature instead of address).
3. Puller: dedicated puller key (recommended) or reuse the gen-6 SOL fee payer as the puller (simpler, one more power on an already hot key).
4. Who pays rent: CoinPay pays plan and per-period ATA rent (recommended); payer pays their own authority and subscription rent, or CoinPay sponsors it.
5. Pricing: keep the existing 1% / 0.5% for subscriptions (assumed) or set a separate fee.
6. Plan ownership: CoinPay-owned plans (recommended for v1) or merchant-owned plans later.
