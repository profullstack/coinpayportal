/**
 * Nano (XNO) in the web wallet: derivation, prepare (receive+send chain),
 * client-side signing checks, SDK pre-sign verification and broadcast.
 *
 * Work is always injected: real Nano work is ~2^23 hashes even at the receive
 * threshold, far too slow for a unit test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  WORK_THRESHOLD_RECEIVE,
  WORK_THRESHOLD_SEND,
  bytesToHex,
  deriveNanoKeyPair,
  hashNanoStateBlock,
  nanoWorkRoot,
  verifyNanoSignature,
  xnoToRaw,
  type NanoRpcCall,
  type NanoStateBlock,
} from '@/lib/nano';
import { deriveKeyForChain } from './keys';
import { validateAddress, buildDerivationPath, validateDerivationPath } from './identity';
import {
  prepareNanoUnsignedTx,
  verifyNanoChain,
  NanoPrepareError,
  type NanoUnsignedTx,
  type NanoFrontierBlock,
} from './nano';
import { signTransaction } from './signing';
import { preparedTxPaysRecipient } from '../wallet-sdk/verify-prepared';
import { prepareTransaction, __setNanoPrepareDeps } from './prepare-tx';
import { broadcastTransaction, __setNanoBroadcastRpc } from './broadcast';
import { estimateFees } from './fees';

const MNEMONIC =
  'edge defense waste choose enrich upon flee junk siren film clown finish luggage leader kid quick brick print evidence swap drill paddle truly occur';
const SEED = mnemonicToSeedSync(MNEMONIC);
const ME = deriveNanoKeyPair(SEED, 0);
const OTHER = deriveNanoKeyPair(SEED, 1);
const DEST = deriveNanoKeyPair(SEED, 2);

const ME_PRIV = bytesToHex(ME.privateKey).toLowerCase();
const OTHER_PRIV = bytesToHex(OTHER.privateKey).toLowerCase();

const XNO = (s: string) => xnoToRaw(s);
const SRC1 = 'A'.repeat(64);
const SRC2 = 'B'.repeat(64);

const FRONTIER: NanoFrontierBlock = {
  type: 'state',
  account: ME.address,
  previous: 'C'.repeat(64),
  representative: ME.address,
  balance: XNO('5').toString(),
  link: 'D'.repeat(64),
};
const FRONTIER_HASH = hashNanoStateBlock(FRONTIER);

/** A fake node. `opened:false` simulates a brand-new account. */
function fakeNode(opts: {
  opened?: boolean;
  receivable?: Record<string, { amount: bigint; source: string }>;
  frontier?: NanoFrontierBlock;
} = {}) {
  const opened = opts.opened ?? true;
  const frontier = opts.frontier ?? FRONTIER;
  const receivable = opts.receivable ?? {};
  const processed: { subtype: string; block: NanoStateBlock }[] = [];
  const rpc: NanoRpcCall = vi.fn(async (body: any) => {
    switch (body.action) {
      case 'account_info':
        if (!opened) return { error: 'Account not found' };
        return {
          frontier: hashNanoStateBlock(frontier),
          confirmed_frontier: hashNanoStateBlock(frontier),
          balance: frontier.balance,
          confirmed_balance: frontier.balance,
          representative: frontier.representative,
          confirmed_receivable: Object.values(receivable).reduce((n, r) => n + r.amount, 0n).toString(),
          confirmed_height: '7',
        };
      case 'receivable':
        return {
          blocks: Object.fromEntries(
            Object.entries(receivable).map(([h, r]) => [h, { amount: r.amount.toString(), source: r.source }]),
          ),
        };
      case 'block_info':
        return { contents: { ...frontier }, confirmed: 'true' };
      case 'process':
        processed.push({ subtype: body.subtype, block: body.block });
        return { hash: hashNanoStateBlock(body.block) };
      case 'work_generate':
        throw new Error('work_generate must not be called in tests');
      default:
        throw new Error(`unexpected rpc ${body.action}`);
    }
  });
  return { rpc, processed };
}

