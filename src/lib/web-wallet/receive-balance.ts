import type { Balance } from '../wallet-sdk/types';
import { chainDecimals, formatUnits, toUnits } from './spendable';

export interface ReceiveObservation {
  units: bigint;
  time: number;
}

/**
 * Track an address's last valid balance. Only report a positive change
 * between two observations, in the display units of the selected asset.
 */
export function recordReceiveBalance(
  balances: Map<string, ReceiveObservation>,
  { chain, address, balance, updatedAt }: Balance,
): string | null {
  // Bound exponent expansion in toUnits before processing a wallet response.
  if (typeof balance !== 'string' || /^\s*-|[eE][+-]?\d{4,}/.test(balance)) return null;
  const decimals = chainDecimals(chain);
  const current = toUnits(balance, decimals);
  if (current === null) return null;

  const key = `${chain}:${address}`;
  const previous = balances.get(key);
  // A refresh failure can return a cached value, even with refresh enabled.
  const time = Date.parse(updatedAt);
  if (!Number.isFinite(time) || (previous && time <= previous.time)) return null;

  balances.set(key, { units: current, time });
  return previous && current > previous.units ? formatUnits(current - previous.units, decimals) : null;
}
