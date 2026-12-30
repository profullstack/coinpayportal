import { describe, expect, it } from 'vitest';
import { getNanoAddress, getNanoBlock, getNanoTipHeight, getNanoTransaction } from './nano';
import { NotFoundError, UpstreamError } from '../types';
import { classifySearch } from '../index';

// Shapes as a Nano node (V27) answers them; the receive block and the account
// are real mainnet data.
const ACCOUNT = 'nano_1natrium1o3z5519ifou7xii8crpxpk8y65qmkih8e8bpsjri651oza8imdd';
const SENDER = 'nano_3rksbipm1b1g64gw6t36ufc77q7mtw1uybnto4xyn1e7ae5aikyknb9fg4su';
const RECEIVE_HASH = 'DF98B2C1C15DD32082F38BDA97DDE6639810CA784B54F7F91D46A443078C4D0D';
const SOURCE_HASH = 'DA6472068CBF8FB6D2621EF5E87B3B97C07AB844870415F381D17CF15B133CED';
const SEND_HASH = '4270F4FB3A820FE81827065F967A9589DF5CA860443F812D21ECE964AC359E05';
const DEST = 'nano_1ipx847tk8o46pwxt5qjdbncjqcbwcc1rrmqnkztrfjy5k7z4imsrata9est';

const BLOCKS: Record<string, any> = {
  [RECEIVE_HASH]: {
    block_account: ACCOUNT,
    amount: '420000000000000000000000000',
    balance: '461871436837026572309136379429831',
    height: '3236',
    local_timestamp: '1798448481',
    confirmed: 'true',
    contents: {
      type: 'state',
      account: ACCOUNT,
      link: SOURCE_HASH,
      link_as_account: 'nano_3pm6ga5ashwhpub869qox3xmq7y1hcw6b3r64qsr5ndwy7fj8h9fi7y47d41',
    },
    subtype: 'receive',
  },
  [SOURCE_HASH]: {
    block_account: SENDER,
    amount: '420000000000000000000000000',
    height: '12',
    local_timestamp: '1798448470',
    confirmed: 'true',
    contents: { type: 'state', account: SENDER, link_as_account: ACCOUNT },
    subtype: 'send',
  },
  [SEND_HASH]: {
    block_account: ACCOUNT,
    amount: '7000000000000000000000000000000000000',
    height: '41',
    local_timestamp: '0',
    confirmed: 'false',
    contents: { type: 'state', account: ACCOUNT, link_as_account: DEST },
    subtype: 'send',
  },
};

function fakeNode(overrides: Record<string, (body: any) => any> = {}) {
  const calls: any[] = [];
  const rpc = async (body: Record<string, unknown>) => {
    calls.push(body);
    const handler = overrides[String(body.action)];
    if (handler) return handler(body);
    switch (body.action) {
      case 'block_info': {
        const block = BLOCKS[String(body.hash)];
        return block ?? { error: 'Block not found' };
      }
      case 'account_info':
        return {
          frontier: RECEIVE_HASH,
          balance: '461871436837026572309136379429831',
          confirmed_balance: '461871436837026572309136379429831',
          confirmed_receivable: '0',
          confirmed_height: '3236',
          confirmed_frontier: RECEIVE_HASH,
          representative: 'nano_1x7biz69cem95oo7gxkrw6kzhfywq4x5dupw4z1bdzkb74dk9kpxwzjbdhhs',
        };
      case 'account_history':
        return {
          account: ACCOUNT,
          history: [
            {
              type: 'receive',
              account: SENDER,
              amount: '420000000000000000000000000',
              local_timestamp: '1798448481',
              height: '3236',
              hash: RECEIVE_HASH,
              confirmed: 'true',
            },
            {
              type: 'send',
              account: DEST,
              amount: '7000000000000000000000000000000000000',
              local_timestamp: '1575912871',
              height: '41',
              hash: SEND_HASH,
              confirmed: 'true',
            },
          ],
        };
      case 'block_count':
        return { count: '227745518', unchecked: '419', cemented: '227745508' };
      default:
        return { error: `unexpected action ${String(body.action)}` };
    }
  };
  return { rpc, calls };
}

