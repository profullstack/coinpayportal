import type { Balance } from '../wallet-sdk/types';
import { chainDecimals, formatUnits, toUnits } from './spendable';

/**
 * Track an address's last valid balance. Only report a positive change
 * between two observations, in the display units of the selected asset.
 */
export function recordReceiveBalance(
  balances: Map<string, string>,
  { chain, address, balance }: Pick<Balance, 'chain' | 'address' | 'balance'>,
): string | null {
  // Bound exponent expansion in toUnits before processing a wallet response.
  if (typeof balance !== 'string' || /^\s*-|[eE][+-]?\d{4,}/.test(balance)) return null;
  const decimals = chainDecimals(chain);
  const current = toUnits(balance, decimals);
  if (current === null) return null;

  const key = `${chain}:${address}`;
  const previous = balances.get(key);
  balances.set(key, balance);
  if (previous === undefined) return null;

  const before = toUnits(previous, decimals);
  return before !== null && current > before ? formatUnits(current - before, decimals) : null;
}
