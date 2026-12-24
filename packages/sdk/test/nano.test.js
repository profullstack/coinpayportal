/**
 * Nano (XNO) primitives against the published nanocurrency-web 1.4.3 vectors
 * (the same vectors the app server's src/lib/nano implementation passes).
 * Offline: no node, no CoinPay server.
 */

import { describe, it, expect } from 'vitest';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  deriveNanoKeyPair,
  nanoBytesToHex,
  nanoHexToBytes,
  hashNanoStateBlock,
  signNanoBlockHash,
  signNanoBlock,
  verifyNanoSignature,
  isValidNanoAddress,
  nanoPublicKeyFromAddress,
  nanoAddressFromPublicKey,
  normalizeNanoAddress,
  signNanoPreparedBlocks,
  xnoToRaw,
  rawToXno,
  RAW_PER_XNO,
} from '../src/nano.js';
import {
  WalletClient,
  WalletChain,
  DEFAULT_CHAINS,
  deriveAddress,
  getDerivationPath,
} from '../src/wallet.js';
import { Blockchain } from '../src/payments.js';

const MNEMONIC =
  'edge defense waste choose enrich upon flee junk siren film clown finish luggage leader kid quick brick print evidence swap drill paddle truly occur';
const PASSPHRASE = 'some password';
const SEED = mnemonicToSeedSync(MNEMONIC, PASSPHRASE);

const ACC0 = {
  // Published Nano BIP39 test vector (docs.nano.org), not a live key.
  // threatcrush-disable-next-line secret-hex-token
  privateKey: '3BE4FC2EF3F3B7374E6FC4FB6E7BB153F8A2998B3B3DAB50853EABE128024143',
  // Published Nano BIP39 test vector (docs.nano.org), not a live key.
  // threatcrush-disable-next-line secret-hex-token
  publicKey: '5B65B0E8173EE0802C2C3E6C9080D1A16B06DE1176C938A924F58670904E82C4',
  address: 'nano_1pu7p5n3ghq1i1p4rhmek41f5add1uh34xpb94nkbxe8g4a6x1p69emk8y1d',
};
const ACC1 = {
  // Published Nano BIP39 test vector (docs.nano.org), not a live key.
  // threatcrush-disable-next-line secret-hex-token
  privateKey: 'CE7E429E683D652446261C17A96DA9ED1897AEA96C8046F2B8036F6B05CB1A83',
  address: 'nano_3phqgrqbso99xojkb1bijmfryo7dy1k38ep1o3k3yrhb7rqu1h1k47yu78gz',
};

const SEND_BLOCK = {
  account: ACC0.address,
  previous: '92BA74A7D6DC7557F3EDA95ADC6341D51AC777A0A6FF0688A5C492AB2B2CB40D',
  representative: ACC0.address,
  balance: '3000000000000000000000000000001',
  link: 'D9F7762E9CD4E7ED632481308CDB8F54ABF0241332C0A8641F61E92E2FB03C12',
};
const SEND_SIG =
  'DDE78E23E3576A0FAA3C56FDCD7AC9AE79C42A9086C5F5547483BD11534E682A729F5A8476461FDB4B39EB42A2C3CC1D604E4EBB4174111AB7D3E2F1B3E5010D';

const OPEN_BLOCK = {
  account: ACC1.address,
  previous: '0'.repeat(64),
  representative: ACC0.address,
  balance: '7000000000000000000000000000000',
  link: 'CBC911F57B6827649423C92C88C0C56637A4274FF019E77E24D61D12B5338783',
};
const OPEN_SIG =
  'DEBE886C8C329761AE65921DAFCFFF7C2FEBF2528126A80E86C738D9578B824F6FCA9D733C7B75AB159E5B8ECE8033171C701B515ECC9BE57B8D8DA83D0EDC01';