/** Injected work: records (root, threshold), returns a dummy nonce. */
function fakeWork() {
  const calls: { root: string; threshold: bigint }[] = [];
  const work = vi.fn(async (root: string, threshold: bigint) => {
    calls.push({ root, threshold });
    return calls.length.toString(16).padStart(16, '0');
  });
  return { work, calls };
}

/** Re-hash a block after tampering so only the targeted check can fail. */
function rehash(tx: NanoUnsignedTx): NanoUnsignedTx {
  return { ...tx, blocks: tx.blocks.map((b) => ({ ...b, hash: hashNanoStateBlock(b.block) })) };
}

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

// ──────────────────────────────────────────────
// Derivation + identity
// ──────────────────────────────────────────────

describe('NANO derivation', () => {
  it('derives m/44\'/165\'/i\' deterministically with a valid nano_ address', async () => {
    const k0 = await deriveKeyForChain(MNEMONIC, 'NANO', 0);
    const again = await deriveKeyForChain(MNEMONIC, 'NANO', 0);
    expect(k0).toEqual(again);
    expect(k0.chain).toBe('NANO');
    expect(k0.address).toBe(ME.address);
    expect(k0.address).toMatch(/^nano_[13]/);
    expect(k0.derivationPath).toBe("m/44'/165'/0'");
    expect(k0.privateKey).toMatch(/^[0-9a-f]{64}$/);
    expect(k0.publicKey).toBe(bytesToHex(ME.publicKey).toLowerCase());
    expect(validateAddress(k0.address, 'NANO')).toBe(true);

    const k1 = await deriveKeyForChain(MNEMONIC, 'NANO', 1);
    expect(k1.address).toBe(OTHER.address);
    expect(k1.address).not.toBe(k0.address);
  });

  it('matches the published vector when the seed carries the passphrase', () => {
    // The wallet derives without a BIP39 passphrase; the vector uses one, so
    // check the same derivation function on the passphrase seed.
    const seed = mnemonicToSeedSync(MNEMONIC, 'some password');
    expect(deriveNanoKeyPair(seed, 0).address).toBe(
      'nano_1pu7p5n3ghq1i1p4rhmek41f5add1uh34xpb94nkbxe8g4a6x1p69emk8y1d',
    );
  });

  it('builds and validates Nano derivation paths', () => {
    expect(buildDerivationPath('NANO', 3)).toBe("m/44'/165'/3'");
    expect(validateDerivationPath("m/44'/165'/3'", 'NANO')).toBe(true);
    expect(validateDerivationPath("m/44'/165'/3'/0'", 'NANO')).toBe(false);
    expect(validateAddress('nano_1111', 'NANO')).toBe(false);
  });

  it('is feeless', async () => {
    const fees = await estimateFees('NANO');
    expect(fees.medium.fee).toBe('0');
    expect(fees.medium.feeCurrency).toBe('XNO');
  });
});

// ──────────────────────────────────────────────
// Prepare
// ──────────────────────────────────────────────

