import { describe, expect, it } from 'vitest';
import type { WalletChain } from './identity';
import { recordReceiveBalance } from './receive-balance';

describe('recordReceiveBalance', () => {
  function watcher() {
    const balances = new Map<string, string>();
    return (chain: WalletChain, balance: string, address = 'first') =>
      recordReceiveBalance(balances, { chain, address, balance });
  }

  it('displays the exact increase even when floating point would lose it', () => {
    const read = watcher();
    expect(read('ETH', '1')).toBeNull();
    expect(read('ETH', '1.000000000000000001')).toBe('0.000000000000000001');
    expect(read('USDC_BASE', '0.1')).toBeNull();
    expect(read('USDC_BASE', '0.3')).toBe('0.2');
    expect(read('USDC_ETH', '9007199254.740992')).toBeNull();
    expect(read('USDC_ETH', '9007199254.740993')).toBe('0.000001');
  });

  it('handles scientific notation, tiny units and unchanged amounts', () => {
    const read = watcher();
    expect(read('SOL', '1e-9')).toBeNull();
    expect(read('SOL', '3e-9')).toBe('0.000000002');
    expect(read('SOL', '0.000000003')).toBeNull();
    expect(read('BTC', '0')).toBeNull();
    expect(read('BTC', '1e-8')).toBe('0.00000001');
    expect(read('NANO', '1')).toBeNull();
    expect(read('NANO', '1.' + '0'.repeat(29) + '1')).toBe('0.' + '0'.repeat(29) + '1');
  });

  it('keeps each address and chain separate and tracks decreases', () => {
    const read = watcher();
    expect(read('ETH', '1')).toBeNull();
    expect(read('ETH', '8', 'second')).toBeNull();
    expect(read('POL', '4')).toBeNull();
    expect(read('ETH', '0.9')).toBeNull();
    expect(read('ETH', '1')).toBe('0.1');
    expect(read('ETH', '8.5', 'second')).toBe('0.5');
  });

  it('ignores malformed readings without replacing the baseline', () => {
    const read = watcher();
    expect(read('USDC_SOL', '-1')).toBeNull();
    expect(read('USDC_SOL', '1')).toBeNull();
    for (const bad of ['', 'NaN', '1.1x', ' -0.5', '1e9999', '1e-9999']) {
      expect(read('USDC_SOL', bad)).toBeNull();
    }
    expect(read('USDC_SOL', '1.000001')).toBe('0.000001');
  });
});
