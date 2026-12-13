import { describe, it, expect } from 'vitest';
import { ethers } from 'ethers';
import { relayerWarnBelowWei, sweepCostWei } from './relayer-health';

const gwei = (n: string) => ethers.parseUnits(n, 'gwei');

describe('relayerWarnBelowWei', () => {
  it('does not call a 0.00337 ETH Ethereum relayer low at 0.06 gwei (2026-12-13 false alarm)', () => {
    // RPC skipped eth_maxPriorityFeePerGas, so ethers priced maxFee at 2x base + 1 gwei.
    const fee = { gasPrice: gwei('0.0635'), maxFeePerGas: gwei('1.127') };
    const warn = relayerWarnBelowWei(fee);
    expect(warn).toBeLessThan(ethers.parseEther('0.0033695'));
    expect(warn).toBeLessThan(ethers.parseEther('0.0048'));
  });

  it('never drops below one sweep at the ceiling, so a send is always affordable', () => {
    const fee = { gasPrice: gwei('0.05'), maxFeePerGas: gwei('5') };
    expect(relayerWarnBelowWei(fee)).toBe(sweepCostWei(gwei('5')));
  });

  it('warns at ten padded sweeps when gas is steady', () => {
    const fee = { gasPrice: gwei('30'), maxFeePerGas: gwei('60') };
    expect(relayerWarnBelowWei(fee)).toBe(sweepCostWei(gwei('45')) * 10n);
  });

  it('falls back to whichever fee field exists', () => {
    expect(relayerWarnBelowWei({ gasPrice: gwei('2'), maxFeePerGas: null })).toBe(sweepCostWei(gwei('3')) * 10n);
    expect(relayerWarnBelowWei({ gasPrice: null, maxFeePerGas: gwei('2') })).toBe(sweepCostWei(gwei('3')) * 10n);
  });
});
