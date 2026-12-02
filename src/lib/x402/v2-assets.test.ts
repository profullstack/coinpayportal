import { describe, expect, it } from 'vitest';
import { V2_SETTLEMENT_ASSETS, findV2SettlementAsset } from './v2-assets';
import { V2_METHODS } from '../../../packages/sdk/src/x402-v2.js';

describe('V2_SETTLEMENT_ASSETS', () => {
  it('is exactly what the SDK offers in its 402 responses', () => {
    const sdk = Object.values(V2_METHODS as Record<string, { network: string; asset: string; decimals: number }>)
      .map((m) => `${Number(m.network.split(':')[1])}:${m.asset.toLowerCase()}:${m.decimals}`)
      .sort();
    const server = V2_SETTLEMENT_ASSETS.map((a) => `${a.chainId}:${a.asset.toLowerCase()}:${a.decimals}`).sort();
    expect(server).toEqual(sdk);
  });

  it('matches on chain AND address', () => {
    expect(findV2SettlementAsset(8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913')?.label).toBe('USDC on Base');
    expect(findV2SettlementAsset(1, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBeNull();
    expect(findV2SettlementAsset(8453, '0x' + 'ab'.repeat(20))).toBeNull();
    expect(findV2SettlementAsset(null, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBeNull();
    expect(findV2SettlementAsset(8453, 'USDC')).toBeNull();
    expect(findV2SettlementAsset(8453, undefined)).toBeNull();
  });
});
