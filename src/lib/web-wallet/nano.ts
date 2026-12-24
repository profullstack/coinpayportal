/**
 * Nano (XNO) for the non-custodial web wallet.
 *
 * The prepare / sign / broadcast contract:
 *
 *  - PREPARE (server). Nano funds sent to an account are only "receivable"
 *    until the account publishes a receive (or, for a new account, open) block,
 *    and receivable funds cannot be spent. A block hash covers neither the
 *    signature nor the work, so the server can build a whole CHAIN of unsigned
 *    blocks — up to MAX_NANO_RECEIVES receive blocks, each `previous` = hash of
 *    the one before, then (optionally) one send — and fill in proof-of-work for
 *    every block before the client has signed anything. Prepare ALWAYS pockets
 *    the largest confirmed receivables first (up to MAX_NANO_RECEIVES), even
 *    when the confirmed balance would cover the send: it is simpler to verify,
 *    and it means the send path works whether or not the user ever pressed
 *    "Receive pending". A receive-only chain (no send) backs that button.
 *
 *    The unsigned tx also carries `frontier_block`: the contents of the
 *    account's current frontier. Its hash must equal the first block's
 *    `previous`, which authenticates the starting balance. Without it a hostile
 *    server could under-report the balance, and since a Nano send's amount is
 *    (previous balance − new balance), the client would sign away more than it
 *    meant to.
 *
 *  - SIGN (browser, signing.ts). `verifyNanoChain` recomputes every hash,
 *    checks the account, the chain links, the balance arithmetic and (when
 *    known) the recipient + amount, then each hash is signed. The signed_tx is
 *    JSON: `{ type: 'nano', blocks: [{ subtype, hash, block }] }`.
 *
 *  - BROADCAST (server). The submitted blocks must hash to exactly the blocks
 *    prepare stored, and each signature must verify against the account. The
 *    server then publishes the STORED blocks (with the stored work) plus the
 *    submitted signatures, in order. The returned tx hash is the send block's
 *    hash (or the last receive block's, for a receive-only chain).
 *
 * All amounts are BigInt raw (1 XNO = 10^30 raw) and travel as decimal strings;
 * nothing here routes raw through a JS Number.
 *
 * Browser-safe: no server-only imports. RPC/work are injected.
 */

import {
  WORK_THRESHOLD_RECEIVE,
  WORK_THRESHOLD_SEND,
  buildNanoReceiveBlock,
  buildNanoSendBlock,
  bytesToHex,
  createNanoRpc,
  generateNanoWork,
  getNanoAccountState,
  getNanoHistory,
  getNanoReceivable,
  hashNanoStateBlock,
  isValidNanoAddress,
  nanoAddressFromPublicKey,
  nanoPublicKeyFromAddress,
  nanoRepresentativeFor,
  nanoWorkRoot,
  normalizeNanoAddress,
  normalizeNanoBlockHash,
  parseNanoRaw,
  rawToXno,
  verifyNanoSignature,
  xnoToRaw,
  type NanoRpcCall,
  type NanoStateBlock,
  type NanoWorkSource,
} from '@/lib/nano';

export const NANO_EXPLORER_BLOCK = 'https://blocklattice.io/block/';
export const NANO_EXPLORER_ACCOUNT = 'https://blocklattice.io/account/';

/** Receivables pocketed per prepared chain. Each costs one receive work. */
export const MAX_NANO_RECEIVES = 10;

const ZERO_HASH = '0'.repeat(64);

// ──────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────

export type NanoBlockSubtype = 'open' | 'receive' | 'send';

export interface NanoPreparedBlock {
  subtype: NanoBlockSubtype;
  /** Unsigned state block, `work` filled in, no `signature`. */
  block: NanoStateBlock;
  /** hashNanoStateBlock(block), uppercase hex. */
  hash: string;
  /** Raw moved by this block (received or sent), decimal string. */
  amount_raw: string;
}

/** Contents of the account's frontier block, used to authenticate its balance. */
export type NanoFrontierBlock = Omit<NanoStateBlock, 'signature' | 'work'>;

export interface NanoUnsignedTx {
  type: 'nano';
  account: string;
  /** null when the account is unopened (first block is an open block). */
  frontier_block: NanoFrontierBlock | null;
  blocks: NanoPreparedBlock[];
}

export interface NanoSignedTx {
  type: 'nano';
  blocks: { subtype: NanoBlockSubtype; hash: string; block: NanoStateBlock }[];
}

