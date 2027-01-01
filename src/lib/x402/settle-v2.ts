/**
 * x402 v2 settlement — broadcasting an EIP-3009 authorization.
 *
 * The v1 rail settles by looking up a transaction the payer already broadcast.
 * v2 inverts that: the payer signed and broadcast nothing, so settling IS the
 * broadcast. We call `transferWithAuthorization` on the token, the token
 * verifies the signature itself and moves the funds from payer to payee, and
 * the relayer pays the gas.
 *
 * That is what lets a payer with no native currency buy something — the whole
 * reason the ecosystem settled on EIP-3009 for the `exact` scheme.
 *
 * The funds go payer -> payee directly. No CoinPayPortal wallet is in the
 * path, so as on the v1 rail the platform fee is not collected here; see the
 * header of src/app/api/x402/settle/route.ts.
 */

import { ethers } from 'ethers';
import { getGasRelayer } from '@/lib/wallets/evm-gas';
import { pricesNewState } from '@/lib/wallets/state-gas';
import { withRelayerNonce } from '@/lib/wallets/nonce-lane';
import type { SystemBlockchain } from '@/lib/wallets/system-wallet';
import { evmChainId, type V2Authorization } from './v2';
import { findV2SettlementAsset, unsupportedV2AssetError } from './v2-assets';

/**
 * A settlement failure, tagged with whether anything reached the chain.
 *
 * `broadcast: false` means no transaction was sent, so nothing moved and any
 * reservation made for this payment can be released. `broadcast: true` means a
 * transaction was sent and its outcome is not known to be a clean failure, so
 * callers must NOT release anything that would let the same money be counted
 * as unspent.
 */
export class SettleV2Error extends Error {
  readonly broadcast: boolean;
  constructor(message: string, broadcast: boolean) {
    super(message);
    this.name = 'SettleV2Error';
    this.broadcast = broadcast;
  }
}

/**
 * `transferWithAuthorization` in its (v, r, s) form.
 *
 * EIP-3009 also defines a variant taking a packed 65-byte signature, but the
 * split form is the one every major deployment exposes, so it is what is used.
 */
export const EIP3009_ABI = [
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
];

/** Gas limit for a `transferWithAuthorization` call. */
export const TRANSFER_WITH_AUTHORIZATION_GAS_LIMIT = 150_000n;
/**
 * The same on Ethereum from Glamsterdam (EIP-8037): the call always writes a
 * new authorization-nonce slot (97,920 gas) and, for a payee holding no USDC
 * yet, a new balance slot too. About 250,000 at worst; 150,000 would be mined,
 * charged and reverted.
 */
export const GLAMSTERDAM_TRANSFER_WITH_AUTHORIZATION_GAS_LIMIT = 320_000n;

export function transferWithAuthorizationGasLimit(chainId: number | bigint): bigint {
  return pricesNewState(chainId)
    ? GLAMSTERDAM_TRANSFER_WITH_AUTHORIZATION_GAS_LIMIT
    : TRANSFER_WITH_AUTHORIZATION_GAS_LIMIT;
}

/** Which system wallet family funds the relayer on a given chain. */
const CHAIN_TO_SYSTEM_WALLET: Record<number, SystemBlockchain> = {
  1: 'ETH',
  137: 'POL',
  8453: 'ETH', // Base derives from the ETH family
};

export const RPC_BY_CHAIN_ID: Record<number, string | undefined> = {
  1: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
  137: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
  8453: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
};

export interface SettleV2Result {
  txHash: string;
  relayerAddress: string;
  confirmed: boolean;
}

/**
 * Broadcast an authorization, moving the funds.
 *
 * @param network        CAIP-2 id, or a legacy bare name
 * @param asset          token contract address
 * @param authorization  the signed EIP-3009 authorization
 * @param signature      the payer's 65-byte signature over it
 */
