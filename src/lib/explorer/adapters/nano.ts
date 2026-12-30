/**
 * Nano (XNO), read from the node the Nano payment code already uses
 * (`NANO_RPC_URL`, via `createNanoRpc` in src/lib/nano), so the explorer and
 * the payment monitor never disagree about what the ledger says.
 *
 * Nano is a block lattice: every account has its own chain, and each block is
 * one transaction (a send, a receive, or a representative change). So:
 *
 *   - a transaction is a block, looked up by its 64-hex hash (`block_info`);
 *   - there are no numbered blocks shared by everyone. The block page takes a
 *     block hash, and a bare number is not a Nano block;
 *   - the tip height is the number of blocks the network has confirmed
 *     (`block_count`'s `cemented`);
 *   - there is no fee: Nano transactions are feeless, so `fee` is "0".
 */

import {
  NANO_DECIMALS,
  createNanoRpc,
  getNanoAccountState,
  isValidNanoAddress,
  normalizeNanoAddress,
  normalizeNanoBlockHash,
  parseNanoRaw,
} from '@/lib/nano';
import type { NanoRpcCall } from '@/lib/nano';
import { NotFoundError, UpstreamError } from '../types';
import type { ExplorerAddress, ExplorerBlock, ExplorerTransaction } from '../types';
import { fromBaseUnits } from '../units';

const MAX_TXS = 25;

/**
 * One RPC call with the explorer's error contract: a node answering "not
 * found" is a NotFoundError (the page 404s), anything else -- no node
 * configured, HTTP failure, timeout, another node error -- is an UpstreamError.
 */
async function call(rpc: NanoRpcCall, body: Record<string, unknown>): Promise<any> {
  let res: any;
  try {
    res = await rpc(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/not found/i.test(message)) throw new NotFoundError(message);
    throw new UpstreamError(message);
  }
  if (res && typeof res === 'object' && res.error) {
    const message = String(res.error);
    if (/not found/i.test(message)) throw new NotFoundError(message);
    throw new UpstreamError(message);
  }
  return res;
}

function xno(raw: bigint): string {
  return fromBaseUnits(raw, NANO_DECIMALS);
}

/** `local_timestamp` is seconds; "0" or missing (old blocks) means unknown. */
function isoTime(seconds: unknown): string | null {
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null;
}

function isConfirmed(value: unknown): boolean {
  // Nodes that predate the field do not report it; their history is old enough
  // to be confirmed, which is also how src/lib/nano reads account_history.
  return value === undefined || value === true || value === 'true';
}

function account(value: unknown): string | null {
  return typeof value === 'string' && value ? normalizeNanoAddress(value) : null;
}

/** The account that sent the block a receive pocketed, or null if unknown. */
async function senderOf(rpc: NanoRpcCall, sourceHash: unknown): Promise<string | null> {
  const hash = normalizeNanoBlockHash(sourceHash);
  if (!hash) return null;
  try {
    const source = await call(rpc, { action: 'block_info', json_block: 'true', hash });
    return account(source?.block_account);
  } catch {
    // The receive itself is real; a pruned or slow source lookup must not
    // take its page down.
    return null;
  }
}

export async function getNanoTransaction(
  hash: string,
  rpc: NanoRpcCall = createNanoRpc()
): Promise<ExplorerTransaction> {
  const h = normalizeNanoBlockHash(hash);
  if (!h) throw new NotFoundError('Not a Nano block hash');
  const info = await call(rpc, { action: 'block_info', json_block: 'true', hash: h });

  const owner = account(info.block_account);
  const contents = info.contents ?? {};
  // State blocks carry `subtype`; legacy blocks only their own `type`.
  const kind = String(info.subtype ?? contents.type ?? '');
  const amount = xno(parseNanoRaw(info.amount) ?? 0n);

  let transfers: ExplorerTransaction['transfers'] = [];
  let moved = '0';
  if (kind === 'send') {
    moved = amount;
    transfers = [{ from: owner, to: account(contents.link_as_account ?? contents.destination), amount }];
  } else if (kind === 'receive' || kind === 'open') {
    moved = amount;
    // A receive's link is the hash of the send it pockets.
    const from = await senderOf(rpc, contents.link ?? contents.source);
    transfers = [{ from, to: owner, amount }];
  }
  // change and epoch blocks move no funds.

  return {
    hash: h,
    chainId: 'nano',
    status: isConfirmed(info.confirmed) ? 'confirmed' : 'pending',
    // `height` is the block's place in its own account's chain, not a block
    // anyone else shares, so there is no block page to link it to.
    blockHeight: null,
    timestamp: isoTime(info.local_timestamp),
    confirmations: null,
    fee: '0',
    amount: moved,
    transfers,
  };
}

export async function getNanoAddress(
  address: string,
  rpc: NanoRpcCall = createNanoRpc()
): Promise<ExplorerAddress> {
  const acct = normalizeNanoAddress(address);
  if (!isValidNanoAddress(acct)) throw new NotFoundError('Not a Nano address');

  let state: Awaited<ReturnType<typeof getNanoAccountState>>;
  try {
    state = await getNanoAccountState(acct, rpc);
  } catch (err) {
    throw new UpstreamError(err instanceof Error ? err.message : String(err));
  }
  if (!state.opened) {
    // A valid address with no blocks yet: nothing has been received into it.
    return { address: acct, chainId: 'nano', balance: '0', txCount: 0, transactions: [] };
  }

  const res = await call(rpc, { action: 'account_history', account: acct, count: String(MAX_TXS) });
  const history: any[] = Array.isArray(res?.history) ? res.history : [];
  const transactions: ExplorerTransaction[] = history
    .filter((h) => h.type === 'send' || h.type === 'receive')
    .map((h) => {
      const amount = xno(parseNanoRaw(h.amount) ?? 0n);
      const other = account(h.account);
      return {
        hash: String(h.hash).toUpperCase(),
        chainId: 'nano',
        status: isConfirmed(h.confirmed) ? ('confirmed' as const) : ('pending' as const),
        blockHeight: null,
        timestamp: isoTime(h.local_timestamp),
        confirmations: null,
        fee: '0',
        amount,
        transfers: [
          h.type === 'send' ? { from: acct, to: other, amount } : { from: other, to: acct, amount },
        ],
      };
    });

  return {
    address: acct,
    chainId: 'nano',
    balance: xno(state.balanceRaw),
    txCount: state.blockCount,
    transactions,
  };
}

export async function getNanoBlock(
  ref: string,
  rpc: NanoRpcCall = createNanoRpc()
): Promise<ExplorerBlock> {
  const h = normalizeNanoBlockHash(ref);
  if (!h) {
    throw new NotFoundError(
      'Nano blocks are addressed by hash: each account has its own chain, so there is no shared block height'
    );
  }
  const info = await call(rpc, { action: 'block_info', json_block: 'true', hash: h });
  const height = Number(info.height);
  return {
    chainId: 'nano',
    height: Number.isFinite(height) ? height : 0,
    hash: h,
    timestamp: isoTime(info.local_timestamp),
    txCount: 1,
    txHashes: [h],
  };
}

/** Blocks the network has confirmed, the closest thing Nano has to a tip height. */
export async function getNanoTipHeight(rpc: NanoRpcCall = createNanoRpc()): Promise<number> {
  const res = await call(rpc, { action: 'block_count' });
  const n = Number(res?.cemented ?? res?.count);
  if (!Number.isFinite(n)) throw new UpstreamError('No block count');
  return n;
}