export interface NanoChainExpectation {
  /** The wallet's own address: every block must be for this account. */
  account: string;
  /** If set, the chain must end in exactly this send. */
  send?: { destination: string; amountRaw: bigint };
  /** If true the chain must contain no send at all. */
  receiveOnly?: boolean;
}

export type NanoChainVerdict =
  | { ok: true; startBalanceRaw: bigint; endBalanceRaw: bigint; receivedRaw: bigint; sendHash: string | null }
  | { ok: false; reason: string };

// ──────────────────────────────────────────────
// Verification (shared by signing, the SDK check, and broadcast)
// ──────────────────────────────────────────────

const isZeroHash = (h: string | null | undefined) => !h || /^0+$/.test(h);

/**
 * Check a prepared Nano chain against what the wallet expects. Pure; throws
 * nothing — every problem comes back as `{ ok: false, reason }`.
 */
export function verifyNanoChain(tx: unknown, expect: NanoChainExpectation): NanoChainVerdict {
  const fail = (reason: string): NanoChainVerdict => ({ ok: false, reason });
  try {
    const t = tx as NanoUnsignedTx;
    if (!t || t.type !== 'nano' || !Array.isArray(t.blocks) || t.blocks.length === 0) {
      return fail('not a Nano transaction');
    }
    if (t.blocks.length > MAX_NANO_RECEIVES + 1) return fail('too many blocks');
    const account = normalizeNanoAddress(expect.account);
    if (!isValidNanoAddress(account)) return fail('invalid wallet account');

    // Starting point: authenticated frontier balance, or zero for an open block.
    let prevHash: string;
    let balance: bigint;
    if (t.frontier_block) {
      const fb = t.frontier_block;
      if (normalizeNanoAddress(fb.account) !== account) return fail('frontier block belongs to another account');
      const fbBalance = parseNanoRaw(fb.balance);
      if (fbBalance === null) return fail('frontier balance malformed');
      prevHash = hashNanoStateBlock(fb);
      balance = fbBalance;
    } else {
      prevHash = ZERO_HASH;
      balance = 0n;
    }
    const startBalance = balance;
    let received = 0n;
    let sendHash: string | null = null;

    for (let i = 0; i < t.blocks.length; i++) {
      const pb = t.blocks[i];
      const b = pb?.block;
      if (!b || b.type !== 'state') return fail(`block ${i} is not a state block`);
      if (normalizeNanoAddress(b.account) !== account) return fail(`block ${i} is for another account`);

      const hash = hashNanoStateBlock(b);
      if (normalizeNanoBlockHash(pb.hash) !== hash) return fail(`block ${i} hash does not match its contents`);

      const previous = (b.previous || ZERO_HASH).toUpperCase();
      if (isZeroHash(prevHash)) {
        if (!isZeroHash(previous)) return fail(`block ${i} previous does not match the frontier`);
      } else if (previous !== prevHash) {
        return fail(`block ${i} does not chain onto the block before it`);
      }

      const newBalance = parseNanoRaw(b.balance);
      if (newBalance === null) return fail(`block ${i} balance malformed`);
      const claimed = parseNanoRaw(pb.amount_raw);
      if (claimed === null || claimed <= 0n) return fail(`block ${i} amount malformed`);

      if (pb.subtype === 'open' || pb.subtype === 'receive') {
        if ((pb.subtype === 'open') !== isZeroHash(previous)) return fail(`block ${i} subtype ${pb.subtype} is wrong for its position`);
        if (newBalance <= balance) return fail(`receive block ${i} does not increase the balance`);
        if (newBalance - balance !== claimed) return fail(`receive block ${i} balance moves by a different amount`);
        if (!normalizeNanoBlockHash(b.link)) return fail(`receive block ${i} has no source hash`);
        if (sendHash) return fail('a receive block follows the send');
        received += claimed;
      } else if (pb.subtype === 'send') {
        if (i !== t.blocks.length - 1) return fail('the send must be the last block');
        if (isZeroHash(previous)) return fail('an unopened account cannot send');
        if (newBalance >= balance) return fail('send block does not decrease the balance');
        const sent = balance - newBalance;
        if (sent !== claimed) return fail('send block moves a different amount than it states');
        if (expect.send) {
          const destKey = nanoPublicKeyFromAddress(normalizeNanoAddress(expect.send.destination));
          if (!destKey) return fail('invalid intended recipient');
          if (String(b.link).toUpperCase() !== bytesToHex(destKey)) {
            return fail('send block pays a different recipient');
          }
          if (sent !== expect.send.amountRaw) return fail('send block amount differs from the intended amount');
        }
        sendHash = hash;
      } else {
        return fail(`block ${i} has unknown subtype`);
      }

      prevHash = hash;
      balance = newBalance;
    }

    if (expect.send && !sendHash) return fail('chain has no send block');
    if (expect.receiveOnly && sendHash) return fail('receive-only chain contains a send');
    return { ok: true, startBalanceRaw: startBalance, endBalanceRaw: balance, receivedRaw: received, sendHash };
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'malformed Nano transaction');
  }
}

