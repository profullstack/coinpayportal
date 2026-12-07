#!/usr/bin/env node
// Rebuilds src/lib/compliance/ofac-addresses.json from the OFAC SDN list
// "Digital Currency Address" entries, as published per chain by
// github.com/0xB10C/ofac-sanctioned-digital-currency-addresses (daily, from
// OFAC's own sdn_advanced.xml). Run: node scripts/update-ofac-addresses.mjs
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE =
  'https://raw.githubusercontent.com/0xB10C/ofac-sanctioned-digital-currency-addresses/lists';
const CHAINS = ['XBT', 'ETH', 'USDT', 'USDC', 'TRX', 'LTC', 'BCH', 'XMR', 'SOL', 'ARB', 'BSC', 'ETC', 'XRP', 'DASH', 'ZEC', 'BSV', 'BTG', 'XVG'];

const out = {};
for (const c of CHAINS) {
  const res = await fetch(`${BASE}/sanctioned_addresses_${c}.json`);
  if (res.status === 404) continue;
  if (!res.ok) throw new Error(`${c}: HTTP ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error(`${c}: not an array`);
  if (list.length) out[c] = [...new Set(list.map(String))].sort();
}
const total = Object.values(out).reduce((n, l) => n + l.length, 0);
if (total < 100) throw new Error(`only ${total} addresses; refusing to write a truncated list`);
const file = fileURLToPath(new URL('../src/lib/compliance/ofac-addresses.json', import.meta.url));
writeFileSync(
  file,
  JSON.stringify({ source: `${BASE}/`, fetched_at: new Date().toISOString(), total, chains: out }, null, 1) + '\n',
);
console.log(`wrote ${total} addresses across ${Object.keys(out).length} chains`);