export async function settleExactEvmV2({
  network,
  asset,
  authorization,
  signature,
}: {
  network: string;
  asset: string;
  authorization: V2Authorization;
  signature: string;
}): Promise<SettleV2Result> {
  const chainId = evmChainId(network);
  if (chainId === null) throw new SettleV2Error(`Not an EVM network: ${network}`, false);

  // The relayer only ever calls the canonical USDC contract for this chain.
  // Checked before any RPC call, before the relayer key is even loaded: the
  // ledger row is supposed to hold an allowed asset already, but this is the
  // line that decides what code the relayer executes, so it does not trust
  // anything upstream to have checked.
  const settlementAsset = findV2SettlementAsset(chainId, asset);
  if (!settlementAsset) throw new SettleV2Error(unsupportedV2AssetError(chainId, asset), false);

  const rpcUrl = RPC_BY_CHAIN_ID[chainId];
  if (!rpcUrl) throw new SettleV2Error(`No RPC configured for chain ${chainId}`, false);

  const family = CHAIN_TO_SYSTEM_WALLET[chainId];
  if (!family) throw new SettleV2Error(`No relayer configured for chain ${chainId}`, false);

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const relayer = await getGasRelayer(family, provider);

  const token = new ethers.Contract(settlementAsset.asset, EIP3009_ABI, relayer.wallet);

  // Refuse early if the token has already seen this nonce. Broadcasting anyway
  // would burn gas on a call the token reverts, and the revert reason is
  // indistinguishable from a malformed signature once it comes back.
  try {
    const used = await token.authorizationState(authorization.from, authorization.nonce);
    if (used) {
      throw new SettleV2Error('Authorization has already been used on-chain', false);
    }
  } catch (err) {
    // A token that does not expose authorizationState is still settleable —
    // only re-throw our own refusal.
    if (err instanceof SettleV2Error) throw err;
  }

  // Split the signature. `ethers.Signature.from` validates the shape and
  // normalises `v`, which wallets emit as either 0/1 or 27/28.
  let sig: ethers.Signature;
  try {
    sig = ethers.Signature.from(signature);
  } catch (err) {
    throw new SettleV2Error(`Malformed signature: ${(err as Error).message}`, false);
  }

  const gasLimit = transferWithAuthorizationGasLimit(chainId);
  const estimatedCost = await estimateCost(provider, gasLimit);
  if (relayer.balance < estimatedCost) {
    throw new SettleV2Error(
      `Gas relayer ${relayer.address} has ${ethers.formatEther(relayer.balance)} on chain ` +
        `${chainId}, needs about ${ethers.formatEther(estimatedCost)} — top up the float`,
      false,
    );
  }

  // Simulate first. A transfer the token would revert (payer moved the funds,
  // bad signature, expired window) costs the relayer real gas if broadcast;
  // an eth_call costs nothing. Only a clean simulation is sent.
  try {
    await token.transferWithAuthorization.staticCall(
      authorization.from,
      authorization.to,
      authorization.value,
      authorization.validAfter,
      authorization.validBefore,
      authorization.nonce,
      sig.v,
      sig.r,
      sig.s,
      { gasLimit },
    );
  } catch (err) {
    throw new SettleV2Error(
      `Authorization transfer would revert, not broadcast: ${(err as Error).message}`,
      false,
    );
  }

  // Broadcast through the relayer's nonce lane: concurrent settles from one
  // relayer otherwise read the same pending nonce and collide (2026-11-18).
  let tx: ethers.ContractTransactionResponse;
  try {
    tx = await withRelayerNonce(`${chainId}:${relayer.address}`, provider, relayer.address, (nonce) =>
      token.transferWithAuthorization(
        authorization.from,
        authorization.to,
        authorization.value,
        authorization.validAfter,
        authorization.validBefore,
        authorization.nonce,
        sig.v,
        sig.r,
        sig.s,
        { gasLimit, nonce },
      ),
    );
  } catch (err) {
    // Sending failed. Whether a node accepted it before erroring cannot be
    // ruled out, so this counts as possibly broadcast.
    throw new SettleV2Error(`Broadcast failed: ${(err as Error).message}`, true);
  }

  let receipt: ethers.TransactionReceipt | null;
  try {
    receipt = await tx.wait();
  } catch (err) {
    throw new SettleV2Error(`Could not confirm tx ${tx.hash}: ${(err as Error).message}`, true);
  }

  if (!receipt || receipt.status !== 1) {
    // A mined revert moved no tokens, but it was broadcast and paid for.
    throw new SettleV2Error(`Authorization transfer reverted (tx ${tx.hash})`, true);
  }

  return { txHash: tx.hash, relayerAddress: relayer.address, confirmed: true };
}

async function estimateCost(provider: ethers.Provider, gasLimit: bigint): Promise<bigint> {
  const fee = await provider.getFeeData();
  const price = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
  return price * gasLimit;
}