describe('prepareNanoUnsignedTx', () => {
  it('pockets receivables (largest first) then sends, with correct links, balances and work roots', async () => {
    const { rpc } = fakeNode({
      receivable: {
        [SRC1]: { amount: XNO('1'), source: OTHER.address },
        [SRC2]: { amount: XNO('2.5'), source: OTHER.address },
      },
    });
    const { work, calls } = fakeWork();
    const tx = await prepareNanoUnsignedTx(
      { account: ME.address, send: { destination: DEST.address, amountRaw: XNO('8') } },
      { rpc, work },
    );

    expect(tx.type).toBe('nano');
    expect(tx.frontier_block).toEqual(FRONTIER);
    expect(tx.blocks.map((b) => b.subtype)).toEqual(['receive', 'receive', 'send']);

    const [r1, r2, s] = tx.blocks;
    // Largest receivable first.
    expect(r1.block.link).toBe(SRC2);
    expect(r2.block.link).toBe(SRC1);
    // Chain links.
    expect(r1.block.previous).toBe(FRONTIER_HASH);
    expect(r2.block.previous).toBe(r1.hash);
    expect(s.block.previous).toBe(r2.hash);
    // Balances (after each block).
    expect(r1.block.balance).toBe(XNO('7.5').toString());
    expect(r2.block.balance).toBe(XNO('8.5').toString());
    expect(s.block.balance).toBe(XNO('0.5').toString());
    expect(s.block.link).toBe(bytesToHex(DEST.publicKey));
    // Hashes cover the block.
    for (const b of tx.blocks) expect(b.hash).toBe(hashNanoStateBlock(b.block));
    // Work: root = previous, threshold by subtype, filled in on the block.
    expect(calls).toEqual([
      { root: FRONTIER_HASH, threshold: WORK_THRESHOLD_RECEIVE },
      { root: r1.hash, threshold: WORK_THRESHOLD_RECEIVE },
      { root: r2.hash, threshold: WORK_THRESHOLD_SEND },
    ]);
    expect(tx.blocks.every((b) => /^[0-9a-f]{16}$/.test(b.block.work!))).toBe(true);

    expect(verifyNanoChain(tx, { account: ME.address, send: { destination: DEST.address, amountRaw: XNO('8') } }).ok).toBe(true);
  });

  it('opens an unopened account: first block is open, work root is the account key', async () => {
    const { rpc } = fakeNode({ opened: false, receivable: { [SRC1]: { amount: XNO('3'), source: OTHER.address } } });
    const { work, calls } = fakeWork();
    const tx = await prepareNanoUnsignedTx(
      { account: ME.address, send: { destination: DEST.address, amountRaw: XNO('1') } },
      { rpc, work },
    );
    expect(tx.frontier_block).toBeNull();
    expect(tx.blocks.map((b) => b.subtype)).toEqual(['open', 'send']);
    expect(tx.blocks[0].block.previous).toBe('0'.repeat(64));
    expect(calls[0]).toEqual({ root: bytesToHex(ME.publicKey), threshold: WORK_THRESHOLD_RECEIVE });
    expect(calls[0].root).toBe(nanoWorkRoot(tx.blocks[0].block));
    expect(tx.blocks[1].block.balance).toBe(XNO('2').toString());
    expect(verifyNanoChain(tx, { account: ME.address, send: { destination: DEST.address, amountRaw: XNO('1') } }).ok).toBe(true);
  });

  it('refuses a send larger than confirmed balance + receivables', async () => {
    const { rpc } = fakeNode({ receivable: { [SRC1]: { amount: XNO('1'), source: OTHER.address } } });
    const { work } = fakeWork();
    await expect(
      prepareNanoUnsignedTx({ account: ME.address, send: { destination: DEST.address, amountRaw: XNO('6.1') } }, { rpc, work }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
  });

  it('receive-only: builds receives without a send, refuses when nothing is receivable', async () => {
    const { work } = fakeWork();
    const withFunds = fakeNode({ receivable: { [SRC1]: { amount: XNO('1'), source: OTHER.address } } });
    const tx = await prepareNanoUnsignedTx({ account: ME.address }, { rpc: withFunds.rpc, work });
    expect(tx.blocks.map((b) => b.subtype)).toEqual(['receive']);
    expect(verifyNanoChain(tx, { account: ME.address, receiveOnly: true }).ok).toBe(true);

    const empty = fakeNode();
    const err = await prepareNanoUnsignedTx({ account: ME.address }, { rpc: empty.rpc, work }).catch((e) => e);
    expect(err).toBeInstanceOf(NanoPrepareError);
    expect(err.code).toBe('NOTHING_TO_RECEIVE');
  });

  it('caps the number of receive blocks', async () => {
    const receivable: Record<string, { amount: bigint; source: string }> = {};
    for (let i = 0; i < 15; i++) receivable[i.toString(16).toUpperCase().padStart(64, 'E')] = { amount: XNO('1'), source: OTHER.address };
    const { rpc } = fakeNode({ receivable });
    const { work } = fakeWork();
    const tx = await prepareNanoUnsignedTx({ account: ME.address }, { rpc, work });
    expect(tx.blocks).toHaveLength(10);
  });
});

// ──────────────────────────────────────────────
// Client signing
// ──────────────────────────────────────────────

async function preparedSendTx(amount = '8') {
  const { rpc } = fakeNode({
    receivable: {
      [SRC1]: { amount: XNO('1'), source: OTHER.address },
      [SRC2]: { amount: XNO('2.5'), source: OTHER.address },
    },
  });
  const { work } = fakeWork();
  return prepareNanoUnsignedTx({ account: ME.address, send: { destination: DEST.address, amountRaw: XNO(amount) } }, { rpc, work });
}

describe('signTransaction (nano)', () => {
  const expected = { to_address: DEST.address, amount: '8' };

  it('signs every block hash with an ed25519-blake2b signature', async () => {
    const tx = await preparedSendTx();
    const out = await signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected });
    expect(out.format).toBe('json');
    const signed = JSON.parse(out.signed_tx);
    expect(signed.blocks).toHaveLength(3);
    for (const [i, b] of signed.blocks.entries()) {
      expect(b.hash).toBe(tx.blocks[i].hash);
      expect(verifyNanoSignature(b.hash, b.block.signature, ME.address)).toBe(true);
    }
  });

  it('rejects a block whose contents differ from the server-provided hash', async () => {
    const tx = clone(await preparedSendTx());
    tx.blocks[2].block.balance = '0'; // hash left as-is
    await expect(signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected })).rejects.toThrow(/hash does not match/);
  });

  it('rejects a chain for a foreign account', async () => {
    const tx = await preparedSendTx();
    await expect(signTransaction({ unsigned_tx: tx, privateKey: OTHER_PRIV, expected })).rejects.toThrow(/another account/);
  });

  it('rejects a broken chain', async () => {
    const tx = clone(await preparedSendTx());
    tx.blocks[1].block.previous = 'F'.repeat(64);
    await expect(signTransaction({ unsigned_tx: rehash(tx), privateKey: ME_PRIV, expected })).rejects.toThrow(/does not chain/);
  });

  it('rejects a send whose amount differs from the intended amount', async () => {
    const tx = await preparedSendTx('7');
    await expect(signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected })).rejects.toThrow(/amount/);
  });

  it('rejects a send to a different recipient', async () => {
    const tx = await preparedSendTx();
    await expect(
      signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected: { to_address: OTHER.address, amount: '8' } }),
    ).rejects.toThrow(/different recipient/);
  });

  it('rejects an under-reported frontier balance (would sign away more than intended)', async () => {
    const tx = clone(await preparedSendTx());
    tx.frontier_block!.balance = XNO('1').toString();
    await expect(signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected })).rejects.toThrow();
  });

  it('rejects a receive block whose balance moves by more than its stated amount', async () => {
    const tx = clone(await preparedSendTx());
    tx.blocks[0].block.balance = (BigInt(tx.blocks[0].block.balance) + 1n).toString();
    await expect(signTransaction({ unsigned_tx: rehash(tx), privateKey: ME_PRIV, expected })).rejects.toThrow();
  });

  it('refuses to sign a send without the intended recipient and amount', async () => {
    const tx = await preparedSendTx();
    await expect(signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV })).rejects.toThrow(/intended/);
  });

  it('refuses a send when the caller asked for receive-only', async () => {
    const tx = await preparedSendTx();
    await expect(
      signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected: { receive_only: true } }),
    ).rejects.toThrow(/receive-only/);
  });
});

