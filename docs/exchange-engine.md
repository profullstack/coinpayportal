# Exchange Engine

Provider-neutral crypto ↔ crypto quotes and orders in front of THORChain and
ChangeNOW, with fiat rails designed in but hard-disabled. Code:
`src/lib/exchange/`, routes `src/app/api/exchange/`, schema
`supabase/migrations/20261122140000_exchange_engine.sql`.

**Status: PUBLIC in prod since 2026-11-23, with a CoinPay fee.** Anthony chose
to launch, and to charge, before the DFAL/FinCEN review in *Launch gate*,
accepting that risk. The web wallet's Swap tab runs on this engine and executes
ChangeNOW quotes. THORChain quotes are shown but need a memo send the wallet
can't do yet.

## Fee

Same shape as CoinPay's payment fee (free tier pays double the paid tier):
**2% free tier, 1% paid tier**. A wallet is paid tier when it is linked
(`wallet_account_links`) to a merchant on a paid plan; quotes signed by that
wallet get the 1% rate, anonymous quotes get 2%.

The fee comes off the amount being swapped and the provider is quoted on the
rest, so `expectedAmountOut` is already net. An order's `nextAction` then has
two sends from the user's wallet: `amount` to the provider and `fee.amount` to
`fee.to`, CoinPay's `PLATFORM_FEE_WALLET_<ASSET>`. The wallet sends the deposit
first, then the fee, and reports it with `POST /orders/:id/submit {feeTxHash}`.
CoinPay still never holds the swap.

No fee leg when the asset has no fee wallet or the fee is below the chain's
dust floor. The fee is not enforced on-chain yet: a direct API caller could
send the deposit and skip the fee send. `exchange_orders.fee_tx_hash IS NULL`
with `fee_amount > 0` on a completed order is a fee owed.

Prod end-to-end test (no funds move): `node scripts/exchange-e2e.mjs create`
once, put wallet A in `EXCHANGE_INTERNAL_WALLETS`, then
`MODE=public EXPECT_FEE_BPS=200 node scripts/exchange-e2e.mjs run`. 26/26 passed on prod in public mode on 2026-11-23.
The quote route allows 15 requests per minute per IP, so wait a minute
between runs.

## Boundaries (enforced in code)

- Non-custodial. An order returns a `nextAction` the **user's wallet** signs and
  broadcasts. No endpoint accepts a key or seed phrase; CoinPay never signs.
- No identity data. CoinPay stores provider order ids, status words and tx
  hashes. A provider that wants KYC runs it on its own pages.
- No custodial ledger. There is no balance table; nothing routes through Mercury.
- Separate from escrow. No escrow table, contract or balance is touched.
- UI copy: never "no KYC" or "anonymous". The quote response carries the
  disclosure: *CoinPay does not collect identity documents for this flow. The
  selected provider may require verification under its own policy.*

## Architecture (as built)

The original plan assumed Bun + Hono. CoinPay is **Next.js 16 + Supabase
Postgres on dev2**, so the engine is a module inside the existing app:

| Module | File | Notes |
|---|---|---|
| Asset registry | `assets.ts` | Only assets the web wallet holds. THORChain pool ids checked against `/thorchain/pools` |
| Policy gate | `policy.ts` | Fail closed, kill switches, versioned decisions (`POLICY_VERSION`) |
| Quote router | `router.ts` | Parallel, 10 s per provider, ranked by **delivered amount** (exact decimals), ties prefer no-verification |
| Order manager | `orders.ts` | Insert-first idempotency, compare-and-set transitions, append-only events, 15 s poll throttle |
| State machine | `state.ts` | Terminal states never reopen; backwards reports are kept as evidence, not applied |
| THORChain | `providers/thorchain.ts` | Re-quotes at order time, checks the vault isn't halted or rotated, `send_with_memo` plan, status via `/thorchain/tx/status` |
| ChangeNOW | `providers/changenow.ts` | Wraps `src/lib/swap/changenow.ts`; `finished` without a `payoutHash` goes to `manual_review` |
| Nanswap | `providers/nanswap.ts` | Swaps into and out of NANO only (NANO on exactly one side); limits checked before each estimate; an order with a deposit memo, another payout address or another amount is refused; `completed` without a `payoutHash` goes to `manual_review` |

Order states: `created → awaiting_user_action → submitted → pending → completed`,
plus `expired`, `cancelled`, `failed`, `refund_pending`, `refunded`, `manual_review`.
A provider "completed" without a payout tx hash is never accepted as completed.

## API

| Method | Path | Auth |
|---|---|---|
| GET | `/api/exchange/assets` | none |
| POST | `/api/exchange/quotes` `{from,to,amount,destinationAddress?,refundAddress?}` | none, 15/min/IP |
| POST | `/api/exchange/orders` `{quoteId,destinationAddress,refundAddress?}` + `Idempotency-Key` | wallet signature, 20/h/wallet |
| GET | `/api/exchange/orders` | wallet |
| GET | `/api/exchange/orders/:id` | wallet (polls provider) |
| POST | `/api/exchange/orders/:id/submit` `{txHash}` | wallet |
| POST | `/api/exchange/orders/:id/cancel` | wallet, only before funds move |
| GET | `/api/exchange/providers/status` | admin |

Quotes are stored and expire after the provider's expiry or 10 minutes,
whichever comes first. A stale quote is refused (`409 quote_expired`).

## Configuration

