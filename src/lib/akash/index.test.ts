import { describe, expect, it } from 'vitest';
import { deriveKeyForChain } from '../web-wallet/keys';
import { validateAddress, validateDerivationPath, buildDerivationPath } from '../web-wallet/identity';
import { signTransaction } from '../web-wallet/signing';
import { preparedTxPaysRecipient } from '../wallet-sdk/verify-prepared';
import { AKASH_CHAIN_ID, akashSignedTxMatches, akashTxProblem, isValidAkashAddress, parseAkt, readAkashTransfer, uaktToAkt, type AkashUnsignedTx } from './index';

// The published BIP39 test phrase. Expected bytes made with @cosmjs/proto-signing 0.38.1.
const PHRASE = 'abandon '.repeat(11) + 'about';
const FROM = 'akash19rl4cm2hmr8afy4kldpxz3fka4jguq0a3mq6x0';
const TO = 'akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63';
const COSMJS: Record<string, string> = {
  "0": "CpEBCo4BChwvY29zbW9zLmJhbmsudjFiZXRhMS5Nc2dTZW5kEm4KLGFrYXNoMTlybDRjbTJobXI4YWZ5NGtsZHB4ejNma2E0amd1cTBhM21xNngwEixha2FzaDEzNjV5dm1jNHM3YXdkeWozbjJzYXY3eGZ4NzZhZGM2ZG5tbHg2MxoQCgR1YWt0EggzNTE1MDAwMBJkCk4KRgofL2Nvc21vcy5jcnlwdG8uc2VjcDI1NmsxLlB1YktleRIjCiECT04q2Zw01gubpig8lDGoQYr4ZzISlh+Xp3tjd/zQW2ISBAoCCAESEgoMCgR1YWt0EgQzNzUwEPCTCRpAEDvevCy0E5MW3BK9Fxj0uSVeyQMvFfcMzvU1KH7NpL5WpcQ0Y7OItqUYU4OiGpyCMynfVRaSRzNX88nM/TNbKg==",
  "7": "CpEBCo4BChwvY29zbW9zLmJhbmsudjFiZXRhMS5Nc2dTZW5kEm4KLGFrYXNoMTlybDRjbTJobXI4YWZ5NGtsZHB4ejNma2E0amd1cTBhM21xNngwEixha2FzaDEzNjV5dm1jNHM3YXdkeWozbjJzYXY3eGZ4NzZhZGM2ZG5tbHg2MxoQCgR1YWt0EggzNTE1MDAwMBJmClAKRgofL2Nvc21vcy5jcnlwdG8uc2VjcDI1NmsxLlB1YktleRIjCiECT04q2Zw01gubpig8lDGoQYr4ZzISlh+Xp3tjd/zQW2ISBAoCCAEYBxISCgwKBHVha3QSBDM3NTAQ8JMJGkBz6r9d0AQ8wV/mcd55EtbAGs9e/Sy4Pxevp9UIy4Zz/B7HNn7EoeVJ8P/IHt1nZyP0OgKrR+MFQlO8mLUrodvG",
  "300": "CpEBCo4BChwvY29zbW9zLmJhbmsudjFiZXRhMS5Nc2dTZW5kEm4KLGFrYXNoMTlybDRjbTJobXI4YWZ5NGtsZHB4ejNma2E0amd1cTBhM21xNngwEixha2FzaDEzNjV5dm1jNHM3YXdkeWozbjJzYXY3eGZ4NzZhZGM2ZG5tbHg2MxoQCgR1YWt0EggzNTE1MDAwMBJnClEKRgofL2Nvc21vcy5jcnlwdG8uc2VjcDI1NmsxLlB1YktleRIjCiECT04q2Zw01gubpig8lDGoQYr4ZzISlh+Xp3tjd/zQW2ISBAoCCAEYrAISEgoMCgR1YWt0EgQzNzUwEPCTCRpAT0CbQrRWiRQA83qc/psI6OoHozG0K4wx/7FaeF1Z+XMo3sciXjuQcAH3TsWry2Vw/csPQVu5VMZCHlEZkcOurA=="
};
const tx = (over: Partial<AkashUnsignedTx> = {}): AkashUnsignedTx => ({
  type: 'akash', chain_id: AKASH_CHAIN_ID, account_number: '1167273', sequence: '7', from_address: FROM, to_address: TO,
  amount_uakt: '35150000', fee_uakt: '3750', gas_limit: '150000', ...over,
});
const expected = { to_address: TO, amount: '35.15' };
const key = async () => (await deriveKeyForChain(PHRASE, 'AKT', 0)).privateKey;

