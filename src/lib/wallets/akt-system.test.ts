import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { deriveSystemPaymentAddress } from './system-wallet';

// Published BIP39 test vector — a fixture, not a real key.
const ETH_SEED = 'abandon '.repeat(11) + 'about';

describe('AKT system addresses reuse the ETH system seed', () => {
  beforeEach(() => { process.env.SYSTEM_MNEMONIC_ETH = ETH_SEED; delete process.env.SYSTEM_MNEMONIC_AKT; });
  afterEach(() => { delete process.env.SYSTEM_MNEMONIC_ETH; delete process.env.SYSTEM_MNEMONIC_AKT; });

  it('derives a valid akash1 address from the ETH seed, distinct from the ETH address', async () => {
    const akt = await deriveSystemPaymentAddress('AKT', 0);
    expect(akt.address).toMatch(/^akash1[02-9ac-hj-np-z]{38}$/);
    expect(akt.derivationPath).toBe("m/44'/118'/0'/0/0");
    const eth = await deriveSystemPaymentAddress('ETH', 0);
    expect(akt.address).not.toBe(eth.address);
    expect((await deriveSystemPaymentAddress('AKT', 0)).address).toBe(akt.address);
    expect((await deriveSystemPaymentAddress('AKT', 1)).address).not.toBe(akt.address);
  });

  it('a dedicated SYSTEM_MNEMONIC_AKT wins when set', async () => {
    const shared = (await deriveSystemPaymentAddress('AKT', 0)).address;
    process.env.SYSTEM_MNEMONIC_AKT = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    expect((await deriveSystemPaymentAddress('AKT', 0)).address).not.toBe(shared);
  });
});