// ──────────────────────────────────────────────
// SDK pre-sign check
// ──────────────────────────────────────────────

describe('preparedTxPaysRecipient (nano)', () => {
  it('accepts the intended recipient and amount', async () => {
    const tx = await preparedSendTx();
    expect(preparedTxPaysRecipient(tx, DEST.address, '8', ME.address)).toBe(true);
  });

  it('rejects the wrong recipient or amount, or a missing amount', async () => {
    const tx = await preparedSendTx();
    expect(preparedTxPaysRecipient(tx, OTHER.address, '8', ME.address)).toBe(false);
    expect(preparedTxPaysRecipient(tx, DEST.address, '7.9', ME.address)).toBe(false);
    expect(preparedTxPaysRecipient(tx, DEST.address, undefined, ME.address)).toBe(false);
  });

  it('rejects a receive block that decreases the balance', async () => {
    const tx = clone(await preparedSendTx());
    tx.blocks[0].block.balance = XNO('4').toString();
    expect(preparedTxPaysRecipient(rehash(tx), DEST.address, '8', ME.address)).toBe(false);
  });
});

// ──────────────────────────────────────────────
// prepareTransaction (DB-backed)
// ──────────────────────────────────────────────

function prepareSupabase() {
  const inserted: any[] = [];
  const addrChain: any = {
    eq: vi.fn(() => addrChain),
    single: vi.fn(async () => ({ data: { id: 'addr-1', address: ME.address, chain: 'NANO', cached_balance: 5 }, error: null })),
  };
  return {
    inserted,
    client: {
      from: vi.fn((table: string) => {
        if (table === 'wallet_addresses') return { select: vi.fn(() => addrChain) };
        return {
          insert: vi.fn((row: any) => {
            inserted.push(row);
            return { select: () => ({ single: async () => ({ data: { id: 'tx-nano' }, error: null }) }) };
          }),
        };
      }),
    } as any,
  };
}