describe('getNanoTransaction', () => {
  it('reads a receive, naming the sender from the send it pocketed', async () => {
    const { rpc } = fakeNode();
    const tx = await getNanoTransaction(RECEIVE_HASH.toLowerCase(), rpc);
    expect(tx.hash).toBe(RECEIVE_HASH);
    expect(tx.chainId).toBe('nano');
    expect(tx.status).toBe('confirmed');
    expect(tx.amount).toBe('0.00042');
    expect(tx.fee).toBe('0');
    expect(tx.blockHeight).toBeNull();
    expect(tx.timestamp).toBe(new Date(1798448481 * 1000).toISOString());
    expect(tx.transfers).toEqual([{ from: SENDER, to: ACCOUNT, amount: '0.00042' }]);
  });

  it('reads a send to its link account, keeping 30 decimals exact', async () => {
    const { rpc } = fakeNode();
    const tx = await getNanoTransaction(SEND_HASH, rpc);
    expect(tx.status).toBe('pending');
    expect(tx.timestamp).toBeNull();
    expect(tx.amount).toBe('7000000');
    expect(tx.transfers).toEqual([{ from: ACCOUNT, to: DEST, amount: '7000000' }]);
  });

  it('keeps the receive when the source block cannot be read', async () => {
    const { rpc } = fakeNode({
      block_info: (body) => (body.hash === RECEIVE_HASH ? BLOCKS[RECEIVE_HASH] : { error: 'Block not found' }),
    });
    const tx = await getNanoTransaction(RECEIVE_HASH, rpc);
    expect(tx.transfers).toEqual([{ from: null, to: ACCOUNT, amount: '0.00042' }]);
  });

  it('moves nothing on a representative change', async () => {
    const hash = 'A'.repeat(64);
    const { rpc } = fakeNode({
      block_info: () => ({
        block_account: ACCOUNT,
        amount: '0',
        height: '7',
        confirmed: 'true',
        contents: { type: 'state', link: '0'.repeat(64) },
        subtype: 'change',
      }),
    });
    const tx = await getNanoTransaction(hash, rpc);
    expect(tx.amount).toBe('0');
    expect(tx.transfers).toEqual([]);
  });

  it('is NotFound for an unknown or malformed hash, without asking the node for junk', async () => {
    const { rpc, calls } = fakeNode();
    await expect(getNanoTransaction('B'.repeat(64), rpc)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getNanoTransaction('not-a-hash', rpc)).rejects.toBeInstanceOf(NotFoundError);
    expect(calls).toHaveLength(1);
  });

  it('is Upstream when the node fails or is not configured', async () => {
    const down = async () => {
      throw new Error('Nano RPC not configured (NANO_RPC_URL)');
    };
    await expect(getNanoTransaction(RECEIVE_HASH, down)).rejects.toBeInstanceOf(UpstreamError);
    const { rpc } = fakeNode({ block_info: () => ({ error: 'Unable to parse JSON' }) });
    await expect(getNanoTransaction(RECEIVE_HASH, rpc)).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe('getNanoAddress', () => {
  it('reads the confirmed balance, block count and history', async () => {
    const { rpc } = fakeNode();
    const info = await getNanoAddress(ACCOUNT.replace('nano_', 'xrb_').toUpperCase(), rpc);
    expect(info.address).toBe(ACCOUNT);
    expect(info.balance).toBe('461.871436837026572309136379429831');
    expect(info.txCount).toBe(3236);
    expect(info.transactions.map((t) => t.hash)).toEqual([RECEIVE_HASH, SEND_HASH]);
    expect(info.transactions[0].transfers).toEqual([{ from: SENDER, to: ACCOUNT, amount: '0.00042' }]);
    expect(info.transactions[1].transfers).toEqual([{ from: ACCOUNT, to: DEST, amount: '7000000' }]);
  });

  it('shows an unopened account as empty rather than failing', async () => {
    const { rpc } = fakeNode({
      account_info: () => ({ error: 'Account not found' }),
      receivable: () => ({ blocks: '' }),
    });
    const info = await getNanoAddress(DEST, rpc);
    expect(info).toEqual({ address: DEST, chainId: 'nano', balance: '0', txCount: 0, transactions: [] });
  });

  it('is NotFound for an address whose checksum does not match', async () => {
    const { rpc, calls } = fakeNode();
    const broken = `${ACCOUNT.slice(0, -1)}${ACCOUNT.endsWith('d') ? 'e' : 'd'}`;
    await expect(getNanoAddress(broken, rpc)).rejects.toBeInstanceOf(NotFoundError);
    expect(calls).toHaveLength(0);
  });
});

describe('getNanoBlock and getNanoTipHeight', () => {
  it('reads a block by hash, at its height in its own account chain', async () => {
    const { rpc } = fakeNode();
    const block = await getNanoBlock(RECEIVE_HASH, rpc);
    expect(block).toEqual({
      chainId: 'nano',
      height: 3236,
      hash: RECEIVE_HASH,
      timestamp: new Date(1798448481 * 1000).toISOString(),
      txCount: 1,
      txHashes: [RECEIVE_HASH],
    });
  });

  it('is NotFound for a bare number: Nano has no shared block height', async () => {
    const { rpc, calls } = fakeNode();
    await expect(getNanoBlock('227745508', rpc)).rejects.toBeInstanceOf(NotFoundError);
    expect(calls).toHaveLength(0);
  });

  it('reports the confirmed (cemented) block count as the tip', async () => {
    const { rpc } = fakeNode();
    expect(await getNanoTipHeight(rpc)).toBe(227745508);
  });
});

describe('classifySearch for Nano', () => {
  it('sends a nano_ address to the Nano address page', () => {
    expect(classifySearch(ACCOUNT)).toEqual([{ chainId: 'nano', kind: 'address', value: ACCOUNT }]);
  });

  it('reads the legacy xrb_ prefix as the same account', () => {
    expect(classifySearch(ACCOUNT.replace('nano_', 'xrb_'))).toEqual([
      { chainId: 'nano', kind: 'address', value: ACCOUNT },
    ]);
  });

  it('offers Nano for a 64-hex hash, right after XRP when uppercase', () => {
    const upper = classifySearch(RECEIVE_HASH).map((c) => c.chainId);
    expect(upper.slice(0, 2)).toEqual(['xrp', 'nano']);
    expect(classifySearch(RECEIVE_HASH.toLowerCase()).map((c) => c.chainId)).toContain('nano');
  });
});
