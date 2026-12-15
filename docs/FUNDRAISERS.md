# Fundraisers

GoFundMe-style campaigns at `https://coinpayportal.com/fund`. An organizer starts a campaign on one of
their businesses; donors give any coin that business has a wallet for, or PayPal, through hosted
checkout. Money settles to the organizer's wallets like any CoinPay payment (standard platform fee).

## Pages

| Path | Who | What |
| --- | --- | --- |
| `/fund` | anyone | Browse active campaigns, filter by category |
| `/fund/<slug>` | anyone | Story, goal, progress, donor wall, updates, donate box, share links |
| `/fund/new` | signed in | Create a campaign (pick the receiving business) |
| `/fund/mine` | signed in | Your campaigns |
| `/fund/<slug>/manage` | organizer | Edit, pause/close, post updates, donor list + CSV |

`/fund/<slug>` is exempt from the cloud gate (`PAYER_PATHS`) so donors on VPNs and link-preview bots
are not charged a 402.

## API

| Method | Path | Auth |
| --- | --- | --- |
| GET | `/api/fundraisers` (`?category`, `?q`, `?limit`, `?offset`; `?mine=1` with auth) | public |
| POST | `/api/fundraisers` `{business_id, title, goal_usd, story?, summary?, beneficiary?, category?, image_url?, ends_at?, slug?}` | session token or business key |
| GET | `/api/fundraisers/:slug` (`?thanks=cs_...` credits that session now) | public |
| PATCH | `/api/fundraisers/:slug` fields and/or `status` active, paused, closed | organizer (admin: `removed`) |
| POST | `/api/fundraisers/:slug/donate` `{amount, donor_email, donor_name?, message?, is_anonymous?}` -> `{checkout_url}` | public, 20/10 min per IP |
| GET/POST | `/api/fundraisers/:slug/updates` | GET public, POST organizer |
| GET | `/api/fundraisers/:slug/donations` (`?status`, `?format=csv`) | organizer |

Organizer = the campaign's merchant, a teammate with `business.update` on its business, or that
business's API key.

## How a donation is counted

1. `donate` writes a pending `fundraiser_donations` row and a `checkout_sessions` row on the campaign's
   business with `metadata.type = 'fundraiser_donation'`, `property = fund/<slug>`.
2. When the session is paid, `markCheckoutSessionPaidFromWebhook` (lib/checkout/settle.ts) calls
   `creditFundraiserFromCheckoutSession`, which runs the SQL function `fundraiser_credit_donation`:
   one transaction, flips the donation pending -> paid at most once and adds the session amount to
   `fundraisers.raised_usd`. It refuses a session that is not paid, not USD, or not on the campaign's
   business.
3. The success redirect (`/fund/<slug>?thanks=cs_...`) calls the same function, so the total is right
   even if the webhook is late.

The organizer also gets the normal payment webhooks; `data.property` is `fund/<slug>`.

## Moderation

Owners can pause or close. Only an admin (`merchants.is_admin`) can set or lift `removed`, which hides
the campaign everywhere. Each page has a "Report this fundraiser" mail link to support.

## SDK / CLI / MCP

`@profullstack/coinpay` 0.33.0: `coinpay fund list|get|create|edit|pause|resume|close|update|donations|donate`,
SDK functions in `src/fundraisers.js`, MCP tools `fundraiser_*`.

Migration: `supabase/migrations/20261215120000_fundraisers.sql` (apply by psql on dev2).
