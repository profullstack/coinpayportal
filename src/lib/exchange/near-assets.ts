// Pinned to native USDC, not bridged lookalikes. Validate against /v0/tokens.
export const nearAssets = {
  ETH: 'nep141:eth.omft.near',
  SOL: 'nep141:sol.omft.near',
  USDC_ETH: 'nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near',
  USDC_BASE: 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near',
  USDC_POL: 'nep141:pol-0x3c499c542cef5e3811e1192ce70d8cc03d5c3359.omdep.near',
  USDC_SOL: 'nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near',
};
export type NearAsset = keyof typeof nearAssets;
export function isNearAsset(value: unknown): value is NearAsset {
  return typeof value === 'string' && Object.hasOwn(nearAssets, value);
}
export const labels: Record<NearAsset, string> = {
  ETH: 'ETH on Ethereum',
  SOL: 'SOL on Solana',
  USDC_ETH: 'USDC on Ethereum',
  USDC_BASE: 'USDC on Base',
  USDC_SOL: 'USDC on Solana',
  USDC_POL: 'USDC on Polygon',
};
