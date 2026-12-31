/**
 * NANO signing in the extension: the server prepares a chain of state blocks
 * (receives first, then the send) and the extension signs it only after
 * checking it, as the web wallet does.
 */

import { describe, it, expect } from 'vitest';
import {
  hashNanoStateBlock,
  nanoAddressFromPrivateKey,
  nanoBytesToHex,
  nanoPublicKeyFromAddress,
  verifyNanoSignature,
  xnoToRaw,
} from '@profullstack/coinpay/nano';

import { signTransaction, type NanoUnsignedTx, type NanoStateBlockData } from '../signing.js';
import { derivePrivateKey, derivePrivateKeyHex } from '../private-keys.js';
import { seedFromMnemonic } from '../derivation.js';

// A published BIP-39 test vector — never used for real funds.
const SEED = seedFromMnemonic(
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
);
const KEY_HEX = derivePrivateKeyHex(SEED, 'NANO', 0);
const ACCOUNT = nanoAddressFromPrivateKey(derivePrivateKey(SEED, 'NANO', 0));
const OTHER = nanoAddressFromPrivateKey(derivePrivateKey(SEED, 'NANO', 1));
const DEST = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
const ZERO = '0'.repeat(64);
const SOURCE = 'A'.repeat(64);

const raw = (xno: string) => xnoToRaw(xno).toString();
const linkTo = (address: string) => nanoBytesToHex(nanoPublicKeyFromAddress(address)!);

function block(previous: string, balance: string, link: string, account = ACCOUNT): NanoStateBlockData {
  return { type: 'state', account, previous, representative: ACCOUNT, balance: raw(balance), link };
}

const FRONTIER = block('B'.repeat(64), '5', ZERO);

/** Frontier 5 XNO -> receive 1 -> send 2.5 to DEST, ending at 3.5. */
function receiveThenSend(): NanoUnsignedTx {
  const receive = block(hashNanoStateBlock(FRONTIER), '6', SOURCE);
  const send = block(hashNanoStateBlock(receive), '3.5', linkTo(DEST));
  return {
    type: 'nano',
    account: ACCOUNT,
    frontier_block: FRONTIER,
    blocks: [
      { subtype: 'receive', block: receive, hash: hashNanoStateBlock(receive) },
      { subtype: 'send', block: send, hash: hashNanoStateBlock(send) },
    ],
  };
}

const intent = { to_address: DEST, amount: '2.5' };

describe('signTransaction (nano)', () => {
  it('signs every block of a checked chain and returns the broadcast JSON', async () => {
    const tx = receiveThenSend();
    const result = await signTransaction({ unsigned_tx: tx, privateKey: KEY_HEX, expected: intent });
    expect(result.format).toBe('json');

    const signed = JSON.parse(result.signed_tx);
    expect(signed.type).toBe('nano');
    expect(signed.blocks.map((b: { subtype: string }) => b.subtype)).toEqual(['receive', 'send']);
    signed.blocks.forEach((entry: { hash: string; block: NanoStateBlockData }, i: number) => {
      expect(entry.hash).toBe(tx.blocks[i]!.hash);
      expect(verifyNanoSignature(entry.hash, entry.block.signature!, ACCOUNT)).toBe(true);
    });
  });

  it('signs a receive-only open chain for an unopened account', async () => {
    const open = block(ZERO, '1', SOURCE);
    const tx: NanoUnsignedTx = {
      type: 'nano',
      account: ACCOUNT,
      frontier_block: null,
      blocks: [{ subtype: 'open', block: open, hash: hashNanoStateBlock(open) }],
    };
    const signed = JSON.parse((await signTransaction({ unsigned_tx: tx, privateKey: KEY_HEX })).signed_tx);
    expect(verifyNanoSignature(signed.blocks[0].hash, signed.blocks[0].block.signature, ACCOUNT)).toBe(true);
  });

  it('refuses a send without the intended recipient and amount', async () => {
    await expect(signTransaction({ unsigned_tx: receiveThenSend(), privateKey: KEY_HEX })).rejects.toThrow(
      /intended recipient/,
    );
  });

  it('refuses a send to another recipient or of another amount', async () => {
    await expect(
      signTransaction({ unsigned_tx: receiveThenSend(), privateKey: KEY_HEX, expected: { ...intent, to_address: OTHER } }),
    ).rejects.toThrow(/destination/);
    await expect(
      signTransaction({ unsigned_tx: receiveThenSend(), privateKey: KEY_HEX, expected: { ...intent, amount: '2.4' } }),
    ).rejects.toThrow(/expected/);
  });

  it('refuses a chain that does not build on the reported frontier', async () => {
    const tx = receiveThenSend();
    tx.frontier_block = block('C'.repeat(64), '5', ZERO);
    await expect(signTransaction({ unsigned_tx: tx, privateKey: KEY_HEX, expected: intent })).rejects.toThrow(
      /frontier/,
    );
  });

  it('refuses a chain for another account', async () => {
    const tx = receiveThenSend();
    tx.account = OTHER;
    await expect(signTransaction({ unsigned_tx: tx, privateKey: KEY_HEX, expected: intent })).rejects.toThrow(
      /not for this wallet/,
    );
  });

  it('refuses a block whose claimed hash is not its own', async () => {
    const tx = receiveThenSend();
    tx.blocks[1]!.hash = 'D'.repeat(64);
    await expect(signTransaction({ unsigned_tx: tx, privateKey: KEY_HEX, expected: intent })).rejects.toThrow(
      /does not match/,
    );
  });
});
