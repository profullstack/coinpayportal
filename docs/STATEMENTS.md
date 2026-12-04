# Statement library

Each PDF in the library has a source. A manual import has the label **Imported bank statement — user supplied**. A PDF downloaded by the statement worker has the label **Bank statement retrieved through Plaid**. CoinPay reports are generated from ledger data. A linked statement does not automatically add postings to the ledger.

## Automatic issuer PDFs and financial analysis

In Finances, link a bank with Plaid and approve **Enable statement downloads** on that specific connection. Statements consent is separate from transaction or liability access. CoinPay stores the provider credential through the existing vault. The app never requests a card number, CVV or banking password. SimpleFIN remains available for supported balances and transactions.

The first consent requests up to two years of available PDFs for supported US deposit accounts, including eligible Wells Fargo accounts. Issuer month identifies each file. Use the PDF for exact billing cycle dates. Credit card and unsupported issuer PDFs can use the existing local fetch/assist or manual import. Institution support, access, and limits are set by [Plaid](https://plaid.com/docs/statements/). Both initial extraction and subsequent refreshes can be billable.

Apply the included database migration, configure the Plaid Statements product and Link redirect in the production account, enable the existing vault and private document storage, and set `FINANCES_PLAID_STATEMENTS_ENABLED=true`. Ensure the Finances worker tick runs regularly. A tick claims one due feed and backfills up to three documents. It checks the provider list daily and requests new extraction windows roughly monthly. Failed or ambiguous billed refreshes pause new billing pending operator review. Inspect Plaid's request logs, reconcile the reserved date range, and only then clear the feed's `refresh_uncertain` flag. Stop downloads to cancel future collection. Existing files remain available until deleted. Disconnecting the Item also revokes the provider connection.

From the statement library, select up to 12 documents for analysis. CoinPay uses Poppler on the CoinPay host to read labeled summary amounts on the first four pages. Scans and unsupported layouts may produce no figures. Review the anonymous account and statement numbers, dates, currency, page references and amounts, then authorize a paid request with a c0mpute inference key. Only the previewed figures and analysis instructions go to the first-party house lane. Original documents, account IDs, institution names, transaction memos and the Plaid credential stay in CoinPay. A missing lane receipt is an error. Hosted environments must allow sufficient time for extraction and inference and avoid logging sensitive headers or bodies.

## Import

`POST /api/finances/statements` (multipart) or

```bash
coinpay finances statements import ./bank-august.pdf --account acct_123 --period 2026-08 --timezone America/Los_Angeles
coinpay finances statements import ./card-cycle.pdf --account acct_456 --from 2026-08-14 --to 2026-09-14 --institution "Example Bank"
```

Fields: `file`, `accountId` (must be owned), `period` or `from`+`to` (`to`
exclusive, so an issuer cycle that is not a calendar month is supported),
optional `timezone`, `institutionLabel`, `cycle` (`monthly` / `quarterly` /
`custom`), `notes`.

Before anything is stored the file is inspected:

- size at most 25 MiB (`FINANCES_STATEMENT_MAX_BYTES` can lower it);
- `%PDF-` header and a trailer;
- not encrypted — a password-protected PDF is refused with an explanation;
  CoinPay never asks for the bank password;
- no active content. Raw bytes and every Flate-compressed stream are scanned
  for JavaScript, launch/open actions, embedded files, XFA forms, remote
  go-to and form-submission actions. Any of these refuses the file with the
  reason.

A file that fails inspection is not stored at all; there is no downloadable
quarantined state. A file that passes is recorded `scan_state = clean`.

Duplicate handling is per merchant: identical bytes already associated with
the same account and period return the existing record; identical bytes for
a different account or period create a separate record and say
`duplicateOf`. A matching hash proves the bytes are the same, not that the
bank issued them.

## Fetching from the banks

The same fetcher also reaches the tax agencies (`ftb`, `irs`,
`irs-business`) with no linked bank; their notices, letters and transcripts
go to the document library, under a strict attempt throttle. See
[TAX-DOCUMENTS.md](./TAX-DOCUMENTS.md).

Brokerages work the same way with no linked account. `webull` starts at
Webull's E-Documents page (`https://www.webull.com/edocs`) and collects in a
`documents` mode: monthly statements and trade confirmations go to the
document library as category `statement` (period = month, or the day for a
confirmation), 1099 / 1042-S / 5498 forms as category `tax`, type `form`,
with their tax year. No visit throttle; a Webull account linked through
SimpleFIN keeps the ordinary bank path.

```bash
coinpay finances statements login webull     # sign in once, close the window on E-Documents
coinpay finances statements fetch webull
coinpay finances statements cloud connect webull && coinpay finances statements cloud schedule webull weekly
```

SimpleFIN supplies balances and transactions, never the PDFs: the protocol
has no document endpoint and the Bridge keeps none. So the CLI downloads them
from each bank itself, **on the merchant's own machine**, and imports each one
through the endpoint above:

```bash
coinpay finances statements banks            # linked banks: signed in here? last fetch?
coinpay finances statements login chase      # once per bank, in a window
coinpay finances statements fetch            # every new statement, every signed-in bank
coinpay finances statements fetch citi --since 2026-01 --headed
coinpay finances statements assist dcu       # a window; every PDF you download is imported
coinpay finances statements coverage         # which account-months have a statement
coinpay finances statements runs|local|retry
```

- **Sessions stay local.** Each bank gets its own Chrome profile under
  `~/.coinpay/statements/profiles/<bank>` (`COINPAY_STATEMENTS_DIR` moves it),
  signed in by a person in a real window. CoinPay never asks for or receives a
  bank password, cookie or page. While the login window is open, go on to the
  page that lists statements before closing it: that page is where `fetch`
  starts from then on, so a bank with no built-in entry works the same way.
- **What fetch clicks.** Headless by default. It follows the page's
  "Statements" link when the list is not there yet, and clicks each control in
  a dated row that reads like a download (`Download`, `PDF`, `View statement`,
  a `.pdf` link), pressing a dialog's `Download` button when a click opens one.
  Preference, paperless and tax-form links are left alone.
- **Filing.** The account is the one whose last four digits appear in the row
  or file name (or the bank's only account); the period is the cycle the row
  prints, imported as `--from/--to` with `cycle=custom`, else the closing
  month. A copy of every file stays in `~/.coinpay/statements/files`; one that
  cannot be placed is kept there and reported as unmatched (`statements
  local`, then import it by hand or `statements retry`). A row already
  fetched is never clicked again, and identical bytes are never imported twice.
- **Runs are reported.** After each bank, the CLI posts counts only to
  `POST /api/finances/statements/fetch-runs` (`ok`, `login_needed`,
  `no_statements`, `error`; no URL or content). `GET
  /api/finances/statements/coverage?months=12` combines those with the library:
  per account, each month is `have`, `missing` or `open` (the current month),
  by the month the statement closed in. The PWA shows both on
  `/finances/statements`.
- **Unattended.** `fetch` exits `3` when any bank needs a sign-in or showed no
  statements, so a weekly cron entry can tell you:
  `30 7 * * 1 coinpay finances statements fetch`.
- **Agents.** `coinpay mcp` serves the same over MCP (stdio):
  `statements_coverage`, `statements_fetch_runs`, `statements_banks`,
  `statements_list`, `statements_fetch` (runs a fetch on this machine) and
  `finance_accounts`. `claude mcp add coinpay -- coinpay mcp`.

Bank pages change without notice; nothing here depends on one bank's markup,
and when the finder sees no statements it says so rather than guessing.
`statements assist` is the fallback. Requires Node 22+ and a Chrome or
Chromium (`CHROME_PATH`).

## CoinPay cloud fetching

The same fetching, run by CoinPay instead of your computer: sign in to a bank
once and its statements arrive every week. **Professional plan; free for
CoinPay admins.** The local fetcher above stays free.

```bash
coinpay login                                    # OAuth 2.1 in your browser (see below)
coinpay finances statements cloud                # which banks are connected, last fetch
coinpay finances statements cloud connect chase  # opens CoinPay's cloud browser in yours
coinpay finances statements cloud fetch --wait   # fetch now; weekly happens on its own
coinpay finances statements cloud schedule chase off
coinpay finances statements cloud forget chase
```

**How the bank connection is kept, and how that compares.** SimpleFIN Bridge
stores no bank credentials itself: it hands every connection to MX, an
aggregator, and gives apps only an access URL. Plaid keeps an access token per
connection (an OAuth token at banks like Chase). CoinPay does what those
aggregators do, without one in between:

1. *Connect* opens the bank in a headless Chromium on CoinPay's server and
   streams it to `/finances/statements/connect/:id` (JPEG frames over SSE;
   your clicks and keystrokes go back as input events). You sign in there,
   MFA included, so the bank sees CoinPay's server as the device it trusts.
   Finish on the page that lists statements and press **Save**.
2. CoinPay keeps what the bank issued: every cookie (httpOnly included) and
   that site's localStorage. **Never the password**, which only ever passes
   through the page. The state is sealed with AES-256-GCM under a key used
   for nothing else (`FINANCES_BANK_SESSION_KEY`, or HKDF over
   `ENCRYPTION_KEY` labelled `coinpay-bank-sessions-v1`), bound to the
   merchant and bank as associated data, then stored on the files volume
   (sealed again with the document key). `finance_bank_sessions` holds only
   the index: bank, start page, object key, state, schedule.
3. Each fetch restores that state into a fresh browser, runs the same finder
   as the CLI, imports every new PDF with its account and period, records a
   fetch run (`client: coinpay-cloud`), and saves the cookies again, since
   banks rotate them. When the bank asks for a password again the bank is
   marked **needs sign-in** and the PWA offers Reconnect.
4. **Forget** deletes the sealed session, closes the bank's browser and deletes its profile at once. Imported statements stay.

**The fence.** A browser people can drive on CoinPay's server would otherwise
be a way into its private network. Every request from every tab, popup, frame
and worker is paused through the DevTools Fetch domain and allowed only for
https to a host with a dot that resolves to public addresses: no loopback,
RFC 1918, link-local or metadata (169.254.169.254), CGNAT, IPv6 ULA, and no
dotless Compose service names. A DNS-rebinding host could still flip between
that check and Chrome's own lookup; that window is the remaining risk.

**Keep-alive, one browser per bank.** A bank ends a web session after some
minutes without activity, and restoring its cookies into a fresh browser does
not hold the session: on the first real connections Chase, Alliant and
American Express all ended within the hour (Amex nine minutes after a touch
that found it alive), because banks tie a session to more than cookies. So
each connected bank keeps the very browser it was signed in with
(`bank-browsers.ts`): the sign-in streams it, keep-alive refreshes the
statements page inside it every `FINANCES_BANK_KEEPALIVE_MINUTES` (default 10,
min 3, 20% jitter), and fetches run inside it, one job at a time per bank.
Its Chrome profile lives on the files volume
(`FINANCES_FILES_DIR/bank-profiles/<merchant>/<bank>`) with session restore
on, so a deploy that restarts the container reopens the same signed-in
profile; the sealed cookie copy is put back on every fresh launch too.
**At rest that profile is protected only by Chrome's own (weak) Linux cookie
encryption**, a deliberate trade for surviving deploys. At most
`FINANCES_BANK_BROWSERS_MAX` (default 8) run at once; past that the least
recently used idle one is closed (profile and sealed copy kept). When a bank
ends the session anyway (a password page, or a bounce to its sign-in URL) it
becomes "needs sign-in", its browser is closed (profile kept, so the bank
still knows the device), and the merchant is emailed once. Tax sources are
never kept alive (their visit budget applies) and use a throwaway browser.
`PATCH .../banks/:key {keepalive: false}` turns it off for one bank;
`FINANCES_BANK_KEEPALIVE_ENABLED=false` for the server.

**Limits.** At most `FINANCES_CLOUD_BROWSER_MAX` (default 2) Chromes at once;
a fetch that finds the server busy waits two minutes. A sign-in session closes
after 10 minutes without input, or 30 in all. Up to 12 new statements per bank
per run; the rest come next time. `FINANCES_CLOUD_STATEMENTS_ENABLED=false`
turns the feature off.

Routes (all scoped to the books' owner, writes need `finance.write`):

| Route | |
| --- | --- |
| `GET /api/finances/statements/cloud` | `{access, banks}`: entitlement and each bank's cloud state |
| `POST /api/finances/statements/cloud/connect` | `{institutionKey, url?}` → `{live, viewerUrl}` |
| `GET /api/finances/statements/cloud/live/:id` | sign-in status (the CLI polls it) |
| `GET /api/finances/statements/cloud/live/:id/stream` | SSE `frame` and `status` events |
| `POST /api/finances/statements/cloud/live/:id/input` | one click, scroll, key, text or navigation |
| `POST /api/finances/statements/cloud/live/:id/save` | keep the session, queue the first fetch |
| `DELETE /api/finances/statements/cloud/live/:id` | close without saving |
| `POST /api/finances/statements/cloud/fetch` | `{institutionKey?}` → queued `statement_fetch` jobs |
| `PATCH /api/finances/statements/cloud/banks/:key` | `{schedule: weekly \| off}` |
| `DELETE /api/finances/statements/cloud/banks/:key` | forget the saved session |

MCP: `statements_cloud_status` and `statements_cloud_fetch` beside the local
tools in `coinpay mcp`.

### Signing in from the CLI: OAuth 2.1

`coinpay login` is authorization code + PKCE with a loopback redirect, as a
public client (`coinpay-cli`, no secret). It listens on `127.0.0.1` at a free
port (the server accepts any port on a registered loopback redirect, RFC 8252
section 7.3), opens your browser at `/api/oauth/authorize` with an S256
challenge and a random state, and exchanges the code with its verifier. The
access token lasts an hour and carries the `merchant` scope, which is what lets
it act as you on the merchant API; a token issued to a third-party app without
that scope opens nothing. The refresh token is single-use: every command
rotates it when the access token is within a minute of expiring. Over SSH,
where your browser cannot reach that machine's loopback, `coinpay login
--device` is the device flow it always was.

## Storage

Bytes go to the private volume (`FINANCES_FILES_DIR`, `/mnt/files/finances`
on Railway) encrypted with AES-256-GCM under a documents-only key
(`FINANCES_DOCUMENTS_KEY`, or HKDF over `ENCRYPTION_KEY`). Object keys are
`statements/<merchant>/<uuid>`, so no path can be built for another
tenant's file. Writes are staged and renamed; the plaintext SHA-256 is
recorded and verified on every download. Every replica that serves
downloads must mount the same volume.

## Download

`GET /api/finances/statements/:id/download` answers the original bytes as
an attachment with `Cache-Control: no-store`, `nosniff` and a sandboxing
CSP. Ownership is rechecked on every request. There are no public or
durable bearer links, and the PWA never embeds the PDF inline.

```bash
coinpay finances statements download stmt_123 --output ./original.pdf
```

## Reconciliation

A statement can be checked against one **immutable report revision** that
covers the same account, period and currency:

```text
expected closing = entered opening + sum(posted signed transaction amounts)
difference       = entered closing - expected closing
```

```bash
coinpay finances statements reconcile stmt_123 --report report_123 --opening 1200.00 --closing 1450.25 --currency USD
coinpay finances statements reconcile stmt_456 --report report_456 --opening 812.10 --closing 903.55 --currency USD --liability-positive --acknowledge
```

All arithmetic is exact decimal. The values as typed are stored alongside
the normalised ones. `--liability-positive` (`signConvention:
"liability_positive"`) is for credit-card statements that print what is
owed as a positive number; the ledger stores liabilities negative, so the
entered balances are negated before comparison.

Outcomes: `matched` (zero difference), `user_reconciled` (zero difference
plus `--acknowledge`), `mismatch`, `unavailable` (evidence missing). None of
these is `bank_verified`; the check confirms the arithmetic against the
frozen dataset, not that every transaction identity was compared. A new
report revision or a deleted statement invalidates the result; the report's
`reconciliation_status` moves with it. The CLI exits `3` on a mismatch.

## Deletion

`DELETE /api/finances/statements/:id` (CLI: `statements delete <id> --yes`)
removes the stored bytes and retires the metadata. Reconciliation evidence
built on it becomes `unavailable`. Synced transactions are untouched.

This is distinct from disconnecting a provider (credential removed, history
kept) and from deleting a connection (accounts, transactions, statements and
reconciliations under it are removed after an explicit confirmation that
lists them). Deleted files leave the live volume immediately; backups
follow the deployment's retention window.

## Audit

Imports, downloads, reconciliations and deletions are recorded in
`finance_audit_events` with ids, byte counts and states only — never
balances, descriptions or file names.
