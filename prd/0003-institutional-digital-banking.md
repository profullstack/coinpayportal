---
openprd: "0.3"
id: "0003"
title: Add white-label digital banking for institutions and crypto holders
status: Draft
authors:
  - Codex
repo: profullstack/coinpayportal
created: "2026-12-04"
updated: "2026-12-04"
discussion: null
implementation: null
tags: [coinpay, digital-banking, credit-unions, crypto, simplefin, postgresql]
supersedes: null
superseded-by: null
---

## Problem

Credit unions and community banks need a branded portal that can sit over their existing core. Crypto holders and treasury teams need to see what they hold on each network without handing over signing keys. An institution should be able to evaluate the software with a harmless export before buying a connector or giving anyone access to member records.

## Goals

Let a buyer run a working read-only backend, see its data contract and try two fictional member experiences. For the first paid pilot, deliver one institution-branded portal backed by one approved core feed and an optional watch-only wallet feed. Keep the core authoritative for posted deposit balances and history. Preserve ownership and portability of the data.

## Non-Goals

The starter has no production member access, banking license, deposit product, insurance claim, ACH origination, fiat exchange, crypto custody or signing. It cannot replace a core ledger. Native apps, bill pay, cards, lending and partner-operated payment rails require separate diligence and delivery. The existing merchant transfer product at `/banking` keeps its existing behavior.

## Users

| User | Task |
| --- | --- |
| Head of digital at a community bank or CU | Evaluate a branded portal without a core migration and decide whether to sponsor a pilot |
| Core integration lead | Map one approved export to the published schema, verify timestamps and reconcile amounts |
| Member or individual holder | See account activity and optional wallet positions in native units with clear data provenance |
| Treasury operator | Review watch-only holdings by chain without a signing key or a misleading combined total |

## Requirements

- R1 [P0] **Developer preview.** MIT-licensed, dependency-free local HTTP reader for one member export, with a stable versioned response. A clean Node 24 checkout serves the provided export. Missing or invalid tokens yield 401. Mutations yield 405. References and decimals validate before serving.
- R2 [P0] **Developer preview.** Branded public examples, product page, homepage discovery and a pilot contact. Two fictional brands show different account mixes. Every balance has an asset, wallet network and timestamp where applicable. Public demos never read private exports.
- R3 [P0] **First pilot.** Institution-specific brand, domain, deposit/account entitlements, OIDC or passkeys through the institution's identity provider and a staff support role. A second synthetic institution and a joint-account fixture exercise member, delegate and revocation rules. Unauthorized reads across members or institutions return no data. Support access is time-limited and logged.
- R4 [P0] **First pilot.** Core connector through a documented provider API or encrypted institution export. Store normalized history in self-hosted PostgreSQL. Record source identity, effective time and last successful sync per source. Duplicate data is idempotent. Source outage preserves the last good snapshot with a stale warning. Corrections remain traceable.
- R5 [P0] **First pilot.** Optional consent-based SimpleFIN aggregation and a watch-only adapter for a selected chain. Verify SimpleFIN compatibility per offered financial account type before acceptance. Test balance/history retrieval and revocation. SimpleFIN is read-only. The wallet adapter accepts public addresses only, tracks confirmations and handles reorganizations. Unavailable data is never rendered as zero.
- R6 [P0] **First pilot.** Mobile-first PWA and REST API. Mirror authorized reads in CoinPay CLI and MCP. Proposed `coinpay institution overview` and `institution_get_overview` reuse the same tenant, subject and consent checks as the portal. No signing or transfer methods.
- R7 [P1] **Expansion.** Official statements, alerts and staff reconciliation. Documents carry issuer and source. An activity report cannot be labeled a bank statement. Staff can trace and reconcile a discrepancy without editing a source balance.
- R8 [P2] **Separate release.** Payment initiation via a contracted institution or rail partner. Define responsibility, approvals, webhook verification, idempotency, reconciliation, reversals and dispute handling. Pass partner acceptance and operational review before enabling money movement.

## UX Notes

The public page shows two fictional brands. Position cards separate institution deposits from watch-only wallets. Activity carries the position's native asset. A USD stablecoin stays distinct from a USD deposit. The pilot must disclose source and freshness per position, label unavailable data, respect joint-owner grants and separate staff actions from member access. No SimpleFIN token, wallet seed or institution credential belongs in the demo.

## Tech Stack

The preview uses the existing Next.js application, a TypeScript read model and a small standalone Node server. See the [evaluation guide](../scripts/digital-banking/README.md). Reuse the [SimpleFIN adapter](../src/lib/finances/simplefin.ts), [financial reporting](../docs/FINANCES-REPORTS.md) and existing CLI and MCP authentication where appropriate. The authenticated pilot should use self-hosted PostgreSQL with tenant-scoped policies, a separately keyed credential vault, immutable audit history, backup/restore drills and a documented deletion/export workflow. Choose one institution and one core interface after access is confirmed. Keep live adapters out of the demo process.

## Monetization

Free MIT self-hosting includes the read model, example portal and local evaluation server. Proposed paid services are fixed-scope core integration, branded deployment and recurring managed hosting and support. Sell a read-only design-partner pilot to the first institution that can provide a de-identified export, a technical sponsor and a budget. Quote after mapping that feed and agreeing on acceptance tests. No payment volume or custody fee is assumed.

## Success Metrics

A developer can run the synthetic example within ten minutes. A design partner can reconcile all in-scope balances against its agreed source snapshot and identify the source of every discrepancy. Pilot exit requires complete isolation and revocation tests, accessible core flows, a restore drill and written acceptance by the institution. Commercial validation is one paid pilot and a decision on recurring support before building a second proprietary connector.

## Risks & Open Questions

Who owns core access and connector licensing? Which member grants are safe to import? Who responds to outages and deletion requests? Before live data, agree on data residency, subprocessors, retention, recovery, independent security review, incident notifications and each party's responsibilities. Public wallet addresses linked to members are sensitive. Wallet display must never imply deposit insurance or a CoinPay guarantee.

Product references include the [public digital banking feature set at Tech CU](https://www.techcu.com/Digital-Banking), [Alkami's credit union platform](https://www.alkami.com/credit-unions/) and the [SimpleFIN protocol](https://www.simplefin.org/protocol.html). These describe the category and data interfaces. No commercial affiliation or provider certification is claimed.
