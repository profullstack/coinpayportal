/**
 * The tokens x402 v2 will verify and settle, per chain.
 *
 * Settling a v2 proof means our relayer calls `transferWithAuthorization` on
 * the token contract and pays the gas. If the contract were whatever the
 * caller named, the relayer would execute arbitrary code at our expense, and a
 * "payment" in a token someone deployed this morning would be recorded as if
 * it were money. So the contract is never the caller's choice: it must be one
 * of the canonical USDC deployments below, matched on BOTH the chain and the
 * address (the same address on another chain is a different contract).
 *
 * This mirrors `V2_METHODS` in packages/sdk/src/x402-v2.js, which is what our
 * own 402 responses offer. `v2-assets.test.ts` asserts the two agree, so a new
 * method has to be added in both places or the build's tests fail.
 */

export interface V2SettlementAsset {
  chainId: number;
  /** Checksummed contract address. */
  asset: string;
  decimals: number;
  label: string;
}

export const V2_SETTLEMENT_ASSETS: readonly V2SettlementAsset[] = Object.freeze([
  { chainId: 1, asset: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6, label: 'USDC on Ethereum' },
  { chainId: 137, asset: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6, label: 'USDC on Polygon' },
  { chainId: 8453, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6, label: 'USDC on Base' },
]);

/**
 * The canonical entry for (chainId, asset), or null when that pair is not one
 * we settle. Address comparison is case-insensitive; anything that is not a
 * 20-byte hex address never matches.
 */
export function findV2SettlementAsset(
  chainId: number | null | undefined,
  asset: string | null | undefined,
): V2SettlementAsset | null {
  if (typeof chainId !== 'number' || !Number.isInteger(chainId)) return null;
  if (typeof asset !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(asset)) return null;
  const wanted = asset.toLowerCase();
  return V2_SETTLEMENT_ASSETS.find((a) => a.chainId === chainId && a.asset.toLowerCase() === wanted) ?? null;
}

/** Human-readable refusal for a pair that is not on the list. */
export function unsupportedV2AssetError(chainId: number | null, asset: string | null | undefined): string {
  const allowed = V2_SETTLEMENT_ASSETS.filter((a) => a.chainId === chainId).map((a) => a.asset);
  return (
    `Asset ${asset || '(none)'} is not a supported x402 v2 settlement asset on chain ${chainId ?? '(unknown)'}` +
    (allowed.length ? `; use ${allowed.join(', ')}` : '; no assets are settled on that chain')
  );
}
