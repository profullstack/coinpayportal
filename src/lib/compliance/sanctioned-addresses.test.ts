import { describe, it, expect } from 'vitest';
import snapshot from './ofac-addresses.json';
import {
  isSanctionedAddress,
  normalizeAddress,
  sanctionedAddressCount,
} from './sanctioned-addresses';
import { validateWalletAddress } from '../wallets/validate-address';

const chains = (snapshot as { chains: Record<string, string[]> }).chains;
const eth = chains.ETH[0];
const btc = chains.XBT.find((a) => a.startsWith('bc1')) ?? chains.XBT[0];
const trx = chains.TRX?.[0];

describe('OFAC SDN address screening', () => {
  it('loads the bundled snapshot', () => {
    expect(sanctionedAddressCount()).toBeGreaterThan(500);
  });

  it('flags a listed EVM address in any case', () => {
    expect(isSanctionedAddress(eth)).toBe(true);
    expect(isSanctionedAddress(eth.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(isSanctionedAddress(`  ${eth}  `)).toBe(true);
  });

  it('flags listed BTC and TRON addresses', () => {
    expect(isSanctionedAddress(btc)).toBe(true);
    if (trx) expect(isSanctionedAddress(trx)).toBe(true);
  });

  it('keeps base58 case-sensitive', () => {
    if (trx) expect(normalizeAddress(trx.toLowerCase())).not.toBe(normalizeAddress(trx));
  });

  it('passes clean addresses and empty input', () => {
    expect(isSanctionedAddress('0x0000000000000000000000000000000000000001')).toBe(false);
    expect(isSanctionedAddress('')).toBe(false);
    expect(isSanctionedAddress(undefined)).toBe(false);
  });

  it('honours the OFAC_SCREEN=off kill switch', () => {
    process.env.OFAC_SCREEN = 'off';
    try {
      expect(isSanctionedAddress(eth)).toBe(false);
    } finally {
      delete process.env.OFAC_SCREEN;
    }
  });

  it('refuses a sanctioned payout wallet in the shared validator', () => {
    const r = validateWalletAddress(eth, 'ETH');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/OFAC/);
  });
});