/** Recipient address of a prepared send block, or null. */
export function nanoSendRecipient(tx: NanoUnsignedTx): string | null {
  const send = tx.blocks?.find((b) => b.subtype === 'send');
  if (!send) return null;
  try {
    const hex = String(send.block.link);
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return nanoAddressFromPublicKey(bytes);
  } catch {
    return null;
  }
}

// ──────────────────────────────────────────────
// Prepare (server)
// ──────────────────────────────────────────────

export interface PrepareNanoInput {
  account: string;
  /** Omit for a receive-only chain. */
  send?: { destination: string; amountRaw: bigint };
  maxReceives?: number;
}

export interface PrepareNanoDeps {
  rpc?: NanoRpcCall;
  /** Work source; defaults to the node / NANO_WORK_URL via generateNanoWork. */
  work?: NanoWorkSource;
}

/** Fetch the frontier block's contents (json_block) for balance authentication. */
async function fetchFrontierBlock(hash: string, rpc: NanoRpcCall): Promise<NanoFrontierBlock> {
  const info = await rpc({ action: 'block_info', hash, json_block: 'true' });
  const c = info?.contents;
  if (!c || c.type !== 'state') {
    throw new Error('Nano frontier is not a state block; this account cannot be spent from here');
  }
  return {
    type: 'state',
    account: normalizeNanoAddress(String(c.account)),
    previous: String(c.previous || ZERO_HASH).toUpperCase(),
    representative: normalizeNanoAddress(String(c.representative)),
    balance: String(c.balance),
    link: String(c.link).toUpperCase(),
  };
}

/**
 * Build the unsigned chain: receives first (largest confirmed receivables, up
 * to `maxReceives`), then the send if one was asked for. Work is filled in for
 * every block. Throws `NanoPrepareError` for user-facing refusals.
 */
export async function prepareNanoUnsignedTx(input: PrepareNanoInput, deps: PrepareNanoDeps = {}): Promise<NanoUnsignedTx> {
  const rpc = deps.rpc ?? createNanoRpc();
  const work = deps.work ?? ((root: string, threshold: bigint) => generateNanoWork(root, threshold, rpc));
  const account = normalizeNanoAddress(input.account);
  if (!isValidNanoAddress(account)) throw new NanoPrepareError('Invalid Nano account', 'INVALID_ADDRESS');

  const state = await getNanoAccountState(account, rpc);
  const receivables = (await getNanoReceivable(account, rpc, 50))
    .filter((r) => r.amountRaw > 0n)
    .sort((a, b) => (a.amountRaw === b.amountRaw ? 0 : a.amountRaw > b.amountRaw ? -1 : 1))
    .slice(0, input.maxReceives ?? MAX_NANO_RECEIVES);

  let frontierBlock: NanoFrontierBlock | null = null;
  let previous: string | null = null;
  let balance = 0n;
  let representative = nanoRepresentativeFor(account);
  if (state.opened && state.frontier) {
    frontierBlock = await fetchFrontierBlock(state.frontier, rpc);
    if (hashNanoStateBlock(frontierBlock) !== state.frontier.toUpperCase()) {
      throw new Error('Nano node returned a frontier block that does not hash to the frontier');
    }
    previous = state.frontier.toUpperCase();
    balance = parseNanoRaw(frontierBlock.balance) ?? 0n;
    representative = state.representative || frontierBlock.representative || representative;
  }

  const blocks: NanoPreparedBlock[] = [];
  for (const r of receivables) {
    const block = buildNanoReceiveBlock({
      account,
      previous,
      representative,
      currentBalanceRaw: balance,
      sourceHash: r.hash,
      amountRaw: r.amountRaw,
    });
    const subtype: NanoBlockSubtype = previous ? 'receive' : 'open';
    block.work = await work(nanoWorkRoot(block), WORK_THRESHOLD_RECEIVE);
    const hash = hashNanoStateBlock(block);
    blocks.push({ subtype, block, hash, amount_raw: r.amountRaw.toString() });
    previous = hash;
    balance += r.amountRaw;
  }

  if (input.send) {
    if (!isValidNanoAddress(normalizeNanoAddress(input.send.destination))) {
      throw new NanoPrepareError('Invalid recipient address', 'INVALID_ADDRESS');
    }
    if (input.send.amountRaw <= 0n) throw new NanoPrepareError('Invalid amount', 'INVALID_AMOUNT');
    if (!previous || input.send.amountRaw > balance) {
      throw new NanoPrepareError(
        `Insufficient balance: ${rawToXno(balance)} XNO available after receiving pending funds, ${rawToXno(input.send.amountRaw)} XNO requested`,
        'INSUFFICIENT_BALANCE',
      );
    }
    const block = buildNanoSendBlock({
      account,
      previous,
      representative,
      currentBalanceRaw: balance,
      destination: input.send.destination,
      amountRaw: input.send.amountRaw,
    });
    block.work = await work(nanoWorkRoot(block), WORK_THRESHOLD_SEND);
    blocks.push({ subtype: 'send', block, hash: hashNanoStateBlock(block), amount_raw: input.send.amountRaw.toString() });
  } else if (blocks.length === 0) {
    throw new NanoPrepareError('Nothing to receive', 'NOTHING_TO_RECEIVE');
  }

  return { type: 'nano', account, frontier_block: frontierBlock, blocks };
}

