/** Mercury-style capped agent wallets. */
export class AgentWalletClient {
  #client;
  constructor(client) { this.#client = client; }
  list() { return this.#client.request('/v1/agents'); }
  /**
   * A one-time message the agent's address must sign before it can be
   * registered (EIP-191 personal_sign for EVM, ed25519 signMessage for Solana).
   * Expires after ten minutes; single use.
   */
  challenge(address) { return this.#client.request('/v1/agents/challenge', { method: 'POST', body: JSON.stringify({ address }) }); }
  /**
   * Register an agent. EVM and Solana addresses need
   * `ownershipProof: { nonce, signature }` from `challenge()`.
   */
  create(input) { return this.#client.request('/v1/agents', { method: 'POST', body: JSON.stringify(input) }); }
  /**
   * challenge + sign + create in one call. `sign(message)` must return the
   * signature from the agent's key, e.g. `(m) => wallet.signMessage(m)` with an
   * ethers Wallet.
   */
  async register(input, sign) {
    if (typeof sign !== 'function') throw new Error('register(input, sign) needs a sign(message) function');
    const { challenge } = await this.challenge(input.address);
    const signature = await sign(challenge.message);
    return this.create({ ...input, ownershipProof: { nonce: challenge.nonce, signature } });
  }
  update(id, patch) { return this.#client.request(`/v1/agents/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }); }
  pause(id) { return this.update(id, { status: 'paused' }); }
  resume(id) { return this.update(id, { status: 'active' }); }
  revoke(id) { return this.#client.request(`/v1/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
}
