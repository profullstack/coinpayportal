import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { deriveKeyForChain } from './keys';
import { encodePayload, parseProofRequest, proofMessage, proveAddresses } from './ownership-proof';

// The published BIP-39 test phrase, never a real wallet.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const now = Date.UTC(2026, 11, 24), base = { v: 1, client_id: 'cp_6dfd08de58f4a4a6b360130c', account: 'acme', code: 'ab'.repeat(12), expires: now + 3600e3 };
const ETH = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94', APP = 'https://app.example';
const parse = (o: object) => parseProofRequest('#' + encodePayload({ ...base, addresses: [{ chain: 'ethereum', address: ETH }], ...o }), now);

describe('wallet ownership proofs', () => {
  it('refuses malformed, expired and far-future requests', () => {
    expect(parse({}).account).toBe('acme');
    for (const o of [{ v: 2 }, { client_id: 'x' }, { account: 'a\nApp: https://evil' }, { code: 'zz' }, { expires: now - 1 }, { expires: now + 864e5 }, { addresses: [] }, { addresses: [{ chain: 'dogecoin', address: ETH }] }, { addresses: [{ chain: 'ethereum', address: `${ETH}\nx` }] }, { addresses: [{ chain: 'constructor', address: ETH }] }]) {
      expect(() => parse(o), JSON.stringify(o)).toThrow();
    }
    expect(() => parseProofRequest('#nonsense', now)).toThrow();
  });

  it('signs only for addresses the wallet holds, with signatures that verify', async () => {
    const btc = (await deriveKeyForChain(PHRASE, 'BTC', 1)), sol = await deriveKeyForChain(PHRASE, 'SOL', 0), stranger = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
    const r = parse({ addresses: [{ chain: 'ethereum', address: ETH.toLowerCase() }, { chain: 'bitcoin', address: btc.address }, { chain: 'solana', address: sol.address }, { chain: 'ethereum', address: stranger }] });
    const { proofs, missing } = await proveAddresses(PHRASE, r, APP);
    expect(proofs.map((p) => p.chain)).toEqual(['ethereum', 'bitcoin', 'solana']);
    expect(missing).toEqual([{ chain: 'ethereum', address: stranger }]);

    const m = new TextEncoder().encode(proofMessage({ app: APP, ...r, chain: 'ethereum', address: ETH.toLowerCase() }));
    const digest = keccak_256(new Uint8Array([...new TextEncoder().encode(`\x19Ethereum Signed Message:\n${m.length}`), ...m]));
    const sig = Buffer.from(proofs[0].signature.slice(2), 'hex');
    const key = secp256k1.Point.fromBytes(secp256k1.recoverPublicKey(new Uint8Array([sig[64] - 27, ...sig.subarray(0, 64)]), digest, { prehash: false })).toBytes(false);
    expect('0x' + Buffer.from(keccak_256(key.slice(1)).slice(-20)).toString('hex')).toBe(ETH.toLowerCase());

    const sm = new TextEncoder().encode(proofMessage({ app: APP, ...r, chain: 'solana', address: sol.address }));
    const pub = ed25519.getPublicKey(Uint8Array.from(Buffer.from(sol.privateKey, 'hex')).slice(0, 32));
    expect(ed25519.verify(Uint8Array.from(Buffer.from(proofs[2].signature.slice(2), 'hex')), sm, pub)).toBe(true);
    expect(Buffer.from(proofs[1].signature, 'base64')).toHaveLength(65);
  });

  it('names the app in the signed text', () => {
    expect(proofMessage({ app: APP, account: 'acme', chain: 'solana', address: 'x', code: 'c', expires: now })).toContain('App: https://app.example\nAccount: acme');
  });
});
