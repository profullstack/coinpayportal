/**
 * Which EVM chains price new state by the byte.
 *
 * Ethereum's Glamsterdam upgrade (targeted for mainnet on 2027-01-26 14:40 UTC;
 * live on Sepolia since 2026-10-06 and on Hoodi since 2026-12-15) ships
 * EIP-8037 and EIP-2780: a storage slot written from zero costs 97,920 gas
 * instead of 20,000, and creating an account costs 183,600 instead of 25,000,
 * now also for a plain value transfer. A transaction sent with too little gas
 * is still mined and charged, so fixed gas limits sized for the old prices lose
 * the fee and fail.
 *
 * Polygon and Base are not on this list: they reprice on their own schedule.
 * The forward and payout paths also ask the node for an estimate, so a later
 * repricing there is followed without a code change.
 */
const STATE_PRICED_CHAIN_IDS = new Set<bigint>([
  1n, // Ethereum
  11_155_111n, // Sepolia
  17_000n, // Holesky
  560_048n, // Hoodi
]);

export function pricesNewState(chainId: bigint | number): boolean {
  return STATE_PRICED_CHAIN_IDS.has(BigInt(chainId));
}
