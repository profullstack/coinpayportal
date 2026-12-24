import { describe, it, expect, vi } from 'vitest';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  buildNanoReceiveBlock,
  buildNanoSendBlock,
  bytesToHex,
  deriveNanoKeyPair,
  hashNanoStateBlock,
  isValidNanoWork,
  nanoWorkRoot,
  rawToXno,
  receiveAllNano,
  sendNano,
  signNanoBlock,
  verifyNanoSignature,
  xnoToRaw,
  WORK_THRESHOLD_RECEIVE,
  type NanoRpcCall,
} from './index';

// Published BIP39 vector from the Nano docs, cross-checked against
// nanocurrency-web 1.4.3 (blocks below were signed by that library).
const MNEMONIC =
  'edge defense waste choose enrich upon flee junk siren film clown finish luggage leader kid quick brick print evidence swap drill paddle truly occur';
const SEED = mnemonicToSeedSync(MNEMONIC, 'some password');
const ACC0 = 'nano_1pu7p5n3ghq1i1p4rhmek41f5add1uh34xpb94nkbxe8g4a6x1p69emk8y1d';
const ACC1 = 'nano_3phqgrqbso99xojkb1bijmfryo7dy1k38ep1o3k3yrhb7rqu1h1k47yu78gz';
const SEND_SIG =
  'DDE78E23E3576A0FAA3C56FDCD7AC9AE79C42A9086C5F5547483BD11534E682A729F5A8476461FDB4B39EB42A2C3CC1D604E4EBB4174111AB7D3E2F1B3E5010D';
const OPEN_SIG =
  'DEBE886C8C329761AE65921DAFCFFF7C2FEBF2528126A80E86C738D9578B824F6FCA9D733C7B75AB159E5B8ECE8033171C701B515ECC9BE57B8D8DA83D0EDC01';

describe('Nano key derivation', () => {
  it("derives m/44'/165'/0' to the published key and address", () => {
    const k = deriveNanoKeyPair(SEED, 0);
    expect(bytesToHex(k.privateKey)).toBe('3BE4FC2EF3F3B7374E6FC4FB6E7BB153F8A2998B3B3DAB50853EABE128024143');
    expect(bytesToHex(k.publicKey)).toBe('5B65B0E8173EE0802C2C3E6C9080D1A16B06DE1176C938A924F58670904E82C4');
    expect(k.address).toBe(ACC0);
    expect(k.path).toBe("m/44'/165'/0'");
  });

  it('derives index 1', () => {
    const k = deriveNanoKeyPair(SEED, 1);
    expect(bytesToHex(k.privateKey)).toBe('CE7E429E683D652446261C17A96DA9ED1897AEA96C8046F2B8036F6B05CB1A83');
    expect(k.address).toBe(ACC1);
  });
});

describe('Nano state blocks', () => {
  const k0 = deriveNanoKeyPair(SEED, 0);
  const k1 = deriveNanoKeyPair(SEED, 1);

  it('builds and signs a send byte-for-byte like nanocurrency-web', () => {
    const block = buildNanoSendBlock({
      account: ACC0,
      previous: '92BA74A7D6DC7557F3EDA95ADC6341D51AC777A0A6FF0688A5C492AB2B2CB40D',
      representative: ACC0,
      currentBalanceRaw: 5000000000000000000000000000001n,
      destination: ACC1,
      amountRaw: 2000000000000000000000000000000n,
    });
    expect(block.balance).toBe('3000000000000000000000000000001');
    expect(block.link).toBe('D9F7762E9CD4E7ED632481308CDB8F54ABF0241332C0A8641F61E92E2FB03C12');
    const signed = signNanoBlock(block, k0.privateKey);
    expect(signed.signature).toBe(SEND_SIG);
    expect(verifyNanoSignature(hashNanoStateBlock(block), SEND_SIG, ACC0)).toBe(true);
    expect(verifyNanoSignature(hashNanoStateBlock(block), SEND_SIG, ACC1)).toBe(false);
  });

  it('builds and signs an open block like nanocurrency-web', () => {
    const block = buildNanoReceiveBlock({
      account: ACC1,
      previous: null,
      representative: ACC0,
      currentBalanceRaw: 0n,
      sourceHash: 'CBC911F57B6827649423C92C88C0C56637A4274FF019E77E24D61D12B5338783',
      amountRaw: 7000000000000000000000000000000n,
    });
    expect(signNanoBlock(block, k1.privateKey).signature).toBe(OPEN_SIG);
    // Open blocks compute work over the account key, not over previous.
    expect(nanoWorkRoot(block)).toBe(bytesToHex(k1.publicKey));
  });

  it('refuses to sign with a key that is not the account', () => {
    const block = buildNanoReceiveBlock({
      account: ACC1, previous: null, representative: ACC0, currentBalanceRaw: 0n,
      sourceHash: 'A'.repeat(64), amountRaw: 1n,
    });
    expect(() => signNanoBlock(block, k0.privateKey)).toThrow(/does not belong/);
  });

  it('refuses overspend and zero sends', () => {
    const base = { account: ACC0, previous: 'B'.repeat(64), representative: ACC0, destination: ACC1 };
    expect(() => buildNanoSendBlock({ ...base, currentBalanceRaw: 1n, amountRaw: 2n })).toThrow(/Insufficient/);
    expect(() => buildNanoSendBlock({ ...base, currentBalanceRaw: 1n, amountRaw: 0n })).toThrow(/positive/);
  });
});

