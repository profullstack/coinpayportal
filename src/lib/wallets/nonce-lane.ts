/**
 * One broadcast at a time per relayer account, each with its own nonce.
 *
 * Every settle used to build a fresh wallet and let ethers read the pending
 * nonce from the RPC at send time. Two settles in the same second read the
 * same nonce: one lands, the other fails with "nonce has already been used" /
 * "nonce too low", or both race and one gets "replacement fee too low". On
 * 2026-11-18 a burst of x402 settles on Base lost ~100 payments that way.
 *
 * The lane serialises the *broadcast* (not the wait for a receipt) per
 * `key`, and hands out max(pending nonce from the RPC, the next nonce this
 * process already used), so a lagging load-balanced RPC cannot hand the same
 * nonce out twice. A send that throws resets the local counter, because a
 * transaction that never went out did not consume its nonce.
 */

interface NonceSource {
  getTransactionCount(address: string, blockTag: 'pending'): Promise<number>;
}

const lanes = new Map<string, Promise<void>>();
const nextNonce = new Map<string, number>();

export async function withRelayerNonce<T>(
  key: string,
  provider: NonceSource,
  address: string,
  send: (nonce: number) => Promise<T>,
): Promise<T> {
  const previous = lanes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  lanes.set(key, tail);

  await previous;
  try {
    const pending = await provider.getTransactionCount(address, 'pending');
    const nonce = Math.max(pending, nextNonce.get(key) ?? 0);
    try {
      const result = await send(nonce);
      nextNonce.set(key, nonce + 1);
      return result;
    } catch (error) {
      nextNonce.delete(key);
      throw error;
    }
  } finally {
    release();
    if (lanes.get(key) === tail) lanes.delete(key);
  }
}

/** Test hook: forget every lane and counter. */
export function resetNonceLanes(): void {
  lanes.clear();
  nextNonce.clear();
}