export class NanoPrepareError extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = 'NanoPrepareError';
  }
}

/** Parse a human XNO amount to raw, or null. */
export function parseXno(amount: string | number): bigint | null {
  try {
    return xnoToRaw(typeof amount === 'number' ? amount : String(amount));
  } catch {
    return null;
  }
}

// ──────────────────────────────────────────────
// Sign (client)
// ──────────────────────────────────────────────

/**
 * Sign every block of a verified chain. `sign` maps a block hash to its
 * signature (signing.ts passes signNanoBlockHash bound to the key).
 */
export function signNanoChain(tx: NanoUnsignedTx, sign: (hashHex: string) => string): NanoSignedTx {
  return {
    type: 'nano',
    blocks: tx.blocks.map((pb) => ({
      subtype: pb.subtype,
      hash: pb.hash,
      block: { ...pb.block, signature: sign(pb.hash) },
    })),
  };
}

// ──────────────────────────────────────────────
// Broadcast (server)
// ──────────────────────────────────────────────

/**
 * Bind a submitted signed chain to the stored prepared chain. Returns the
 * blocks to publish: the STORED block contents (incl. stored work) with the
 * submitted signature, after checking each signature against the account.
 */
export function bindNanoSignedTx(
  signedTxJson: string,
  prepared: NanoUnsignedTx,
): { ok: true; blocks: { subtype: NanoBlockSubtype; block: NanoStateBlock; hash: string }[] } | { ok: false; reason: string } {
  let signed: NanoSignedTx;
  try {
    signed = JSON.parse(signedTxJson);
  } catch {
    return { ok: false, reason: 'signed_tx is not JSON' };
  }
  if (!signed || signed.type !== 'nano' || !Array.isArray(signed.blocks)) {
    return { ok: false, reason: 'signed_tx is not a Nano transaction' };
  }
  if (!prepared || prepared.type !== 'nano' || !Array.isArray(prepared.blocks)) {
    return { ok: false, reason: 'prepared transaction is not a Nano transaction' };
  }
  if (signed.blocks.length !== prepared.blocks.length) {
    return { ok: false, reason: `signed ${signed.blocks.length} blocks, prepared ${prepared.blocks.length}` };
  }
  const out: { subtype: NanoBlockSubtype; block: NanoStateBlock; hash: string }[] = [];
  for (let i = 0; i < prepared.blocks.length; i++) {
    const p = prepared.blocks[i];
    const s = signed.blocks[i];
    let submittedHash: string;
    try {
      submittedHash = hashNanoStateBlock(s.block);
    } catch {
      return { ok: false, reason: `block ${i} is malformed` };
    }
    const preparedHash = hashNanoStateBlock(p.block);
    if (submittedHash !== preparedHash || normalizeNanoBlockHash(p.hash) !== preparedHash) {
      return { ok: false, reason: `block ${i} differs from the prepared block` };
    }
    const sig = String(s.block.signature ?? '');
    if (!/^[0-9a-fA-F]{128}$/.test(sig) || !verifyNanoSignature(preparedHash, sig, p.block.account)) {
      return { ok: false, reason: `block ${i} signature is invalid` };
    }
    out.push({ subtype: p.subtype, hash: preparedHash, block: { ...p.block, signature: sig.toUpperCase() } });
  }
  return { ok: true, blocks: out };
}

