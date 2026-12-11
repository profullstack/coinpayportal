import { normalizeAddress } from '../compliance/sanctioned-addresses';

/**
 * Wallets CoinPay must never send money to again.
 *
 * Each of these was CoinPay's own (fee wallet, payout wallet, gas relayer) and
 * its key is gone or known to an attacker: the 2026-10-27 dev2 compromise
 * exposed the gen-1 relayer, Anthony's Exodus fee wallets and web wallet
 * d10b1358 (0xCC3b, drained), and the 2026-10-28 treasury was generated on the
 * box after it was rooted, so it was retired, swept on 2026-12-11 and its seed
 * shredded. A payout row, deposit address or config still pointing at one of
 * them would hand the money to whoever holds the key, and it is easy to miss
 * one when repointing (the treasury BCH address survived October because it is
 * stored with a `bitcoincash:` prefix). So the check runs where an address is
 * saved and again at the moment money leaves.
 *
 * Add more at runtime with RETIRED_PAYOUT_ADDRESSES (comma-separated).
 */
export const RETIRED_PAYOUT_ADDRESSES: readonly string[] = [
  // 2026-10-28 treasury, index 0 (fee wallets) — retired, swept 2026-12-11
  '0x03855834c44Ac6cbA8A146EEd568D8Fb3C329ebc',
  'CYYdtYTzsx3yd7HNgJKwTmSsZTqzKdSWBxq5Urzny4C2',
  '1ELaLRTzEZYE2tGv3ADjN6GFvoRjNJsuK2',
  'bitcoincash:qreyrg7ntppw9nd5af5x2m7w3hsmaashpyzwxvmufj',
  'DSAwxVfRTshRfWGBYtZDLaAj3L6hEnvREx',
  'rHcvuAHob2DjP2weNvF6kUm6YhBiNJZiu4',
  'addr1vyjw400hzv3u874yh8j6ezrhh0xw3yywm8alcr8a9mmtwmg6j09sj',
  // 2026-10-28 treasury, index 1 (merchant payouts) — retired, swept 2026-12-11
  '0x3b5366CC2C35eE227Aa8ac409D9A56638CA53FA8',
  'HdDcXrJytuAJZpLkd42iE7RALo26z1fMKEh7p5McEPRY',
  '19d1LpzVVkmFihCwKnKdN9ZEZyAasqsVPJ',
  'bitcoincash:qqcyts7us3jsqtqnrdl3c2gdy88h5n80m5entgyxnm',
  'DGgBj3bn9aCFLFqFham9cW8MQRGRrVvJuC',
  'rwMssyASNkjjoySMR4GmeEmWJ5jkDmdFkB',
  'addr1v96ex2wgwx370np7nw4u42hqy63e73gumvau629rvax4n7cpa034r',
  // Keys exposed in the 2026-10-27 compromise
  '0xA3c90BD23903C63242D6b3e0effB4E6C5583Eb6B', // gen-1 EVM gas relayer
  '0xCC3b072391AE7A8d10cF00DdC5F61DB2cA5541E5', // web wallet d10b1358 payout (drained)
  'CsTWZTbDryjcb229RQ9b7wny5qytH9jwoJy6Lu98xpeF', // Exodus SOL fee wallet
];

export const RETIRED_ADDRESS_ERROR =
  'This wallet is retired: its key is no longer safe, so CoinPay will not send funds to it. Use a current wallet address.';

const builtIn = new Set(RETIRED_PAYOUT_ADDRESSES.map(normalizeAddress));

function fromEnv(): Set<string> {
  const raw = process.env.RETIRED_PAYOUT_ADDRESSES || '';
  return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean).map(normalizeAddress));
}

export function isRetiredAddress(address: string | null | undefined): boolean {
  if (!address || !address.trim()) return false;
  const a = normalizeAddress(address);
  return builtIn.has(a) || fromEnv().has(a);
}