describe('Nano work', () => {
  it('finds and checks work against a threshold', () => {
    const root = 'CBC911F57B6827649423C92C88C0C56637A4274FF019E77E24D61D12B5338783';
    const easy = 0xf000000000000000n;
    let found: string | null = null;
    for (let i = 0; i < 200000 && !found; i++) {
      const w = i.toString(16).padStart(16, '0');
      if (isValidNanoWork(w, root, easy)) found = w;
    }
    expect(found).not.toBeNull();
    expect(isValidNanoWork(found!, root, easy)).toBe(true);
    expect(isValidNanoWork('zz', root, easy)).toBe(false);
  });
});

describe('XNO amounts', () => {
  it('converts without floating point', () => {
    expect(xnoToRaw('1')).toBe(10n ** 30n);
    expect(xnoToRaw('0.000001')).toBe(10n ** 24n);
    expect(rawToXno(1500000000000000000000000000000n)).toBe('1.5');
    expect(rawToXno('1')).toBe('0.000000000000000000000000000001');
    expect(() => xnoToRaw('1.' + '0'.repeat(31))).toThrow();
    expect(() => xnoToRaw('-1')).toThrow();
  });
});

describe('server account operations', () => {
  const k1 = deriveNanoKeyPair(SEED, 1);
  const k0 = deriveNanoKeyPair(SEED, 0);

  function fakeNode(workAnswer: () => string = () => 'ffffffffffffffff') {
    const state = { opened: false, frontier: '', balance: 0n, receivable: [{ hash: 'C'.repeat(64), amount: 5n * 10n ** 30n }] };
    const processed: any[] = [];
    const rpc = vi.fn(async (body: any) => {
      switch (body.action) {
        case 'account_info':
          return state.opened
            ? { frontier: state.frontier, balance: state.balance.toString(), representative: ACC1, block_count: '1' }
            : { error: 'Account not found' };
        case 'receivable':
          return { blocks: Object.fromEntries(state.receivable.map((r) => [r.hash, { amount: r.amount.toString(), source: ACC0 }])) };
        case 'work_generate':
          return { work: workAnswer() };
        case 'process': {
          processed.push(body);
          const hash = processed.length.toString(16).padStart(64, '0').toUpperCase();
          if (body.subtype !== 'send') state.receivable = [];
          state.opened = true;
          state.balance = BigInt(body.block.balance);
          state.frontier = hash;
          return { hash };
        }
      }
      throw new Error('unexpected ' + body.action);
    });
    return { rpc: rpc as unknown as NanoRpcCall & typeof rpc, processed, state };
  }

  it('refuses work from the node that does not meet the threshold', async () => {
    const { rpc, processed } = fakeNode();
    await expect(receiveAllNano(k1.privateKey, { rpc })).rejects.toThrow(/invalid work/);
    expect(processed).toHaveLength(0);
  });

  it('accepts real receive-threshold work found by search', async () => {
    const searchWork = (root: string) => {
      for (let i = 0; ; i++) {
        const w = i.toString(16).padStart(16, '0');
        if (isValidNanoWork(w, root, WORK_THRESHOLD_RECEIVE)) return w;
      }
    };
    let root = '';
    const { rpc, processed } = fakeNode(() => searchWork(root));
    const wrapped = (async (b: any) => {
      if (b.action === 'work_generate') root = b.hash;
      return rpc(b);
    }) as NanoRpcCall;
    const hashes = await receiveAllNano(k1.privateKey, { rpc: wrapped });
    expect(hashes).toHaveLength(1);
    expect(processed[0].subtype).toBe('open');
    expect(processed[0].block.balance).toBe((5n * 10n ** 30n).toString());
    expect(verifyNanoSignature(hashNanoStateBlock(processed[0].block), processed[0].block.signature, ACC1)).toBe(true);
  });

  it('receives first, then sends on the new frontier with the reduced balance', async () => {
    const { rpc, processed } = fakeNode();
    const work = vi.fn(async () => '0000000000000001');
    const hash = await sendNano(k1.privateKey, ACC0, 2n * 10n ** 30n, { rpc, work });
    expect(processed.map((p) => p.subtype)).toEqual(['open', 'send']);
    const send = processed[1].block;
    expect(send.previous).toBe(processed.length === 2 ? '1'.padStart(64, '0') : '');
    expect(send.balance).toBe((3n * 10n ** 30n).toString());
    expect(send.link).toBe(bytesToHex(k0.publicKey));
    expect(work).toHaveBeenLastCalledWith('1'.padStart(64, '0'), 0xfffffff800000000n);
    expect(hash).toBe('2'.padStart(64, '0'));
  });

  it('refuses to send more than the account holds', async () => {
    const { rpc } = fakeNode();
    await expect(sendNano(k1.privateKey, ACC0, 6n * 10n ** 30n, { rpc, work: async () => '0' })).rejects.toThrow(/Insufficient/);
  });

  it('validates the destination before touching the node', async () => {
    const { rpc } = fakeNode();
    await expect(sendNano(k1.privateKey, 'nano_bad', 1n, { rpc })).rejects.toThrow(/destination/);
    expect(rpc).not.toHaveBeenCalled();
  });
});