describe('Nano key derivation (SLIP-10 m/44\'/165\'/i\')', () => {
  it('account 0 matches the published vector', () => {
    const k = deriveNanoKeyPair(SEED, 0);
    expect(nanoBytesToHex(k.privateKey)).toBe(ACC0.privateKey);
    expect(nanoBytesToHex(k.publicKey)).toBe(ACC0.publicKey);
    expect(k.address).toBe(ACC0.address);
    expect(k.path).toBe("m/44'/165'/0'");
  });

  it('account 1 matches the published vector', () => {
    const k = deriveNanoKeyPair(SEED, 1);
    expect(nanoBytesToHex(k.privateKey)).toBe(ACC1.privateKey);
    expect(k.address).toBe(ACC1.address);
  });

  it('wallet.js derives NANO through the same path', () => {
    expect(WalletChain.NANO).toBe('NANO');
    expect(getDerivationPath('NANO', 0)).toBe("m/44'/165'/0'");
    expect(getDerivationPath('NANO', 7)).toBe("m/44'/165'/7'");
    expect(deriveAddress(SEED, 'NANO', 0)).toBe(ACC0.address);
    expect(deriveAddress(SEED, 'NANO', 1)).toBe(ACC1.address);
  });

  it('is not a default chain and is a payment blockchain', () => {
    expect(DEFAULT_CHAINS).not.toContain('NANO');
    expect(Blockchain.NANO).toBe('NANO');
  });
});

describe('Nano addresses', () => {
  it('round-trips a public key', () => {
    const pub = nanoHexToBytes(ACC0.publicKey);
    expect(nanoAddressFromPublicKey(pub)).toBe(ACC0.address);
    expect(nanoBytesToHex(nanoPublicKeyFromAddress(ACC0.address))).toBe(ACC0.publicKey);
  });

  it('accepts the legacy xrb_ prefix and normalises it', () => {
    const legacy = ACC0.address.replace('nano_', 'xrb_');
    expect(isValidNanoAddress(legacy)).toBe(true);
    expect(normalizeNanoAddress(legacy)).toBe(ACC0.address);
  });

  it('rejects a bad checksum and garbage', () => {
    const last = ACC0.address.slice(-1);
    const broken = ACC0.address.slice(0, -1) + (last === '1' ? '3' : '1');
    expect(isValidNanoAddress(broken)).toBe(false);
    expect(isValidNanoAddress('nano_xyz')).toBe(false);
    expect(isValidNanoAddress(42)).toBe(false);
  });
});

describe('Nano block hashing and signing', () => {
  it('signs the send block exactly like nanocurrency-web', () => {
    const priv = nanoHexToBytes(ACC0.privateKey);
    const hash = hashNanoStateBlock(SEND_BLOCK);
    expect(signNanoBlockHash(hash, priv)).toBe(SEND_SIG);
    expect(signNanoBlock(SEND_BLOCK, priv).signature).toBe(SEND_SIG);
    expect(verifyNanoSignature(hash, SEND_SIG, ACC0.address)).toBe(true);
  });

  it('signs the open block exactly like nanocurrency-web', () => {
    const priv = nanoHexToBytes(ACC1.privateKey);
    const hash = hashNanoStateBlock(OPEN_BLOCK);
    expect(signNanoBlockHash(hash, priv)).toBe(OPEN_SIG);
    expect(verifyNanoSignature(hash, OPEN_SIG, ACC1.address)).toBe(true);
  });

  it('refuses to sign a block for another account', () => {
    expect(() => signNanoBlock(SEND_BLOCK, nanoHexToBytes(ACC1.privateKey))).toThrow(/does not belong/);
  });

  it('a signature does not verify for another account or hash', () => {
    const hash = hashNanoStateBlock(SEND_BLOCK);
    expect(verifyNanoSignature(hash, SEND_SIG, ACC1.address)).toBe(false);
    expect(verifyNanoSignature(hashNanoStateBlock(OPEN_BLOCK), SEND_SIG, ACC0.address)).toBe(false);
  });
});