// ──────────────────────────────────────────────
// Balance + history (server)
// ──────────────────────────────────────────────

/**
 * Spendable XNO: confirmed balance + confirmed receivable. Everything
 * receivable is spendable because prepare pockets it before sending.
 */
export async function fetchNanoBalance(address: string, rpc: NanoRpcCall = createNanoRpc()): Promise<string> {
  const s = await getNanoAccountState(address, rpc);
  return rawToXno(s.balanceRaw + s.receivableRaw);
}

export interface NanoWalletHistoryEntry {
  /**
   * Incoming entries (receivable AND received) are keyed by the SENDER's send
   * block hash, so a pending receivable and the receive that later pockets it
   * are one row. Outgoing entries use our own send block hash.
   */
  txHash: string;
  direction: 'incoming' | 'outgoing';
  amount: string; // XNO decimal string
  amountRaw: string;
  fromAddress: string;
  toAddress: string;
  status: 'confirmed' | 'pending';
  height: number | null;
  timestamp: string; // ISO
}

/**
 * History: confirmed sends/receives from account_history, plus receivables
 * as pending incoming. A second, raw account_history call supplies each
 * receive block's `link` (= the source send hash).
 */
export async function fetchNanoWalletHistory(
  address: string,
  rpc: NanoRpcCall = createNanoRpc(),
  count = 50,
): Promise<NanoWalletHistoryEntry[]> {
  const account = normalizeNanoAddress(address);
  const [history, receivable, raw] = await Promise.all([
    getNanoHistory(account, rpc, count).catch((e) => {
      if (/not found/i.test(String(e?.message))) return [];
      throw e;
    }),
    getNanoReceivable(account, rpc, count).catch(() => []),
    rpc({ action: 'account_history', account, count: String(count), raw: 'true' }).catch(() => null),
  ]);

  const linkByHash = new Map<string, string>();
  for (const h of Array.isArray(raw?.history) ? raw.history : []) {
    const link = normalizeNanoBlockHash(h?.link);
    if (h?.hash && link) linkByHash.set(String(h.hash).toUpperCase(), link);
  }

  const now = new Date().toISOString();
  const out: NanoWalletHistoryEntry[] = [];
  for (const h of history) {
    const ts = h.timestamp ? new Date(h.timestamp * 1000).toISOString() : now;
    if (h.type === 'send') {
      out.push({
        txHash: h.hash,
        direction: 'outgoing',
        amount: rawToXno(h.amountRaw),
        amountRaw: h.amountRaw.toString(),
        fromAddress: account,
        toAddress: h.account ? normalizeNanoAddress(h.account) : 'unknown',
        status: h.confirmed ? 'confirmed' : 'pending',
        height: h.height || null,
        timestamp: ts,
      });
    } else {
      out.push({
        txHash: linkByHash.get(h.hash) ?? h.hash,
        direction: 'incoming',
        amount: rawToXno(h.amountRaw),
        amountRaw: h.amountRaw.toString(),
        fromAddress: h.account ? normalizeNanoAddress(h.account) : 'unknown',
        toAddress: account,
        status: h.confirmed ? 'confirmed' : 'pending',
        height: h.height || null,
        timestamp: ts,
      });
    }
  }
  const seen = new Set(out.map((e) => e.txHash));
  for (const r of receivable) {
    if (r.amountRaw <= 0n || seen.has(r.hash)) continue;
    out.push({
      txHash: r.hash,
      direction: 'incoming',
      amount: rawToXno(r.amountRaw),
      amountRaw: r.amountRaw.toString(),
      fromAddress: r.source ? normalizeNanoAddress(r.source) : 'unknown',
      toAddress: account,
      status: 'pending',
      height: null,
      timestamp: now,
    });
  }
  return out;
}

/** Is this block confirmed (cemented)? null when the node does not know it. */
export async function isNanoBlockConfirmed(hash: string, rpc: NanoRpcCall = createNanoRpc()): Promise<boolean | null> {
  const h = normalizeNanoBlockHash(hash);
  if (!h) return null;
  try {
    const info = await rpc({ action: 'block_info', hash: h, json_block: 'true' });
    if (!info || info.error) return null;
    return info.confirmed === true || info.confirmed === 'true';
  } catch {
    return null;
  }
}
