# CoinPay Digital Banking starter

Run an original, white-label account overview on your own machine. The starter accepts a single member snapshot exported by an institution or treasury and exposes it as read-only JSON. The [product proposal](../../prd/0003-institutional-digital-banking.md) defines the path to multiple institutions and real member sessions.

## Run in two terminals

Use Node.js 24 or later. The standalone server has no package dependencies. From the CoinPay repository root, run the following in terminal one. The temporary token file gives both terminals the same random bearer token.

```bash
umask 077
workdir="$(mktemp -d)"
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$workdir/token"
printf 'Token file for terminal two: %s\n' "$workdir/token"
COINPAY_SNAPSHOT_TOKEN="$(cat "$workdir/token")" node scripts/digital-banking/server.mjs scripts/digital-banking/example.json
```

In terminal two, substitute the printed path and request the overview.

```bash
read -r -p 'Token file path: ' token_file
curl --fail --silent --show-error \
  -H "Authorization: Bearer $(cat "$token_file")" \
  http://127.0.0.1:8094/v1/member/overview
```

Stop the server with Ctrl-C and remove the temporary token file. Set `PORT` to change the port. Use the included [example.json](./example.json) or substitute an approved, de-identified export. Keep exports and tokens outside Git. Restart to load a new export.

## Snapshot contract v1

| Field | Meaning |
| --- | --- |
| `version`, `institution`, `asOf` | Schema version 1, display brand, UTC snapshot time with whole seconds |
| `positions[].id`, `label`, `kind` | Unique opaque local ID, display label, and either `deposit` or `wallet` |
| `asset`, `network`, `balance` on a position | Asset symbol, explicit chain for a wallet or null for a deposit, exact decimal balance as a string |
| `activity[].positionId`, `description`, `date`, `change` | Reference to a listed position, display description, UTC timestamp and signed decimal change in that position's asset |

The parser rejects unknown fields, duplicate positions, missing references and events later than the snapshot. Empty positions and activity are valid. Examples should use fictional labels. Never include credentials, private keys, seed phrases or identifying descriptions. Only positions in the same asset and network are comparable. No market valuation or insurance status is inferred.

## Boundaries

- The operator selects one file on startup. The server binds only to loopback, has one bearer-protected GET endpoint and sends `Cache-Control: no-store`. It has no facility for choosing another member, uploading an export, syncing a chain or executing a payment.
- The public Next.js examples at `/api/demo/digital-banking/credit-union` and `/api/demo/digital-banking/crypto` are separate and always return fictional data. Their handlers cannot access the local server or an export.
- Keep the standalone server local for evaluation. A shared deployment needs institution-scoped identity, consent, revocation, isolation, auditing and operational controls. A bearer token for one snapshot is insufficient for that deployment.
- The pilot design keeps each institution's core authoritative for deposits. Watch-only balances remain a separate class. Existing CoinPay products have their own [custody models](../../src/app/custody/page.tsx).
- Test the actual server with `node --test scripts/digital-banking/server.test.mjs`. The surrounding application uses its normal pnpm workflow. The repository's [MIT license](../../LICENSE) applies.