describe('signNanoPreparedBlocks (server-prepared blocks)', () => {
  const priv0 = nanoHexToBytes(ACC0.privateKey);
  const entry = (subtype, block) => ({ subtype, block: { type: 'state', ...block }, hash: hashNanoStateBlock(block) });

  // receive (pocket 1 XNO) then send to ACC1, chained on the receive's hash
  const receive = {
    account: ACC0.address,
    previous: SEND_BLOCK.previous,
    representative: ACC0.address,
    balance: (5n * RAW_PER_XNO).toString(),
    link: 'AB'.repeat(32),
  };
  const receiveHash = hashNanoStateBlock(receive);
  const send = {
    account: ACC0.address,
    previous: receiveHash,
    representative: ACC0.address,
    balance: (3n * RAW_PER_XNO).toString(),
    link: nanoBytesToHex(nanoPublicKeyFromAddress(ACC1.address)),
  };

  it('signs the published vector when the server hash is honest', () => {
    const [signed] = signNanoPreparedBlocks({ type: 'nano', blocks: [entry('send', SEND_BLOCK)] }, priv0);
    expect(signed.block.signature).toBe(SEND_SIG);
  });

  it('signs a chained receive + send and pins destination and amount', () => {
    const out = signNanoPreparedBlocks(
      { type: 'nano', blocks: [entry('receive', receive), entry('send', send)] },
      priv0,
      { destination: ACC1.address, amountRaw: 2n * RAW_PER_XNO },
    );
    expect(out).toHaveLength(2);
    for (const b of out) expect(verifyNanoSignature(b.hash, b.block.signature, ACC0.address)).toBe(true);
  });

  it('refuses a server hash that does not match the block', () => {
    const bad = { ...entry('send', SEND_BLOCK), hash: hashNanoStateBlock(OPEN_BLOCK) };
    expect(() => signNanoPreparedBlocks({ type: 'nano', blocks: [bad] }, priv0)).toThrow(/does not match/);
  });

  it('refuses a block for another account', () => {
    expect(() => signNanoPreparedBlocks({ type: 'nano', blocks: [entry('open', OPEN_BLOCK)] }, priv0)).toThrow(
      /not this wallet/,
    );
  });

  it('refuses blocks that do not chain', () => {
    const unchained = { ...send, previous: SEND_BLOCK.previous };
    expect(() =>
      signNanoPreparedBlocks({ type: 'nano', blocks: [entry('receive', receive), entry('send', unchained)] }, priv0),
    ).toThrow(/does not chain/);
  });

  it('refuses a send to the wrong destination or for the wrong amount', () => {
    const blocks = [entry('receive', receive), entry('send', send)];
    expect(() => signNanoPreparedBlocks({ blocks }, priv0, { destination: ACC0.address })).toThrow(
      /expected destination/,
    );
    expect(() => signNanoPreparedBlocks({ blocks }, priv0, { amountRaw: RAW_PER_XNO })).toThrow(/expected/);
  });

  it('refuses a "receive" that lowers the balance', () => {
    const fakeReceive = { ...send, previous: receiveHash };
    expect(() =>
      signNanoPreparedBlocks({ blocks: [entry('receive', receive), entry('receive', fakeReceive)] }, priv0),
    ).toThrow(/does not increase/);
  });

  it('refuses a non-nano prepared transaction', () => {
    expect(() => signNanoPreparedBlocks({ type: 'evm', blocks: [] }, priv0)).toThrow(/not "nano"/);
    expect(() => signNanoPreparedBlocks({ type: 'nano', blocks: [] }, priv0)).toThrow(/no blocks/);
  });

  it('WalletClient.signNanoBlocks unwraps a prepare-tx response', () => {
    const client = new WalletClient({ mnemonic: MNEMONIC, seed: SEED });
    const out = client.signNanoBlocks({
      prepared: { success: true, data: { tx_id: 't1', unsigned_tx: { type: 'nano', blocks: [entry('send', SEND_BLOCK)] } } },
    });
    expect(out[0].block.signature).toBe(SEND_SIG);
  });
});

describe('XNO amounts', () => {
  it('converts between XNO and raw without floating point', () => {
    expect(xnoToRaw('1')).toBe(RAW_PER_XNO);
    expect(xnoToRaw('0.000000000000000000000000000001')).toBe(1n);
    expect(rawToXno('3000000000000000000000000000001')).toBe('3.000000000000000000000000000001');
    expect(() => xnoToRaw('0.0000000000000000000000000000001')).toThrow(/30 decimals/);
  });
});
