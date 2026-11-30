import { beforeEach, describe, expect, it } from 'vitest';
import { resetNonceLanes, withRelayerNonce } from './nonce-lane';

/** An RPC that keeps reporting the same pending nonce, like a lagging load balancer. */
function laggingRpc(pending: number) {
  return { getTransactionCount: async () => pending };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('withRelayerNonce', () => {
  beforeEach(() => resetNonceLanes());

  it('gives concurrent sends on one relayer distinct, sequential nonces', async () => {
    const rpc = laggingRpc(7);
    const used: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const send = async (nonce: number) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick();
      used.push(nonce);
      inFlight -= 1;
      return nonce;
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => withRelayerNonce('8453:0xabc', rpc, '0xabc', send)),
    );
    expect(results).toEqual([7, 8, 9, 10, 11]);
    expect(new Set(used).size).toBe(5);
    expect(maxInFlight).toBe(1);
  });

  it('reuses the nonce of a send that failed before broadcast', async () => {
    const rpc = laggingRpc(3);
    await expect(
      withRelayerNonce('k', rpc, '0xabc', async () => {
        throw new Error('execution reverted');
      }),
    ).rejects.toThrow('execution reverted');
    await expect(withRelayerNonce('k', rpc, '0xabc', async (n) => n)).resolves.toBe(3);
  });

  it('takes the RPC nonce when it is ahead of the local counter', async () => {
    await withRelayerNonce('k', laggingRpc(1), '0xabc', async (n) => n);
    await expect(withRelayerNonce('k', laggingRpc(10), '0xabc', async (n) => n)).resolves.toBe(10);
  });

  it('keeps separate relayers independent', async () => {
    const rpc = laggingRpc(0);
    const [a, b] = await Promise.all([
      withRelayerNonce('1:0xa', rpc, '0xa', async (n) => n),
      withRelayerNonce('8453:0xa', rpc, '0xa', async (n) => n),
    ]);
    expect([a, b]).toEqual([0, 0]);
  });

  it('does not block the lane after the RPC itself fails', async () => {
    const broken = { getTransactionCount: async () => { throw new Error('25/second request limit reached'); } };
    await expect(withRelayerNonce('k', broken, '0xabc', async (n) => n)).rejects.toThrow('request limit');
    await expect(withRelayerNonce('k', laggingRpc(4), '0xabc', async (n) => n)).resolves.toBe(4);
  });
});
