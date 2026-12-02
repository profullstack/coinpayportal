import type { CoinPayClient } from './client.js';
import type { AgentWalletLimits } from './client.js';

export interface AgentWalletInput extends AgentWalletLimits {
  name: string;
  address: string;
  network?: string;
  status?: 'active' | 'paused' | 'revoked';
  /** Required for EVM and Solana addresses: from `challenge()`, signed by the address. */
  ownershipProof?: { nonce: string; signature: string };
}

export interface AgentOwnershipChallenge {
  address: string;
  businessId: string;
  nonce: string;
  message: string;
  expiresAt: string;
  kind: 'evm' | 'solana';
}

export declare class AgentWalletClient {
  constructor(client: CoinPayClient);
  list(): Promise<Record<string, unknown>>;
  challenge(address: string): Promise<{ challenge: AgentOwnershipChallenge }>;
  create(input: AgentWalletInput): Promise<Record<string, unknown>>;
  register(
    input: Omit<AgentWalletInput, 'ownershipProof'>,
    sign: (message: string) => string | Promise<string>,
  ): Promise<Record<string, unknown>>;
  update(id: string, patch: Partial<AgentWalletInput>): Promise<Record<string, unknown>>;
  pause(id: string): Promise<Record<string, unknown>>;
  resume(id: string): Promise<Record<string, unknown>>;
  revoke(id: string): Promise<Record<string, unknown>>;
}