| Env | Default | Meaning |
|---|---|---|
| `EXCHANGE_ENGINE_ENABLED` | unset (off) | `internal` = allowlisted wallets only, `true` = public |
| `EXCHANGE_INTERNAL_WALLETS` | none | Comma-separated wallet ids admitted in `internal` mode |
| `EXCHANGE_FEE_ENABLED` | unset (off) | `true` charges the CoinPay swap fee |
| `EXCHANGE_FEE_BPS_FREE` / `EXCHANGE_FEE_BPS_PAID` | 200 / 100 | Fee in basis points per tier (max 500) |
| `PLATFORM_FEE_WALLET_<ASSET>` | existing | Where the fee for that source asset is sent |
| `EXCHANGE_DISABLED_PROVIDERS` | none | e.g. `thorchain,changenow` |
| `EXCHANGE_DISABLED_ASSETS` | none | e.g. `DOGE,USDT_SOL` |
| `EXCHANGE_BLOCKED_COUNTRIES` | `CU,IR,KP,SY` | Replaces the default when set |
| `EXCHANGE_FIAT_APPROVED_JURISDICTIONS` | none | Fiat stays denied even when set: no fiat adapter exists |
| `THORNODE_URL` | `https://gateway.liquify.com/chain/thorchain_api` | ninerealms stopped resolving in 2026 |
| `THORCHAIN_AFFILIATE` / `THORCHAIN_AFFILIATE_BPS` | unset | Affiliate fee only when both are set (bps 1–100) |
| `CHANGENOW_API_KEY` | existing | ChangeNOW is skipped as `not_configured` without it |
| `NANSWAP_API_KEY` | unset | Nanswap is skipped as `not_configured` without it (estimates need no key, orders do) |

Country comes from `cf-ipcountry` only when `TRUST_VENDOR_IP_HEADERS=true`.
Unknown country is allowed for crypto and refused for fiat.

## Launch gate (not engineering)

Before `EXCHANGE_ENGINE_ENABLED=true` in production:

1. Written U.S./California analysis (DFAL licensing took effect 2026-07-01;
   FinCEN FIN-2013-G001) of this exact flow: CoinPay quotes, routes and earns
   any affiliate fee, and never takes custody.
2. A decision on the THORChain affiliate fee (it changes the revenue model
   counsel reviews).
3. Wallet support for `send_with_memo` (below), or ship ChangeNOW-only first.

Fiat (Coinbase / MoonPay on/off-ramp) remains Phase 2 and needs provider,
banking and legal approval on record first. P2P fiat is Phase 3, a separate
legal project.

## Not built yet (Phase 1 follow-ups)

- **Wallet execution of `send_with_memo`.** THORChain needs an OP_RETURN memo on
  UTXO chains and a `depositWithExpiry` router call on EVM. The web wallet's
  `prepare-tx` does plain sends only. Until it gains both, THORChain orders work
  from any external wallet that supports memos, not from the CoinPay wallet.
- Independent on-chain verification of the payout (amount and destination)
  rather than trusting THORNode / ChangeNOW's report.
- Background poller for open orders. Today, status advances when the order
  is read.
- LI.FI adapter for EVM same-chain and cross-chain routes.
- A CoinPay fee engine (deliberately not hard-coded before legal review).
- Wallet UI (SwapForm still calls the legacy `/api/swap/*` ChangeNOW routes),
  plus SDK, CLI and MCP surfaces.

## NEAR Intents beta

The router compares 1Click with other providers for ETH, SOL and native USDC on Ethereum, Solana, Base and Polygon. For an accepted near_intents quote supply both destinationAddress and refundAddress. Only simple transfers are supported. The wallet signs the send. The provider temporarily handles deposits and may collect fees. Never send to an expired quote.

The public estimator at /near calls POST /api/intents/quote. Example request body

```json
{"action":"preview","from":"ETH","to":"USDC_BASE","amount":"100"}
```

For hosted checkout use paymentId instead of to and amount. The payer reviews the preview, then requests action "deposit" with paymentId, from, refundAddress and maxAmountIn (decimal string from preview). Only use the returned amountIn and deposit on the indicated network before expiresAt (Unix milliseconds). Request action "status" with the same paymentId, from and deposit for provider progress. Keep the deposit reference for support. Never treat swap success as invoice settlement. Only fulfill against the existing CoinPay payment confirmation. If a transfer was sent, do not retry payment even if the page expires. Check both chains and the provider refund status first.

Requires public exchange mode for checkout. NEAR_INTENTS_JWT is an optional server credential to reduce 1Click pricing. No partner fee is requested. Existing wallet and merchant pricing is unchanged. Add near_intents to EXCHANGE_DISABLED_PROVIDERS to stop new routes. Existing wallet order polling continues. No migration required.

## Nanswap (NANO)

The web wallet holds NANO, but THORChain, ChangeNOW and NEAR Intents list no
XNO, so the Nanswap adapter is the only route into or out of it. It quotes NANO
against BTC, BCH, ETH, SOL, BNB, DOGE, ADA, POL and USDC/USDT on Ethereum,
Polygon, Solana and Base (USDC only on Base); every pair was checked live against
`get-limits` and `get-estimate` in both directions. XRP is left out because
Nanswap needs a destination tag that a plain `send` plan cannot carry.

Like ChangeNOW it is a deposit-address swap: the wallet sends the plan's amount
to `payinAddress`, and Nanswap pays the destination. Its orders take no refund
address, so a failed order (`error`) goes to `manual_review` and is refunded
through Nanswap support with the order id. Quotes say so in their warnings.

Set `NANSWAP_API_KEY` (from https://nanswap.com/API) to turn it on; add
`nanswap` to `EXCHANGE_DISABLED_PROVIDERS` to stop new routes. No migration
required: `provider` is free text.