describe('prepareTransaction (NANO)', () => {
  afterEach(() => __setNanoPrepareDeps({}));

  it('stores the chain and returns it as unsigned_tx with a zero fee', async () => {
    const node = fakeNode({ receivable: { [SRC1]: { amount: XNO('1'), source: OTHER.address } } });
    __setNanoPrepareDeps({ rpc: node.rpc, work: fakeWork().work });
    const db = prepareSupabase();
    const res = await prepareTransaction(db.client, 'w1', {
      from_address: ME.address,
      to_address: DEST.address,
      chain: 'NANO',
      amount: '5.5',
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.fee.fee).toBe('0');
    const tx = res.data.unsigned_tx as NanoUnsignedTx;
    expect(tx.blocks.map((b) => b.subtype)).toEqual(['receive', 'send']);
    expect(db.inserted[0].direction).toBe('outgoing');
    expect(db.inserted[0].metadata.nano_amount_raw).toBe(XNO('5.5').toString());
    expect(db.inserted[0].metadata.unsigned_tx).toEqual(tx);
  });

  it('receive-only stores an incoming vehicle row for the pocketed total', async () => {
    const node = fakeNode({ receivable: { [SRC1]: { amount: XNO('1.25'), source: OTHER.address } } });
    __setNanoPrepareDeps({ rpc: node.rpc, work: fakeWork().work });
    const db = prepareSupabase();
    const res = await prepareTransaction(db.client, 'w1', {
      from_address: ME.address,
      to_address: ME.address,
      chain: 'NANO',
      amount: '0',
      receive_only: true,
    });
    expect(res.success).toBe(true);
    expect(db.inserted[0].direction).toBe('incoming');
    expect(db.inserted[0].metadata.nano_receive_only).toBe(true);
    expect(db.inserted[0].amount).toBe(1.25);
  });

  it('maps insufficient balance to INSUFFICIENT_BALANCE', async () => {
    const node = fakeNode();
    __setNanoPrepareDeps({ rpc: node.rpc, work: fakeWork().work });
    const res = await prepareTransaction(prepareSupabase().client, 'w1', {
      from_address: ME.address,
      to_address: DEST.address,
      chain: 'NANO',
      amount: '100',
    });
    expect(res).toMatchObject({ success: false, code: 'INSUFFICIENT_BALANCE' });
  });
});

// ──────────────────────────────────────────────
// Broadcast
// ──────────────────────────────────────────────

function broadcastSupabase(row: any) {
  const updates: any[] = [];
  const deletes: string[] = [];
  const settingsChain: any = {
    select: vi.fn(() => settingsChain),
    eq: vi.fn(() => settingsChain),
    single: vi.fn(async () => ({
      data: { wallet_id: 'w1', daily_spend_limit: null, whitelist_addresses: [], whitelist_enabled: false },
      error: null,
    })),
  };
  const spendChain: any = {
    eq: vi.fn(() => spendChain),
    neq: vi.fn(() => spendChain),
    in: vi.fn(() => spendChain),
    gte: vi.fn(() => spendChain),
    single: vi.fn(async () => ({ data: row, error: null })),
    then: (resolve: any) => resolve({ data: [], error: null }),
  };
  return {
    updates,
    deletes,
    client: {
      from: vi.fn((table: string) => {
        if (table === 'wallet_settings') return settingsChain;
        return {
          select: vi.fn(() => spendChain),
          update: vi.fn((u: any) => {
            updates.push(u);
            return { eq: vi.fn(async () => ({ error: null })) };
          }),
          delete: vi.fn(() => ({
            eq: vi.fn(async (_c: string, id: string) => {
              deletes.push(id);
              return { error: null };
            }),
          })),
        };
      }),
    } as any,
  };
}

function rowFor(tx: NanoUnsignedTx, extra: Record<string, unknown> = {}) {
  return {
    id: 'tx-nano',
    wallet_id: 'w1',
    chain: 'NANO',
    status: 'pending',
    from_address: ME.address,
    to_address: DEST.address,
    amount: '8',
    metadata: {
      unsigned_tx: tx,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      nano_receive_only: false,
      nano_amount_raw: XNO('8').toString(),
      ...extra,
    },
  };
}

describe('broadcastTransaction (NANO)', () => {
  afterEach(() => __setNanoBroadcastRpc(undefined));

  it('publishes every block in order with the right subtype and returns the send hash', async () => {
    const tx = await preparedSendTx();
    const signed = await signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected: { to_address: DEST.address, amount: '8' } });
    const node = fakeNode();
    __setNanoBroadcastRpc(node.rpc);
    const db = broadcastSupabase(rowFor(tx));

    const res = await broadcastTransaction(db.client, 'w1', { tx_id: 'tx-nano', signed_tx: signed.signed_tx, chain: 'NANO' });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.tx_hash).toBe(tx.blocks[2].hash);
    expect(res.data.explorer_url).toBe(`https://blocklattice.io/block/${tx.blocks[2].hash}`);
    expect(node.processed.map((p) => p.subtype)).toEqual(['receive', 'receive', 'send']);
    expect(node.processed.map((p) => hashNanoStateBlock(p.block))).toEqual(tx.blocks.map((b) => b.hash));
    // Stored work is what gets published.
    expect(node.processed.map((p) => p.block.work)).toEqual(tx.blocks.map((b) => b.block.work));
    const final = db.updates.at(-1);
    expect(final.status).toBe('confirming');
    expect(final.metadata.binding_verified).toBe(true);
  });

  it('refuses signed blocks that differ from the prepared ones', async () => {
    const tx = await preparedSendTx();
    const signed = JSON.parse(
      (await signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected: { to_address: DEST.address, amount: '8' } })).signed_tx,
    );
    signed.blocks[2].block.link = bytesToHex(OTHER.publicKey);
    const node = fakeNode();
    __setNanoBroadcastRpc(node.rpc);
    const db = broadcastSupabase(rowFor(tx));
    const res = await broadcastTransaction(db.client, 'w1', { tx_id: 'tx-nano', signed_tx: JSON.stringify(signed), chain: 'NANO' });
    expect(res).toMatchObject({ success: false, code: 'TX_BINDING_MISMATCH' });
    expect(node.processed).toHaveLength(0);
  });

  it('refuses a signature from the wrong key', async () => {
    const tx = await preparedSendTx();
    const signed = JSON.parse(
      (await signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected: { to_address: DEST.address, amount: '8' } })).signed_tx,
    );
    signed.blocks[0].block.signature = '0'.repeat(128);
    const node = fakeNode();
    __setNanoBroadcastRpc(node.rpc);
    const res = await broadcastTransaction(broadcastSupabase(rowFor(tx)).client, 'w1', {
      tx_id: 'tx-nano',
      signed_tx: JSON.stringify(signed),
      chain: 'NANO',
    });
    expect(res).toMatchObject({ success: false, code: 'TX_BINDING_MISMATCH' });
    expect(node.processed).toHaveLength(0);
  });

  it('receive-only: publishes the receives and removes the vehicle row', async () => {
    const { rpc } = fakeNode({ receivable: { [SRC1]: { amount: XNO('1'), source: OTHER.address } } });
    const tx = await prepareNanoUnsignedTx({ account: ME.address }, { rpc, work: fakeWork().work });
    const signed = await signTransaction({ unsigned_tx: tx, privateKey: ME_PRIV, expected: { receive_only: true } });
    const node = fakeNode();
    __setNanoBroadcastRpc(node.rpc);
    const db = broadcastSupabase({
      ...rowFor(tx, { nano_receive_only: true, nano_amount_raw: XNO('1').toString() }),
      to_address: ME.address,
      amount: '1',
    });
    const res = await broadcastTransaction(db.client, 'w1', { tx_id: 'tx-nano', signed_tx: signed.signed_tx, chain: 'NANO' });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.tx_hash).toBe(tx.blocks[0].hash);
    expect(node.processed.map((p) => p.subtype)).toEqual(['receive']);
    expect(db.deletes).toEqual(['tx-nano']);
  });
});

