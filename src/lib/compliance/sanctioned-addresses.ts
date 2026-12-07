/**
 * OFAC SDN wallet-address screening.
 *
 * Every address CoinPay is asked to send money TO (escrow legs, a payment's
 * merchant leg, a payout recipient, a business payout wallet) is checked
 * against the "Digital Currency Address" entries on OFAC's SDN list. A match is
 * refused: moving funds to an SDN-listed address is a sanctions violation no
 * matter which chain it is on, so the check is chain-agnostic.
 *
 * Source of truth: a bundled snapshot (ofac-addresses.json, rebuilt by
 * `node scripts/update-ofac-addresses.mjs`) plus an in-process refresh at most
 * once every 24h from the same public per-chain mirror of OFAC's
 * sdn_advanced.xml. The refresh only ever ADDS to the bundled set and fails
 * open to the snapshot; it is disabled with OFAC_SCREEN_REFRESH=off.
 * OFAC_SCREEN=off disables screening entirely (kill switch, restart only).
 *
 * This is list screening, not KYT: it does not score source-of-funds or
 * exposure to mixers. It covers the legal floor at zero cost.
 */

import snapshot from './ofac-addresses.json';

const REFRESH_MS = 24 * 60 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 10_000;

/**
 * Case rules: EVM (0x…) and bech32 (bc1/ltc1/tb1…) addresses are
 * case-insensitive; base58 (legacy BTC, TRON, SOL, XMR…) are case-sensitive.
 * A "bitcoincash:" style URI prefix is dropped.
 */
export function normalizeAddress(address: string): string {
  let a = address.trim();
  const colon = a.indexOf(':');
  if (colon > 0 && !a.startsWith('0x')) a = a.slice(colon + 1);
  if (/^0x[0-9a-fA-F]+$/.test(a) || /^(bc1|tb1|ltc1|bcrt1)/i.test(a)) {
    return a.toLowerCase();
  }
  return a;
}

function buildSet(chains: Record<string, string[]>): Set<string> {
  const set = new Set<string>();
  for (const list of Object.values(chains)) {
    for (const a of list) set.add(normalizeAddress(a));
  }
  return set;
}

let sanctioned = buildSet((snapshot as { chains: Record<string, string[]> }).chains);
let lastRefresh = 0;
let refreshing: Promise<void> | null = null;

export function sanctionedAddressCount(): number {
  return sanctioned.size;
}

async function refresh(fetchImpl: typeof fetch): Promise<void> {
  const base = (snapshot as { source: string }).source;
  const chains = Object.keys((snapshot as { chains: Record<string, string[]> }).chains);
  const fresh: Record<string, string[]> = {};
  await Promise.all(
    chains.map(async (c) => {
      const res = await fetchImpl(`${base}sanctioned_addresses_${c}.json`, {
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const list = (await res.json()) as unknown;
      if (Array.isArray(list)) fresh[c] = list.map(String);
    })
  );
  const next = buildSet(fresh);
  if (next.size === 0) return;
  // Additive only: a broken or truncated fetch can never un-list an address.
  for (const a of sanctioned) next.add(a);
  sanctioned = next;
}

/** Kick off a background refresh if the list is older than 24h. Never throws. */
export function maybeRefreshSanctionedAddresses(fetchImpl: typeof fetch = fetch): void {
  if (process.env.OFAC_SCREEN_REFRESH === 'off') return;
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
  if (refreshing || Date.now() - lastRefresh < REFRESH_MS) return;
  lastRefresh = Date.now();
  refreshing = refresh(fetchImpl)
    .catch((err) => {
      console.warn('[ofac] sanctioned address refresh failed, using snapshot:', err?.message ?? err);
    })
    .finally(() => {
      refreshing = null;
    });
}

/** True when the address is on the OFAC SDN list (any chain). */
export function isSanctionedAddress(address: string | null | undefined): boolean {
  if (!address || process.env.OFAC_SCREEN === 'off') return false;
  maybeRefreshSanctionedAddresses();
  return sanctioned.has(normalizeAddress(address));
}

/** Error text shared by every refusal so callers and logs stay consistent. */
export const SANCTIONED_ADDRESS_ERROR =
  'This address is on the OFAC sanctions list (SDN) and cannot receive funds through CoinPay';
export const SANCTIONED_ADDRESS_CODE = 'ADDRESS_SANCTIONED';

/** Test hook: replace the live set. */
export function __setSanctionedForTests(addresses: string[]): void {
  sanctioned = buildSet({ test: addresses });
}