describe('Akash addresses', () => {
  it('derives the same address as Cosmos wallets', async () => {
    const k = await deriveKeyForChain(PHRASE, 'AKT', 0);
    expect(k.address).toBe(FROM);
    expect(k.derivationPath).toBe("m/44'/118'/0'/0/0");
    expect(buildDerivationPath('AKT', 3)).toBe("m/44'/118'/0'/0/3");
    expect(validateDerivationPath("m/44'/118'/0'/0/3", 'AKT')).toBe(true);
  });
  it('checks the checksum, not only the look', () => {
    expect(validateAddress(TO, 'AKT')).toBe(true);
    for (const bad of [TO.slice(0, -1) + 'q', TO.replace('akash1', 'cosmos1'), TO.toUpperCase(), 'akash1', '']) expect(isValidAkashAddress(bad)).toBe(false);
  });
});

describe('AKT amounts', () => {
  it('has 6 decimals and never rounds', () => {
    expect(parseAkt('35.15')).toBe(35_150_000n);
    expect(parseAkt('0.000001')).toBe(1n);
    expect(parseAkt('1.5000000')).toBe(1_500_000n);
    for (const bad of ['35.1502133100', '0.0000001', '0', '-1', '1e3', '1.', '', 'x']) expect(parseAkt(bad)).toBeNull();
    expect(uaktToAkt(35_150_000n)).toBe('35.15');
    expect(uaktToAkt(3n)).toBe('0.000003');
  });
});

describe('Akash signing', () => {
  it('makes exactly the bytes cosmjs makes', async () => {
    for (const [sequence, bytes] of Object.entries(COSMJS)) {
      const r = await signTransaction({ unsigned_tx: tx({ sequence }), privateKey: await key(), expected });
      expect(r).toEqual({ signed_tx: bytes, format: 'base64' });
      expect(akashSignedTxMatches(bytes, tx({ sequence }))).toBe(true);
    }
  });
  it('refuses a server that changed the recipient, amount, fee or network', async () => {
    const privateKey = await key();
    for (const over of [{ to_address: FROM }, { amount_uakt: '35150001' }, { fee_uakt: '50001' }, { chain_id: 'other-1' }, { amount_uakt: '-1' }]) {
      await expect(signTransaction({ unsigned_tx: tx(over), privateKey, expected })).rejects.toThrow(/Refusing/);
      expect(preparedTxPaysRecipient(tx(over), TO, '35.15', FROM)).toBe(false);
    }
    await expect(signTransaction({ unsigned_tx: tx(), privateKey })).rejects.toThrow(/without the intended/);
    await expect(signTransaction({ unsigned_tx: tx({ from_address: TO }), privateKey, expected })).rejects.toThrow(/does not own/);
    expect(preparedTxPaysRecipient(tx(), TO, '35.15', FROM)).toBe(true);
    expect(akashTxProblem(tx(), { from: TO, to: TO, amountUakt: 35_150_000n })).toMatch(/another address/);
  });
  it('the server refuses signed bytes that are not the prepared transfer', () => {
    const good = COSMJS['7'];
    expect(akashSignedTxMatches(good, tx({ sequence: '8' }))).toBe(false);
    expect(akashSignedTxMatches(good, tx({ amount_uakt: '1' }))).toBe(false);
    const flipped = Buffer.from(good, 'base64');
    flipped[flipped.length - 1] ^= 1;
    expect(akashSignedTxMatches(flipped.toString('base64'), tx())).toBe(false);
    for (const junk of ['', 'AAAA', good + good]) expect(akashSignedTxMatches(junk, tx())).toBe(false);
  });
});

describe('Akash history', () => {
  const send = (from: string, to: string, amount: string, denom = 'uakt') => ({ '@type': '/cosmos.bank.v1beta1.MsgSend', from_address: from, to_address: to, amount: [{ denom, amount }] });
  it('reads plain sends that touch the address, in AKT only', () => {
    const r = { txhash: 'AB', height: '10', timestamp: 't', code: 0 };
    const t = { body: { messages: [send(FROM, TO, '5'), send(FROM, TO, '6'), send(TO, 'x', '9')] }, auth_info: { fee: { amount: [{ denom: 'uakt', amount: '3750' }] } } };
    expect(readAkashTransfer(t, r, FROM)).toMatchObject({ amountUakt: 11n, feeUakt: 3750n, from: FROM, to: TO, height: 10, failed: false });
    expect(readAkashTransfer({ body: { messages: [send(FROM, TO, '5', 'uact')] } }, r, FROM)).toBeNull();
    expect(readAkashTransfer({ body: { messages: [{ '@type': '/akash.market.MsgCreateLease' }] } }, r, FROM)).toBeNull();
    expect(readAkashTransfer(null, null, FROM)).toBeNull();
  });
});