// ──────────────────────────────────────────────
// History
// ──────────────────────────────────────────────

describe('fetchNanoWalletHistory', () => {
  it('keys incoming by source send hash, adds receivables as pending incoming', async () => {
    const { fetchNanoWalletHistory } = await import('./nano');
    const RECV_BLOCK = '1'.repeat(64);
    const SEND_BLOCK = '2'.repeat(64);
    const rpc: NanoRpcCall = vi.fn(async (body: any) => {
      if (body.action === 'account_history' && body.raw) {
        return { history: [{ hash: RECV_BLOCK, subtype: 'receive', link: SRC1 }, { hash: SEND_BLOCK, subtype: 'send', link: bytesToHex(DEST.publicKey) }] };
      }
      if (body.action === 'account_history') {
        return {
          history: [
            { type: 'send', account: DEST.address, amount: XNO('0.5').toString(), hash: SEND_BLOCK, height: '3', local_timestamp: '1700000000', confirmed: 'true' },
            { type: 'receive', account: OTHER.address, amount: XNO('1').toString(), hash: RECV_BLOCK, height: '2', local_timestamp: '1690000000', confirmed: 'true' },
          ],
        };
      }
      if (body.action === 'receivable') return { blocks: { [SRC2]: { amount: XNO('2').toString(), source: OTHER.address } } };
      throw new Error(`unexpected ${body.action}`);
    });
    const h = await fetchNanoWalletHistory(ME.address, rpc);
    expect(h).toHaveLength(3);
    expect(h[0]).toMatchObject({ txHash: SEND_BLOCK, direction: 'outgoing', amount: '0.5', toAddress: DEST.address, status: 'confirmed' });
    expect(h[1]).toMatchObject({ txHash: SRC1, direction: 'incoming', amount: '1', fromAddress: OTHER.address, status: 'confirmed' });
    expect(h[2]).toMatchObject({ txHash: SRC2, direction: 'incoming', amount: '2', status: 'pending' });
  });
});
