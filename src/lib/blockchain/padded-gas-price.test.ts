import { describe, expect, it } from 'vitest';
import { paddedLegacyGasPrice } from './providers';

describe('paddedLegacyGasPrice', () => {
  it('adds 50% headroom to the quote', () => {
    expect(paddedLegacyGasPrice(54_400_000n)).toBe(81_600_000n);
    expect(paddedLegacyGasPrice(3n)).toBe(5n); // rounds up
  });
  it('clears the base fee seen on 2026-12-11 (quote 0.0544 gwei, base up to 0.08)', () => {
    expect(paddedLegacyGasPrice(54_400_000n) > 80_000_000n).toBe(true);
  });
  it('falls back to 20 gwei (+50%) when the node gives no quote', () => {
    expect(paddedLegacyGasPrice(null)).toBe(30_000_000_000n);
    expect(paddedLegacyGasPrice(0n)).toBe(30_000_000_000n);
  });
});
