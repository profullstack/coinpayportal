import { ethers } from 'ethers';
import {
  Connection,
  PublicKey,
  Keypair,
  Transaction as SolanaTransaction,
  SystemProgram,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import bs58 from 'bs58';
import axios from 'axios';
import * as bitcoin from 'bitcoinjs-lib';
import { HDKey } from '@scure/bip32';
import * as ecc from 'tiny-secp256k1';
import ECPairFactory from 'ecpair';
import { getCardanoSerializationLib, getXrpl } from '@/lib/server/optional-deps';
import { SOLANA_MAX_TX_VERSION } from './solana-rpc';
import {
  createNanoRpc,
  getNanoAccountState,
  hexToBytes as nanoHexToBytes,
  nanoAddressFromPrivateKey,
  normalizeNanoAddress,
  normalizeNanoBlockHash,
  rawToXno,
  sendNano,
  xnoToRaw,
} from '@/lib/nano';
import {
  getSoChainBalance,
  getSoChainTransaction,
  getSoChainTransactionStatus,
  getSoChainUnspentOutputs,
  satoshisToCoins,
} from './sochain';

// Initialize ECPair with secp256k1
const ECPair = ECPairFactory(ecc);

/**
 * Supported blockchain types
 */
export type BlockchainType =
  | 'BTC' | 'BCH' | 'ETH' | 'POL' | 'SOL'
  | 'DOGE' | 'XRP' | 'ADA' | 'BNB' | 'NANO'
  | 'USDT' | 'USDT_ETH' | 'USDT_POL' | 'USDT_SOL' | 'USDT_TRON'
  | 'USDC'
  | 'USDC_ETH' | 'USDC_POL' | 'USDC_SOL' | 'USDC_BASE' | 'AKT';

/**
 * Transaction details interface
 */
export interface TransactionDetails {
  hash: string;
  from: string;
  to: string;
  value: string;
  confirmations: number;
  blockNumber?: number;
  timestamp?: number;
  status?: 'pending' | 'confirmed' | 'failed';
}

/**
 * Base blockchain provider interface
 */
export interface BlockchainProvider {
  chain: BlockchainType;
  rpcUrl: string;
  getBalance(address: string): Promise<string>;
  getTransaction(txHash: string): Promise<TransactionDetails>;
  getRequiredConfirmations(): number;
  sendTransaction?(from: string, to: string, amount: string, privateKey: string): Promise<string>;
  sendSplitTransaction?(from: string, recipients: Array<{ address: string; amount: string }>, privateKey: string): Promise<string>;
}

/**
 * UTXO interface for Bitcoin transactions
 */
interface UTXO {
  txid: string;
  vout: number;
  value: number; // in satoshis
  scriptPubKey?: string;
}

/**
 * Legacy gasPrice with headroom. Signing at the bare eth_gasPrice quote left a
 * payout unmined on 2026-12-11 (quote 0.0544 gwei, base fee 0.056-0.08): the
 * base fee can rise 12.5% a block, so a zero-headroom price falls below it and
 * the request hangs on tx.wait() until nginx answers 503. +50% costs fractions
 * of a cent at today's prices and clears several blocks of base-fee growth.
 */
export function paddedLegacyGasPrice(quoted: bigint | null | undefined): bigint {
  const base = quoted && quoted > 0n ? quoted : 20_000_000_000n; // 20 gwei fallback
  return base + (base + 1n) / 2n;
}

/**
 * Bitcoin provider implementation with transaction sending
 */
export class BitcoinProvider implements BlockchainProvider {
  chain: BlockchainType = 'BTC';
  rpcUrl: string;
  private network: bitcoin.Network;
  private isTestnet: boolean;

  // Fee rate used only when the live estimate cannot be fetched.
  private static readonly SATOSHIS_PER_BYTE = 20;
  // Floor and ceiling for the live estimate, in satoshis per vbyte.
  //
  // The floor keeps a transaction above the relay minimum so a forward is not
  // built and signed only to be dropped by the network. The ceiling stops a
  // fee spike from consuming a small deposit outright — better to confirm
  // slowly than to hand most of a $15 payment to miners.
  private static readonly MIN_SATOSHIS_PER_BYTE = 2;
  private static readonly MAX_SATOSHIS_PER_BYTE = 50;
  // Minimum output value (dust limit)
  private static readonly DUST_LIMIT = 546;

  constructor(rpcUrl: string, testnet: boolean = false) {
    this.rpcUrl = rpcUrl;
    this.isTestnet = testnet;
    this.network = testnet ? bitcoin.networks.testnet : bitcoin.networks.bitcoin;
  }

  async getBalance(address: string): Promise<string> {
    try {
      // Use blockchain.info API for Bitcoin balance
      const response = await axios.get(
        `https://blockchain.info/q/addressbalance/${address}`
      );
      // Convert satoshis to BTC
      return (Number(response.data) / 100000000).toString();
    } catch (error) {
      console.error('Error fetching Bitcoin balance:', error);
      return '0';
    }
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    try {
      const response = await axios.get(
        `https://blockchain.info/rawtx/${txHash}`
      );
      const tx = response.data;

      return {
        hash: tx.hash,
        from: tx.inputs[0]?.prev_out?.addr || '',
        to: tx.out[0]?.addr || '',
        value: (tx.out[0]?.value / 100000000).toString(),
        confirmations: tx.block_height ? 1 : 0,
        blockNumber: tx.block_height,
        timestamp: tx.time,
        status: tx.block_height ? 'confirmed' : 'pending',
      };
    } catch (error) {
      throw new Error(`Failed to fetch Bitcoin transaction: ${error}`);
    }
  }

  /**
   * Esplora (Blockstream) base URL for this network.
   *
   * The payment monitor already reads balances from this API, so sourcing the
   * spendable UTXOs from it too means the set we sign over is the same set the
   * monitor used to decide the payment was funded.
   */
  private esploraBase(): string {
    return this.isTestnet
      ? 'https://blockstream.info/testnet/api'
      : 'https://blockstream.info/api';
  }

  /**
   * Fetch the spendable UTXOs for an address.
   *
   * This used to call Tatum's `GET /v3/bitcoin/utxo/{address}`, which does not
   * exist: that route addresses a single UTXO by transaction hash and output
   * index, so passing an address returned 404 on every call. Tatum's only
   * address-shaped UTXO route takes an xpub, which we do not hold for these
   * per-payment deposit addresses. So every BTC forward failed with
   * "Failed to fetch UTXOs: ... status code 404", the payment was left in
   * `forwarding_failed`, and the deposit stayed at the intermediary address
   * while the merchant's invoice already read as paid.
   *
   * Esplora answers by address, needs no API key, and is already the monitor's
   * source of truth for the same addresses.
   *
   * Only confirmed UTXOs are returned. Signing over an unconfirmed output
   * risks building on a transaction that can still be replaced, which would
   * invalidate the forward we are about to broadcast.
   */
  protected async getUTXOs(address: string): Promise<UTXO[]> {
    try {
      const response = await axios.get(
        `${this.esploraBase()}/address/${address}/utxo`
      );

      const utxos: UTXO[] = (response.data || [])
        .filter((utxo: any) => utxo?.status?.confirmed)
        .map((utxo: any) => ({
          txid: utxo.txid,
          vout: utxo.vout,
          value: utxo.value, // Esplora reports satoshis already
        }));

      const skipped = (response.data?.length ?? 0) - utxos.length;
      if (skipped > 0) {
        console.log(`[BTC] Ignoring ${skipped} unconfirmed UTXO(s) for ${address}`);
      }

      return utxos;
    } catch (error) {
      console.error('[BTC] Failed to fetch UTXOs:', error);
      throw new Error(`Failed to fetch UTXOs: ${error}`);
    }
  }

  /**
   * Fetch a raw transaction as hex.
   *
   * Needed as `nonWitnessUtxo` when signing: these deposit addresses are
   * legacy P2PKH, so the signer needs the full previous transaction rather
   * than just the output. Read from the same API as the UTXO set so a
   * disagreement between two providers cannot produce an unsignable input.
   */
  private async getRawTransactionHex(txid: string): Promise<string> {
    const response = await axios.get(`${this.esploraBase()}/tx/${txid}/hex`);
    return typeof response.data === 'string' ? response.data.trim() : String(response.data);
  }

  /**
   * Broadcast a signed transaction.
   *
   * Tatum stays the primary broadcaster, but a forward that is built and
   * signed and then cannot be published leaves the funds stranded exactly as
   * if it had never run — so fall back to Esplora, which needs no key, rather
   * than failing the send outright.
   */
  protected async broadcastTransaction(txHex: string): Promise<string> {
    const apiKey = process.env.TATUM_API_KEY;

    if (apiKey) {
      try {
        const response = await axios.post(
          'https://api.tatum.io/v3/bitcoin/broadcast',
          { txData: txHex },
          {
            headers: {
              'x-api-key': apiKey,
              'Content-Type': 'application/json',
            },
          }
        );

        return response.data.txId;
      } catch (error: any) {
        console.error(
          '[BTC] Tatum broadcast failed, falling back to Esplora:',
          error.response?.data || error
        );
      }
    }

    try {
      const response = await axios.post(`${this.esploraBase()}/tx`, txHex, {
        headers: { 'Content-Type': 'text/plain' },
      });

      return typeof response.data === 'string' ? response.data.trim() : String(response.data);
    } catch (error: any) {
      console.error('[BTC] Failed to broadcast transaction:', error.response?.data || error);
      throw new Error(`Failed to broadcast transaction: ${error.response?.data || error}`);
    }
  }

  /**
   * Estimate transaction size for fee calculation
   * P2PKH: ~148 bytes per input, ~34 bytes per output, ~10 bytes overhead
   */
  private estimateTxSize(inputCount: number, outputCount: number): number {
    return inputCount * 148 + outputCount * 34 + 10;
  }

  /**
   * Current fee rate in satoshis per vbyte.
   *
   * This was a flat 20 sat/vB. Forwards are small, single-input sweeps of a
   * per-payment deposit address, so the fee is a fixed ~260 bytes against
   * whatever that one payment was worth: at 20 sat/vB a $15 payment loses
   * about a quarter of its value to miners, and the merchant receives the
   * remainder with no record of why. A flat rate is also wrong in the other
   * direction — it silently underpays whenever the network is busier than the
   * constant assumed, leaving the forward unconfirmed.
   *
   * Esplora's estimate for a 3-block target tracks the real market. Clamped at
   * both ends, and falling back to the old constant if the estimate cannot be
   * read, so a provider outage cannot produce an unrelayable transaction.
   */
  private async getFeeRate(): Promise<number> {
    try {
      const response = await axios.get(`${this.esploraBase()}/fee-estimates`);
      const estimate = Number(response.data?.['3']);

      if (!Number.isFinite(estimate) || estimate <= 0) {
        throw new Error(`Unusable fee estimate: ${response.data?.['3']}`);
      }

      const rate = Math.min(
        Math.max(Math.ceil(estimate), BitcoinProvider.MIN_SATOSHIS_PER_BYTE),
        BitcoinProvider.MAX_SATOSHIS_PER_BYTE
      );
      console.log(`[BTC] Fee rate: ${rate} sat/vB (estimate ${estimate})`);
      return rate;
    } catch (error) {
      console.error(
        `[BTC] Fee estimate unavailable, falling back to ${BitcoinProvider.SATOSHIS_PER_BYTE} sat/vB:`,
        error
      );
      return BitcoinProvider.SATOSHIS_PER_BYTE;
    }
  }

  /**
   * Send a Bitcoin transaction
   */
  async sendTransaction(
    from: string,
    to: string,
    amount: string,
    privateKey: string
  ): Promise<string> {
    try {
      // Parse private key (hex format)
      const keyPair = ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex'), {
        network: this.network,
      });

      // Fetch UTXOs
      const utxos = await this.getUTXOs(from);
      if (utxos.length === 0) {
        throw new Error('No UTXOs available for spending');
      }

      // Calculate total available
      const totalAvailable = utxos.reduce((sum, utxo) => sum + utxo.value, 0);
      const amountSatoshis = Math.round(parseFloat(amount) * 100000000);

      // Estimate fee (2 outputs: recipient + change)
      const estimatedSize = this.estimateTxSize(utxos.length, 2);
      const fee = estimatedSize * (await this.getFeeRate());

      console.log(`[BTC] Balance: ${totalAvailable} sats, amount: ${amountSatoshis} sats, fee: ${fee} sats`);

      if (amountSatoshis + fee > totalAvailable) {
        throw new Error(`Insufficient balance. Have ${totalAvailable} sats, need ${amountSatoshis + fee} sats`);
      }

      // Build transaction
      const psbt = new bitcoin.Psbt({ network: this.network });

      // Add inputs
      for (const utxo of utxos) {
        // Fetch the raw transaction to get the full output script
        const rawTx = await this.getRawTransactionHex(utxo.txid);

        psbt.addInput({
          hash: utxo.txid,
          index: utxo.vout,
          nonWitnessUtxo: Buffer.from(rawTx, 'hex'),
        });
      }

      // Add output to recipient
      psbt.addOutput({
        address: to,
        value: amountSatoshis,
      });

      // Add change output if there's enough left over
      const change = totalAvailable - amountSatoshis - fee;
      if (change > BitcoinProvider.DUST_LIMIT) {
        psbt.addOutput({
          address: from,
          value: change,
        });
      }

      // Sign all inputs - need to cast keyPair to satisfy TypeScript
      const signer = {
        publicKey: Buffer.from(keyPair.publicKey),
        sign: (hash: Buffer) => Buffer.from(keyPair.sign(hash)),
      };
      
      for (let i = 0; i < utxos.length; i++) {
        psbt.signInput(i, signer);
      }

      // Finalize and extract transaction
      psbt.finalizeAllInputs();
      const tx = psbt.extractTransaction();
      const txHex = tx.toHex();

      // Broadcast transaction
      const txId = await this.broadcastTransaction(txHex);
      console.log(`[BTC] Transaction sent: ${txId}`);

      return txId;
    } catch (error) {
      console.error('[BTC] Transaction failed:', error);
      throw new Error(`Failed to send Bitcoin transaction: ${error}`);
    }
  }

  /**
   * Send split transaction to multiple recipients
   */
  async sendSplitTransaction(
    from: string,
    recipients: Array<{ address: string; amount: string }>,
    privateKey: string
  ): Promise<string> {
    try {
      // Parse private key
      const keyPair = ECPair.fromPrivateKey(Buffer.from(privateKey, 'hex'), {
        network: this.network,
      });

      // Fetch UTXOs
      const utxos = await this.getUTXOs(from);
      if (utxos.length === 0) {
        throw new Error('No UTXOs available for spending');
      }

      // Calculate totals
      const totalAvailable = utxos.reduce((sum, utxo) => sum + utxo.value, 0);
      let totalToSend = 0;
      const outputs: Array<{ address: string; value: number }> = [];

      for (const recipient of recipients) {
        const satoshis = Math.round(parseFloat(recipient.amount) * 100000000);
        if (satoshis > BitcoinProvider.DUST_LIMIT) {
          outputs.push({ address: recipient.address, value: satoshis });
          totalToSend += satoshis;
        }
      }

      // Estimate fee (outputs + change)
      const estimatedSize = this.estimateTxSize(utxos.length, outputs.length + 1);
      const fee = estimatedSize * (await this.getFeeRate());

      console.log(`[BTC] Split: balance=${totalAvailable}, total=${totalToSend}, fee=${fee}`);

      // IA-010: the adjustment may absorb the fee and nothing more.
      //
      // This used to scale every output down by whatever ratio made the
      // transaction fit, log it at `console.log`, and carry on. The caller
      // asked to send X, X-δ went out, and everything downstream recorded X:
      // the merchant's ledger, the fee split and the webhook all described a
      // payment that did not happen. δ was unbounded — a balance half the
      // requested amount simply sent half, silently.
      //
      // Taking the miner fee out of the outputs is the intended behaviour and
      // is kept. A balance that cannot cover the outputs *before* fees is a
      // real deficit and something is wrong upstream, so that fails instead.
      if (totalToSend + fee > totalAvailable) {
        if (totalToSend > totalAvailable) {
          throw new Error(
            `Insufficient balance: address holds ${totalAvailable} sats but ${totalToSend} sats were requested ` +
            `(before a ${fee} sat fee). Refusing to silently send less than asked.`
          );
        }

        const ratio = (totalAvailable - fee) / totalToSend;
        console.warn(
          `[BTC] Reducing outputs by ratio ${ratio} to cover the ${fee} sat fee ` +
          `(balance ${totalAvailable}, requested ${totalToSend})`
        );

        for (const output of outputs) {
          output.value = Math.floor(output.value * ratio);
        }
        totalToSend = outputs.reduce((sum, o) => sum + o.value, 0);
      }

      // Build transaction
      const psbt = new bitcoin.Psbt({ network: this.network });

      // Add inputs
      for (const utxo of utxos) {
        const rawTx = await this.getRawTransactionHex(utxo.txid);

        psbt.addInput({
          hash: utxo.txid,
          index: utxo.vout,
          nonWitnessUtxo: Buffer.from(rawTx, 'hex'),
        });
      }

      // Add outputs
      for (const output of outputs) {
        if (output.value > BitcoinProvider.DUST_LIMIT) {
          psbt.addOutput({
            address: output.address,
            value: output.value,
          });
        }
      }

      // Add change output
      const change = totalAvailable - totalToSend - fee;
      if (change > BitcoinProvider.DUST_LIMIT) {
        psbt.addOutput({
          address: from,
          value: change,
        });
      }

      // Sign all inputs - need to cast keyPair to satisfy TypeScript
      const signer = {
        publicKey: Buffer.from(keyPair.publicKey),
        sign: (hash: Buffer) => Buffer.from(keyPair.sign(hash)),
      };
      
      for (let i = 0; i < utxos.length; i++) {
        psbt.signInput(i, signer);
      }

      // Finalize and broadcast
      psbt.finalizeAllInputs();
      const tx = psbt.extractTransaction();
      const txHex = tx.toHex();

      const txId = await this.broadcastTransaction(txHex);
      console.log(`[BTC] Split transaction sent: ${txId}`);

      return txId;
    } catch (error) {
      console.error('[BTC] Split transaction failed:', error);
      throw new Error(`Failed to send Bitcoin split transaction: ${error}`);
    }
  }

  getRequiredConfirmations(): number {
    return 3;
  }
}

/** Most gas a plain native transfer may spend on a recipient that runs code. */
const MAX_NATIVE_TRANSFER_GAS = 100_000n;

/**
 * Ethereum provider implementation
 */
export class EthereumProvider implements BlockchainProvider {
  chain: BlockchainType = 'ETH';
  rpcUrl: string;
  private provider: ethers.JsonRpcProvider;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
  }

  async getBalance(address: string): Promise<string> {
    try {
      const balance = await this.provider.getBalance(address);
      return ethers.formatEther(balance);
    } catch (error) {
      console.error('Error fetching Ethereum balance:', error);
      return '0';
    }
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    try {
      const tx = await this.provider.getTransaction(txHash);
      if (!tx) {
        throw new Error('Transaction not found');
      }

      const receipt = await this.provider.getTransactionReceipt(txHash);
      const currentBlock = await this.provider.getBlockNumber();
      const confirmations = receipt
        ? currentBlock - receipt.blockNumber + 1
        : 0;

      return {
        hash: tx.hash,
        from: tx.from,
        to: tx.to || '',
        value: ethers.formatEther(tx.value),
        confirmations,
        blockNumber: receipt?.blockNumber,
        status: receipt
          ? receipt.status === 1
            ? 'confirmed'
            : 'failed'
          : 'pending',
      };
    } catch (error) {
      throw new Error(`Failed to fetch Ethereum transaction: ${error}`);
    }
  }

  async estimateGas(from: string, to: string, value: string): Promise<string> {
    try {
      const gasEstimate = await this.provider.estimateGas({
        from,
        to,
        value: ethers.parseEther(value),
      });
      return gasEstimate.toString();
    } catch (error) {
      console.error('Error estimating gas:', error);
      return '21000'; // Default gas limit for simple transfers
    }
  }

  /**
   * Gas for a native transfer to this recipient.
   *
   * 21000 is only right for an account that already exists and has no code.
   * From Ethereum's Glamsterdam upgrade (EIP-2780 + EIP-8037, targeted for
   * 2027-01-26) a transfer that creates the recipient's account takes 204,600;
   * with 21,000 it is still mined and charged, but moves nothing. A contract
   * wallet, or an EOA delegated with EIP-7702, runs code on receipt; at 21000
   * the transfer is mined, runs out of gas and reverts. So every recipient is
   * estimated. An estimate that fails means the transfer would revert, so it is
   * refused here, before anything is broadcast.
   */
  protected async nativeTransferGasLimit(from: string, to: string, value: bigint): Promise<bigint> {
    const [code, estimate] = await Promise.all([
      this.provider.getCode(to),
      this.provider.estimateGas({ from, to, value }),
    ]);
    // No code: the cost is fixed by the protocol (21,000, or 204,600 for a new
    // account), so the estimate is exact and needs no margin. A margin would
    // only be taken out of a full-balance sweep as gas that is never spent.
    if (!code || code === '0x') return estimate < 21_000n ? 21_000n : estimate;
    const limit = (estimate * 12n) / 10n;
    if (limit > MAX_NATIVE_TRANSFER_GAS) {
      throw new Error(`Recipient contract needs too much gas (${estimate}) to receive a transfer`);
    }
    return limit;
  }

  async sendTransaction(
    from: string,
    to: string,
    amount: string,
    privateKey: string
  ): Promise<string> {
    try {
      const wallet = new ethers.Wallet(privateKey, this.provider);
      if (ethers.getAddress(from) !== wallet.address) {
        throw new Error('Sender address does not match the signing wallet');
      }
      const destination = ethers.getAddress(to);
      let valueToSend = ethers.parseEther(amount);
      if (valueToSend <= 0n) throw new Error('Transfer amount must be positive');
      
      // Get current balance and gas price to calculate max sendable
      const balance = await this.provider.getBalance(wallet.address);
      const feeData = await this.provider.getFeeData();
      const gasLimit = await this.nativeTransferGasLimit(
        wallet.address,
        destination,
        valueToSend < balance ? valueToSend : balance
      );
      const gasPrice = paddedLegacyGasPrice(feeData.gasPrice);
      const gasCost = gasLimit * gasPrice;
      
      console.log(`[ETH] Balance: ${ethers.formatEther(balance)} ETH, requested: ${amount} ETH, gas cost: ${ethers.formatEther(gasCost)} ETH`);
      
      // IA-010: the adjustment may absorb gas and nothing more.
      //
      // This used to send whatever was left after gas, whatever the shortfall,
      // and log it at `console.log`. The caller asked for X, X-δ went out, and
      // everything downstream recorded X. A balance well below the requested
      // amount quietly sent whatever it had.
      //
      // Gas coming out of a native transfer is unavoidable and is kept. A
      // balance that cannot cover the amount *before* gas is a real deficit.
      if (valueToSend + gasCost > balance) {
        if (valueToSend > balance) {
          throw new Error(
            `Insufficient balance. Have ${ethers.formatEther(balance)} ETH, ` +
            `${amount} ETH was requested (before ${ethers.formatEther(gasCost)} ETH of gas). ` +
            'Refusing to silently send less than asked.'
          );
        }

        const maxSendable = balance - gasCost;
        if (maxSendable <= BigInt(0)) {
          throw new Error(`Insufficient balance. Have ${ethers.formatEther(balance)} ETH, need at least ${ethers.formatEther(gasCost)} ETH for gas`);
        }
        console.warn(`[ETH] Reducing amount from ${amount} to ${ethers.formatEther(maxSendable)} ETH to cover gas`);
        valueToSend = maxSendable;
      }
      
      const tx = await wallet.sendTransaction({
        to: destination,
        value: valueToSend,
        gasLimit,
        gasPrice,
      });
      await tx.wait();
      console.log(`[ETH] Transaction sent: ${tx.hash}`);
      return tx.hash;
    } catch (error) {
      console.error('[ETH] Transaction failed:', error);
      throw new Error(`Failed to send Ethereum transaction: ${error}`);
    }
  }

  /**
   * Send split transaction to multiple recipients
   * For EVM chains, we need to send separate transactions but account for gas
   */
  async sendSplitTransaction(
    from: string,
    recipients: Array<{ address: string; amount: string }>,
    privateKey: string
  ): Promise<string> {
    try {
      const wallet = new ethers.Wallet(privateKey, this.provider);
      if (ethers.getAddress(from) !== wallet.address) {
        throw new Error('Sender address does not match the signing wallet');
      }
      if (recipients.length === 0) throw new Error('At least one recipient is required');
      // Validate the entire split before the first RPC or transfer. A bad later
      // recipient must not leave an already-paid earlier leg behind.
      const transfers = recipients.map(recipient => {
        const address = ethers.getAddress(recipient.address);
        const value = ethers.parseEther(recipient.amount);
        if (value <= 0n) throw new Error('Every split amount must be positive');
        return { address, value };
      });
      
      // Get current balance and gas price
      const balance = await this.provider.getBalance(wallet.address);
      const feeData = await this.provider.getFeeData();
      const gasPrice = paddedLegacyGasPrice(feeData.gasPrice);
      // Every leg is estimated before the first is sent, so a recipient that
      // cannot be paid refuses the whole split rather than half of it.
      const gasLimits: bigint[] = [];
      for (const recipient of transfers) {
        gasLimits.push(
          await this.nativeTransferGasLimit(
            wallet.address,
            recipient.address,
            recipient.value < balance ? recipient.value : balance
          )
        );
      }
      const totalGasCost = gasLimits.reduce((sum, limit) => sum + limit * gasPrice, 0n);
      
      // Calculate total requested
      let totalRequested = BigInt(0);
      for (const recipient of transfers) {
        totalRequested += recipient.value;
      }
      
      console.log(`[ETH] Split: balance=${ethers.formatEther(balance)}, total=${ethers.formatEther(totalRequested)}, gas=${ethers.formatEther(totalGasCost)}`);
      
      // Calculate amounts to send (proportionally reduced if needed)
      const availableForTransfers = balance - totalGasCost;
      if (availableForTransfers <= BigInt(0)) {
        throw new Error(`Insufficient balance for split transaction`);
      }
      
      let ratio = BigInt(1000000); // Use fixed point math (1.0 = 1000000)
      if (totalRequested > availableForTransfers) {
        ratio = (availableForTransfers * BigInt(1000000)) / totalRequested;
        console.log(`[ETH] Adjusting split amounts by ratio ${Number(ratio) / 1000000}`);
      }
      
      const txHashes: string[] = [];
      
      for (const [i, recipient] of transfers.entries()) {
        let valueToSend = recipient.value;
        if (ratio < BigInt(1000000)) {
          valueToSend = (valueToSend * ratio) / BigInt(1000000);
        }
        
        if (valueToSend > BigInt(0)) {
          const tx = await wallet.sendTransaction({
            to: recipient.address,
            value: valueToSend,
            gasLimit: gasLimits[i],
            gasPrice,
          });
          await tx.wait();
          txHashes.push(tx.hash);
          console.log(`[ETH] Split tx sent to ${recipient.address}: ${tx.hash}`);
        }
      }
      
      // Return first tx hash (or combined)
      return txHashes[0] || '';
    } catch (error) {
      console.error('[ETH] Split transaction failed:', error);
      throw new Error(`Failed to send Ethereum split transaction: ${error}`);
    }
  }

  getRequiredConfirmations(): number {
    return 12;
  }
}

/**
 * Polygon provider implementation (extends Ethereum)
 */
export class PolygonProvider extends EthereumProvider {
  chain: BlockchainType = 'POL';

  constructor(rpcUrl: string) {
    super(rpcUrl);
  }

  getRequiredConfirmations(): number {
    return 128;
  }
}

/**
 * Solana provider implementation
 */
export class SolanaProvider implements BlockchainProvider {
  chain: BlockchainType = 'SOL';
  rpcUrl: string;
  private connection: Connection;

  // Solana rent-exempt minimum for a system account (0 data bytes) is ~890,880 lamports
  // Modern Solana rejects transactions that leave an account below rent-exempt minimum
  // unless the account is drained to exactly 0 lamports
  private static readonly RENT_EXEMPT_MINIMUM = 890_880;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
    this.connection = new Connection(rpcUrl, 'confirmed');
  }

  private assertSignerControls(from: string, keypair: Keypair): void {
    const signerAddress = keypair.publicKey.toString();
    if (signerAddress !== from) {
      throw new Error(
        `Solana signer address mismatch: expected ${from}, derived ${signerAddress}`
      );
    }
  }

  async getBalance(address: string): Promise<string> {
    try {
      const publicKey = new PublicKey(address);
      const balance = await this.connection.getBalance(publicKey);
      // Convert lamports to SOL
      return (balance / 1000000000).toString();
    } catch (error) {
      console.error('Error fetching Solana balance:', error);
      return '0';
    }
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    try {
      // Raw JSON-RPC rather than `connection.getTransaction`: web3.js 1.x
      // rejects version 1 transactions outright, and capping at version 0
      // made the node refuse them instead (#521).
      const res = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTransaction',
          params: [
            txHash,
            {
              encoding: 'jsonParsed',
              commitment: 'confirmed',
              maxSupportedTransactionVersion: SOLANA_MAX_TX_VERSION,
            },
          ],
        }),
      });
      if (!res.ok) {
        throw new Error(`RPC HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        result?: {
          slot?: number;
          blockTime?: number | null;
          meta?: { err?: unknown } | null;
          transaction?: {
            message?: { accountKeys?: Array<string | { pubkey?: string }> };
          };
        } | null;
        error?: { code?: number; message?: string };
      };
      if (body.error) {
        throw new Error(`RPC error ${body.error.code ?? ''}: ${body.error.message ?? ''}`);
      }
      const tx = body.result;

      if (!tx) {
        throw new Error('Transaction not found');
      }

      const currentSlot = await this.connection.getSlot();
      const confirmations = tx.slot ? currentSlot - tx.slot : 0;

      const accountKeys = (tx.transaction?.message?.accountKeys ?? []).map((k) =>
        typeof k === 'string' ? k : k?.pubkey ?? '',
      );

      return {
        hash: txHash,
        from: accountKeys[0] || '',
        to: accountKeys[1] || '',
        value: '0', // Solana transactions are more complex
        confirmations,
        blockNumber: tx.slot,
        timestamp: tx.blockTime || undefined,
        status: tx.meta?.err ? 'failed' : 'confirmed',
      };
    } catch (error) {
      throw new Error(`Failed to fetch Solana transaction: ${error}`);
    }
  }

  /**
   * Solana transaction fee in lamports (approximately 5000 lamports = 0.000005 SOL)
   * We use a slightly higher estimate to be safe
   */
  private static readonly SOLANA_TX_FEE_LAMPORTS = 5000;

  async sendTransaction(
    from: string,
    to: string,
    amount: string,
    privateKey: string
  ): Promise<string> {
    try {
      // The private key can be in different formats:
      // 1. Base58 encoded 64-byte secret key (full keypair)
      // 2. Hex encoded 64-byte secret key (full keypair)
      // 3. Hex encoded 32-byte seed (need to derive public key)
      let secretKey: Uint8Array;
      
      try {
        // Try base58 first (common Solana format for full keypair)
        const decoded = bs58.decode(privateKey);
        if (decoded.length === 64) {
          secretKey = decoded;
        } else if (decoded.length === 32) {
          // It's a 32-byte seed, need to derive the full keypair
          secretKey = await this.deriveFullKeypair(decoded);
        } else {
          throw new Error(`Invalid key length: ${decoded.length}`);
        }
      } catch {
        // Fall back to hex format
        const hexBytes = Buffer.from(privateKey, 'hex');
        if (hexBytes.length === 64) {
          secretKey = Uint8Array.from(hexBytes);
        } else if (hexBytes.length === 32) {
          // It's a 32-byte seed, need to derive the full keypair
          secretKey = await this.deriveFullKeypair(Uint8Array.from(hexBytes));
        } else {
          throw new Error(`Invalid hex key length: ${hexBytes.length}`);
        }
      }

      // Create keypair from secret key
      const keypair = Keypair.fromSecretKey(secretKey);

      // A forwarding key must control the address whose balance was checked.
      // Continuing on a mismatch could spend a different derived account while
      // leaving the customer's deposit untouched.
      this.assertSignerControls(from, keypair);

      // Convert amount to lamports
      let lamports = Math.floor(parseFloat(amount) * LAMPORTS_PER_SOL);

      // Get current balance to check if we need to adjust for fees
      const currentBalance = await this.connection.getBalance(keypair.publicKey);
      const txFee = SolanaProvider.SOLANA_TX_FEE_LAMPORTS;
      
      // Modern Solana rejects transactions leaving account below rent-exempt minimum
      // (~890,880 lamports) unless drained to exactly 0.
      // For one-time payment addresses, drain to 0 by sending everything minus fee.
      const maxSendable = currentBalance - txFee;
      
      console.log(`[SOL] Current balance: ${currentBalance} lamports, requested: ${lamports} lamports, tx fee: ${txFee} lamports, max sendable: ${maxSendable} lamports`);

      // If we're trying to send more than max sendable, adjust
      if (lamports > maxSendable) {
        if (maxSendable <= 0) {
          throw new Error(`Insufficient balance. Have ${currentBalance} lamports, need at least ${txFee + 1} lamports`);
        }
        console.log(`[SOL] Adjusting amount from ${lamports} to ${maxSendable} lamports (draining account)`);
        lamports = maxSendable;
      } else {
        // Check if remaining balance would be below rent-exempt — if so, drain everything
        const remaining = currentBalance - lamports - txFee;
        if (remaining > 0 && remaining < SolanaProvider.RENT_EXEMPT_MINIMUM) {
          console.log(`[SOL] Remaining ${remaining} lamports below rent-exempt minimum, draining to 0`);
          lamports = maxSendable;
        }
      }

      // Create the transfer instruction
      const transaction = new SolanaTransaction().add(
        SystemProgram.transfer({
          fromPubkey: keypair.publicKey,
          toPubkey: new PublicKey(to),
          lamports,
        })
      );

      // Get recent blockhash
      const { blockhash } = await this.connection.getLatestBlockhash();
      transaction.recentBlockhash = blockhash;
      transaction.feePayer = keypair.publicKey;

      // Sign and send the transaction
      const signature = await sendAndConfirmTransaction(
        this.connection,
        transaction,
        [keypair],
        {
          commitment: 'confirmed',
        }
      );

      console.log(`[SOL] Transaction sent: ${signature}`);
      return signature;
    } catch (error) {
      console.error('[SOL] Transaction failed:', error);
      throw new Error(`Failed to send Solana transaction: ${error}`);
    }
  }

  /**
   * Send multiple transfers in a single transaction (more efficient for splits)
   * This is useful for payment forwarding where we need to send to merchant and platform
   */
  async sendSplitTransaction(
    from: string,
    recipients: Array<{ address: string; amount: string }>,
    privateKey: string
  ): Promise<string> {
    try {
      // Parse private key (same logic as sendTransaction)
      let secretKey: Uint8Array;
      
      try {
        const decoded = bs58.decode(privateKey);
        if (decoded.length === 64) {
          secretKey = decoded;
        } else if (decoded.length === 32) {
          secretKey = await this.deriveFullKeypair(decoded);
        } else {
          throw new Error(`Invalid key length: ${decoded.length}`);
        }
      } catch {
        const hexBytes = Buffer.from(privateKey, 'hex');
        if (hexBytes.length === 64) {
          secretKey = Uint8Array.from(hexBytes);
        } else if (hexBytes.length === 32) {
          secretKey = await this.deriveFullKeypair(Uint8Array.from(hexBytes));
        } else {
          throw new Error(`Invalid hex key length: ${hexBytes.length}`);
        }
      }

      const keypair = Keypair.fromSecretKey(secretKey);

      this.assertSignerControls(from, keypair);

      // Get current balance
      const currentBalance = await this.connection.getBalance(keypair.publicKey);
      const txFee = SolanaProvider.SOLANA_TX_FEE_LAMPORTS;

      // Calculate total requested
      let totalLamports = 0;
      let transfers: Array<{ address: string; lamports: number }> = [];
      
      for (const recipient of recipients) {
        const lamports = Math.floor(parseFloat(recipient.amount) * LAMPORTS_PER_SOL);
        totalLamports += lamports;
        transfers.push({ address: recipient.address, lamports });
      }

      // Filter out transfers below rent-exempt minimum — they'd fail on new accounts.
      // Redistribute those lamports to the first (merchant) transfer.
      const tooSmall = transfers.filter(t => t.lamports > 0 && t.lamports < SolanaProvider.RENT_EXEMPT_MINIMUM);
      if (tooSmall.length > 0 && transfers.length > 1) {
        const redistributed = tooSmall.reduce((sum, t) => sum + t.lamports, 0);
        transfers = transfers.filter(t => t.lamports >= SolanaProvider.RENT_EXEMPT_MINIMUM || t === transfers[0]);
        if (transfers.length > 0) {
          transfers[0].lamports += redistributed;
        }
        console.log(`[SOL] Skipped ${tooSmall.length} transfer(s) below rent-exempt minimum, redistributed ${redistributed} lamports to merchant`);
        totalLamports = transfers.reduce((sum, t) => sum + t.lamports, 0);
      }

      console.log(`[SOL] Split transaction: balance=${currentBalance}, total=${totalLamports}, fee=${txFee}`);

      // Modern Solana rejects transactions that leave an account below rent-exempt minimum
      // (~890,880 lamports) unless it's drained to exactly 0.
      // For one-time payment addresses, we drain to 0 by sending everything minus the tx fee.
      const maxSendable = currentBalance - txFee;
      
      if (maxSendable <= 0) {
        throw new Error(`Insufficient balance for split transaction. Have ${currentBalance} lamports, need at least ${txFee + 1} lamports`);
      }

      // Always proportionally fit into maxSendable to drain the account to 0 after fee
      if (totalLamports > maxSendable) {
        const ratio = maxSendable / totalLamports;
        console.log(`[SOL] Adjusting split amounts by ratio ${ratio} (draining account, keeping ${txFee} lamports for fee)`);
        
        let adjustedTotal = 0;
        for (const transfer of transfers) {
          transfer.lamports = Math.floor(transfer.lamports * ratio);
          adjustedTotal += transfer.lamports;
        }
        
        // Due to rounding, we might have a few lamports left over - add to first transfer
        const leftover = maxSendable - adjustedTotal;
        if (leftover > 0 && transfers.length > 0) {
          transfers[0].lamports += leftover;
        }
        
        console.log(`[SOL] Adjusted transfers: ${transfers.map(t => t.lamports).join(', ')} lamports`);
      } else {
        // Even if amounts fit, distribute the excess to avoid leaving dust below rent-exempt
        const excess = maxSendable - totalLamports;
        if (excess > 0 && excess < SolanaProvider.RENT_EXEMPT_MINIMUM && transfers.length > 0) {
          // Excess is too small to keep (below rent-exempt), add it to merchant transfer
          transfers[0].lamports += excess;
          console.log(`[SOL] Added ${excess} excess lamports to first transfer to drain account`);
        }
      }

      // Create transaction with multiple transfer instructions
      const transaction = new SolanaTransaction();
      
      for (const transfer of transfers) {
        if (transfer.lamports > 0) {
          transaction.add(
            SystemProgram.transfer({
              fromPubkey: keypair.publicKey,
              toPubkey: new PublicKey(transfer.address),
              lamports: transfer.lamports,
            })
          );
        }
      }

      // Get recent blockhash
      const { blockhash } = await this.connection.getLatestBlockhash();
      transaction.recentBlockhash = blockhash;
      transaction.feePayer = keypair.publicKey;

      // Sign and send
      const signature = await sendAndConfirmTransaction(
        this.connection,
        transaction,
        [keypair],
        {
          commitment: 'confirmed',
        }
      );

      console.log(`[SOL] Split transaction sent: ${signature}`);
      return signature;
    } catch (error) {
      console.error('[SOL] Split transaction failed:', error);
      throw new Error(`Failed to send Solana split transaction: ${error}`);
    }
  }

  /**
   * Derive a full 64-byte Solana keypair from a 32-byte Ed25519 seed
   * The full keypair is: seed (32 bytes) + public key (32 bytes)
   */
  private async deriveFullKeypair(seed: Uint8Array): Promise<Uint8Array> {
    // Use Node.js crypto to derive the public key from the seed
    const { createPrivateKey, createPublicKey } = await import('crypto');
    
    // Create Ed25519 private key from seed
    const privateKeyObj = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'), // ASN.1 prefix for Ed25519 private key
        Buffer.from(seed)
      ]),
      format: 'der',
      type: 'pkcs8'
    });
    
    // Derive public key
    const publicKeyObj = createPublicKey(privateKeyObj);
    const publicKeyDer = publicKeyObj.export({ format: 'der', type: 'spki' });
    
    // Extract raw public key (last 32 bytes of DER encoding)
    const publicKey = publicKeyDer.subarray(-32);
    
    // Combine seed + public key to form the full 64-byte secret key
    const fullKeypair = new Uint8Array(64);
    fullKeypair.set(seed, 0);
    fullKeypair.set(publicKey, 32);
    
    return fullKeypair;
  }

  getRequiredConfirmations(): number {
    return 32;
  }
}

/**
 * CashAddr charset for decoding
 */
const CASHADDR_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/**
 * Base58 alphabet for WIF encoding
 */
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/**
 * Convert a hex private key to WIF (Wallet Import Format)
 * WIF format: version (1 byte) + private key (32 bytes) + compression flag (1 byte) + checksum (4 bytes)
 * Then Base58 encoded
 *
 * @param hexPrivateKey - 64 character hex string (32 bytes)
 * @param compressed - Whether to use compressed public key (default: true)
 * @returns WIF encoded private key (52 characters for compressed)
 */
export function hexToWIF(hexPrivateKey: string, compressed: boolean = true): string {
  // Validate hex private key
  if (!/^[0-9a-fA-F]{64}$/.test(hexPrivateKey)) {
    throw new Error(`Invalid hex private key: expected 64 hex characters, got ${hexPrivateKey.length}`);
  }

  // Version byte for mainnet (0x80)
  const versionByte = 0x80;
  
  // Build the payload: version + private key + (optional) compression flag
  const privateKeyBytes = Buffer.from(hexPrivateKey, 'hex');
  let payload: Buffer;
  
  if (compressed) {
    // Add compression flag (0x01) for compressed public keys
    payload = Buffer.concat([
      Buffer.from([versionByte]),
      privateKeyBytes,
      Buffer.from([0x01])
    ]);
  } else {
    payload = Buffer.concat([
      Buffer.from([versionByte]),
      privateKeyBytes
    ]);
  }
  
  // Calculate checksum: first 4 bytes of double SHA256
  const checksum = bitcoin.crypto.hash256(payload).subarray(0, 4);
  
  // Combine payload and checksum
  const wifBytes = Buffer.concat([payload, checksum]);
  
  // Base58 encode
  const digits = [0];
  for (let i = 0; i < wifBytes.length; i++) {
    let carry = wifBytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  
  let wif = '';
  // Leading zeros
  for (let i = 0; i < wifBytes.length && wifBytes[i] === 0; i++) {
    wif += BASE58_ALPHABET[0];
  }
  // Convert digits to string
  for (let i = digits.length - 1; i >= 0; i--) {
    wif += BASE58_ALPHABET[digits[i]];
  }
  
  return wif;
}

/**
 * Convert CashAddr to legacy Bitcoin address format
 * CashAddr format: bitcoincash:qp... -> Legacy format: 1... or 3...
 * Exported for testing purposes
 */
export function cashAddrToLegacy(cashAddr: string): string {
  // Remove prefix if present
  let address = cashAddr.toLowerCase();
  if (address.startsWith('bitcoincash:')) {
    address = address.substring(12);
  }
  
  // Decode base32
  const data: number[] = [];
  for (const char of address) {
    const index = CASHADDR_CHARSET.indexOf(char);
    if (index === -1) {
      throw new Error(`Invalid CashAddr character: ${char}`);
    }
    data.push(index);
  }
  
  // Remove checksum (last 8 characters = 40 bits)
  const payload = data.slice(0, -8);
  
  // Convert from 5-bit to 8-bit
  let acc = 0;
  let bits = 0;
  const result: number[] = [];
  
  for (const value of payload) {
    acc = (acc << 5) | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      result.push((acc >> bits) & 0xff);
    }
  }
  
  // First byte is version, rest is hash160
  const version = result[0];
  const hash160 = result.slice(1, 21);
  
  // Convert to legacy address
  // Version 0 = P2PKH (starts with 1)
  // Version 8 = P2SH (starts with 3)
  const legacyVersion = version === 0 ? 0x00 : 0x05;
  
  // Build legacy address: version + hash160 + checksum
  const payload2 = Buffer.concat([
    Buffer.from([legacyVersion]),
    Buffer.from(hash160)
  ]);
  
  // Double SHA256 for checksum
  const checksum = bitcoin.crypto.hash256(payload2).subarray(0, 4);
  const addressBytes = Buffer.concat([payload2, checksum]);
  
  // Base58 encode
  const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const digits = [0];
  for (let i = 0; i < addressBytes.length; i++) {
    let carry = addressBytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  
  let legacyAddress = '';
  // Leading zeros
  for (let i = 0; i < addressBytes.length && addressBytes[i] === 0; i++) {
    legacyAddress += BASE58_ALPHABET[0];
  }
  // Convert digits to string
  for (let i = digits.length - 1; i >= 0; i--) {
    legacyAddress += BASE58_ALPHABET[digits[i]];
  }
  
  return legacyAddress;
}

/**
 * Bitcoin Cash provider implementation (extends Bitcoin with different network)
 */
export class BitcoinCashProvider extends BitcoinProvider {
  chain: BlockchainType = 'BCH';

  constructor(rpcUrl: string) {
    // BCH uses the same network parameters as BTC mainnet for legacy addresses
    super(rpcUrl, false);
  }

  /**
   * Convert address to legacy format if needed for API calls
   */
  private toLegacyAddress(address: string): string {
    if (address.startsWith('bitcoincash:') || address.startsWith('q') || address.startsWith('p')) {
      try {
        return cashAddrToLegacy(address);
      } catch (error) {
        console.error('[BCH] Failed to convert CashAddr to legacy:', error);
        return address;
      }
    }
    return address;
  }

  /**
   * Override UTXO fetching for BCH
   * Uses Blockchair API since Tatum doesn't have a direct UTXO endpoint for BCH
   */
  protected async getUTXOs(address: string): Promise<UTXO[]> {
    // Convert to legacy address for API calls
    const legacyAddress = this.toLegacyAddress(address);
    console.log(`[BCH] Fetching UTXOs for ${address} (legacy: ${legacyAddress})`);

    // Try Haskoin first: keyless, and the only source in this chain verified
    // to still answer. Blockchair rate-limits hard without a key (HTTP 430),
    // fullstack.cash below has retired its v5 API, and the CryptoAPIs
    // unspent-outputs route is gated behind a paid plan on our subscription.
    // An address with nothing to spend answers `[]`, not an error.
    try {
      const haskoinUrl = `https://api.haskoin.com/bch/address/${address}/unspent?limit=100`;
      const response = await axios.get(haskoinUrl);
      const utxos = Array.isArray(response.data) ? response.data : [];
      console.log(`[BCH] Haskoin found ${utxos.length} UTXOs`);

      if (utxos.length > 0) {
        return utxos.map((utxo: any) => ({
          txid: utxo.txid,
          vout: utxo.index,
          value: utxo.value, // satoshis
        }));
      }
    } catch (haskoinError: any) {
      console.error(
        '[BCH] Haskoin UTXO fetch failed:',
        haskoinError.response?.status || haskoinError.message
      );
    }

    // Then Blockchair
    try {
      const blockchairUrl = `https://api.blockchair.com/bitcoin-cash/dashboards/address/${legacyAddress}?limit=100`;
      console.log(`[BCH] Blockchair UTXO URL: ${blockchairUrl}`);
      
      const response = await axios.get(blockchairUrl);
      const addressData = response.data?.data?.[legacyAddress];
      
      if (!addressData) {
        console.log(`[BCH] No address data from Blockchair for ${legacyAddress}`);
        throw new Error('Address not found in Blockchair');
      }
      
      const utxos = addressData.utxo || [];
      console.log(`[BCH] Blockchair found ${utxos.length} UTXOs`);
      
      return utxos.map((utxo: any) => ({
        txid: utxo.transaction_hash,
        vout: utxo.index,
        value: utxo.value, // Already in satoshis
      }));
    } catch (blockchairError: any) {
      console.error('[BCH] Blockchair UTXO fetch failed:', blockchairError.response?.status || blockchairError.message);
    }

    // Fallback to Fullstack.cash API
    try {
      // Fullstack.cash accepts CashAddr format
      const fullstackUrl = `https://api.fullstack.cash/v5/electrumx/utxos/${address}`;
      console.log(`[BCH] Fullstack.cash UTXO URL: ${fullstackUrl}`);
      
      const response = await axios.get(fullstackUrl);
      
      if (response.data?.success && response.data?.utxos) {
        const utxos = response.data.utxos;
        console.log(`[BCH] Fullstack.cash found ${utxos.length} UTXOs`);
        
        return utxos.map((utxo: any) => ({
          txid: utxo.tx_hash,
          vout: utxo.tx_pos,
          value: utxo.value, // Already in satoshis
        }));
      }
    } catch (fullstackError: any) {
      console.error('[BCH] Fullstack.cash UTXO fetch failed:', fullstackError.response?.status || fullstackError.message);
    }

    // Last resort: Try CryptoAPIs
    const cryptoApisKey = process.env.CRYPTO_APIS_KEY;
    if (cryptoApisKey) {
      try {
        // Remove bitcoincash: prefix for CryptoAPIs
        let cashAddrShort = address.toLowerCase();
        if (cashAddrShort.startsWith('bitcoincash:')) {
          cashAddrShort = cashAddrShort.substring(12);
        }
        
        const cryptoApisUrl = `https://rest.cryptoapis.io/blockchain-data/bitcoin-cash/mainnet/addresses/${cashAddrShort}/unspent-outputs?limit=50`;
        console.log(`[BCH] CryptoAPIs UTXO URL: ${cryptoApisUrl}`);
        
        const response = await axios.get(cryptoApisUrl, {
          headers: {
            'X-API-Key': cryptoApisKey,
          },
        });
        
        const items = response.data?.data?.items || [];
        console.log(`[BCH] CryptoAPIs found ${items.length} UTXOs`);
        
        return items.map((utxo: any) => ({
          txid: utxo.transactionId,
          vout: utxo.index,
          value: Math.round(parseFloat(utxo.amount) * 100000000),
        }));
      } catch (cryptoApisError: any) {
        console.error('[BCH] CryptoAPIs UTXO fetch failed:', cryptoApisError.response?.status || cryptoApisError.message);
      }
    }

    throw new Error('Failed to fetch BCH UTXOs from all available APIs');
  }

  /**
   * Fetch raw transaction hex for BCH
   * Used for building PSBT inputs
   */
  protected async getRawTransaction(txid: string): Promise<string> {
    // Try Blockchair first
    try {
      const blockchairUrl = `https://api.blockchair.com/bitcoin-cash/raw/transaction/${txid}`;
      console.log(`[BCH] Fetching raw tx from Blockchair: ${txid}`);
      const response = await axios.get(blockchairUrl);
      const rawHex = response.data?.data?.[txid]?.raw_transaction;
      if (rawHex) {
        return rawHex;
      }
    } catch (error: any) {
      console.error('[BCH] Blockchair raw tx fetch failed:', error.response?.status || error.message);
    }

    // Try Fullstack.cash
    try {
      const fullstackUrl = `https://api.fullstack.cash/v5/rawtransactions/getRawTransaction/${txid}?verbose=false`;
      console.log(`[BCH] Fetching raw tx from Fullstack.cash: ${txid}`);
      const response = await axios.get(fullstackUrl);
      if (response.data) {
        return response.data;
      }
    } catch (error: any) {
      console.error('[BCH] Fullstack.cash raw tx fetch failed:', error.response?.status || error.message);
    }

    throw new Error(`Failed to fetch raw transaction ${txid} for BCH`);
  }

  /**
   * Override broadcast for BCH
   */
  protected async broadcastTransaction(txHex: string): Promise<string> {
    try {
      const apiKey = process.env.TATUM_API_KEY;
      if (!apiKey) {
        throw new Error('TATUM_API_KEY not configured');
      }

      const response = await axios.post(
        'https://api.tatum.io/v3/bcash/broadcast',
        { txData: txHex },
        {
          headers: {
            'x-api-key': apiKey,
            'Content-Type': 'application/json',
          },
        }
      );

      return response.data.txId;
    } catch (error: any) {
      console.error('[BCH] Failed to broadcast transaction:', error.response?.data || error);
      throw new Error(`Failed to broadcast BCH transaction: ${error.response?.data?.message || error}`);
    }
  }

  /**
   * Override sendSplitTransaction for BCH
   * Uses Tatum's transaction API which handles SIGHASH_FORKID signing
   * BCH requires SIGHASH_FORKID (0x40) flag which bitcoinjs-lib doesn't support
   */
  async sendSplitTransaction(
    from: string,
    recipients: Array<{ address: string; amount: string }>,
    privateKey: string
  ): Promise<string> {
    try {
      const apiKey = process.env.TATUM_API_KEY;
      if (!apiKey) {
        throw new Error('TATUM_API_KEY not configured');
      }

      // Convert addresses to legacy format for Tatum API
      const fromLegacy = this.toLegacyAddress(from);
      
      // Fetch UTXOs using our BCH-specific method
      const utxos = await this.getUTXOs(from);
      if (utxos.length === 0) {
        throw new Error('No UTXOs available for spending');
      }

      // Calculate totals
      const totalAvailable = utxos.reduce((sum, utxo) => sum + utxo.value, 0);
      
      // BCH dust limit
      const DUST_LIMIT = 546;
      const SATOSHIS_PER_BYTE = 1; // BCH has much lower fees

      // Prepare outputs for Tatum API
      const tatumOutputs: Array<{ address: string; value: number }> = [];
      let totalToSend = 0;

      for (const recipient of recipients) {
        const satoshis = Math.round(parseFloat(recipient.amount) * 100000000);
        if (satoshis > DUST_LIMIT) {
          // Convert recipient address to legacy if needed
          const legacyRecipient = this.toLegacyAddress(recipient.address);
          tatumOutputs.push({ address: legacyRecipient, value: satoshis });
          totalToSend += satoshis;
        }
      }

      // Estimate fee
      const estimatedSize = utxos.length * 148 + (tatumOutputs.length + 1) * 34 + 10;
      const fee = estimatedSize * SATOSHIS_PER_BYTE;

      console.log(`[BCH] Split: balance=${totalAvailable}, total=${totalToSend}, fee=${fee}`);

      // Adjust amounts if needed
      if (totalToSend + fee > totalAvailable) {
        const ratio = (totalAvailable - fee) / totalToSend;
        console.log(`[BCH] Adjusting split amounts by ratio ${ratio}`);
        
        for (const output of tatumOutputs) {
          output.value = Math.floor(output.value * ratio);
        }
        totalToSend = tatumOutputs.reduce((sum, o) => sum + o.value, 0);
      }

      // Add change output if there's enough left
      const change = totalAvailable - totalToSend - fee;
      if (change > DUST_LIMIT) {
        tatumOutputs.push({ address: fromLegacy, value: change });
      }

      // Convert hex private key to WIF format for Tatum API
      // Tatum expects WIF format (52 characters for compressed keys)
      let wifPrivateKey: string;
      try {
        // Check if already in WIF format (starts with K, L, or 5 for mainnet)
        if (/^[KL5][1-9A-HJ-NP-Za-km-z]{50,51}$/.test(privateKey)) {
          wifPrivateKey = privateKey;
          console.log(`[BCH] Private key already in WIF format`);
        } else {
          // Convert from hex to WIF
          wifPrivateKey = hexToWIF(privateKey, true);
          console.log(`[BCH] Converted hex private key to WIF format (${wifPrivateKey.length} chars)`);
        }
      } catch (conversionError) {
        console.error(`[BCH] Failed to convert private key to WIF:`, conversionError);
        throw new Error(`Private key conversion failed: ${conversionError}`);
      }

      // Build Tatum API request
      // Tatum's BCH transaction endpoint handles SIGHASH_FORKID signing
      const tatumRequest = {
        fromUTXO: utxos.map(utxo => ({
          txHash: utxo.txid,
          index: utxo.vout,
          privateKey: wifPrivateKey,
        })),
        to: tatumOutputs.map(output => ({
          address: output.address,
          value: output.value / 100000000, // Convert satoshis to BCH
        })),
      };

      console.log(`[BCH] Sending transaction via Tatum API with ${utxos.length} inputs and ${tatumOutputs.length} outputs`);

      const response = await axios.post(
        'https://api.tatum.io/v3/bcash/transaction',
        tatumRequest,
        {
          headers: {
            'x-api-key': apiKey,
            'Content-Type': 'application/json',
          },
        }
      );

      const txId = response.data.txId;
      console.log(`[BCH] Split transaction sent: ${txId}`);

      return txId;
    } catch (error: any) {
      console.error('[BCH] Split transaction failed:', error.response?.data || error);
      throw new Error(`Failed to send BCH split transaction: ${error.response?.data?.message || error}`);
    }
  }

  /**
   * Override sendTransaction for BCH
   * Uses Tatum's transaction API which handles SIGHASH_FORKID signing
   */
  async sendTransaction(
    from: string,
    to: string,
    amount: string,
    privateKey: string
  ): Promise<string> {
    // Use sendSplitTransaction with a single recipient
    return this.sendSplitTransaction(from, [{ address: to, amount }], privateKey);
  }

  /**
   * Read the confirmed BCH balance.
   *
   * Tatum used to lead here, but its `/v3/bcash/address/balance/{address}`
   * route now rejects any address with "xpub must be a valid mainnet BCH
   * xpub" — the key is still good for `/v3/bitcoin/` and `/v3/dogecoin/`,
   * it is this chain's route that changed. With Blockchair behind it also
   * rate-limiting to HTTP 430 without a key, both arms failed and this
   * returned "0", which is indistinguishable from an empty address.
   */
  async getBalance(address: string): Promise<string> {
    try {
      // Convert to legacy address for API calls
      const legacyAddress = this.toLegacyAddress(address);
      console.log(`[BCH Provider] Original address: ${address}`);
      console.log(`[BCH Provider] Legacy address: ${legacyAddress}`);

      const response = await axios.get(
        `https://api.haskoin.com/bch/address/${address}/balance`
      );
      if (typeof response.data?.confirmed !== 'number') {
        throw new Error('Haskoin returned no confirmed balance');
      }
      // Haskoin reports satoshis.
      return (response.data.confirmed / 100000000).toString();
    } catch (error: any) {
      console.error(`[BCH] Failed to fetch BCH balance for ${address}:`, error.response?.status, '-', JSON.stringify(error.response?.data || error.message));
      
      // Try Blockchair as fallback
      try {
        const legacyAddress = this.toLegacyAddress(address);
        const response = await axios.get(
          `https://api.blockchair.com/bitcoin-cash/dashboards/address/${legacyAddress}`
        );
        const balance = response.data?.data?.[legacyAddress]?.address?.balance || 0;
        return (balance / 100000000).toString();
      } catch (blockchairError) {
        console.error('[BCH] Blockchair fallback also failed:', blockchairError);
        return '0';
      }
    }
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    try {
      const apiKey = process.env.TATUM_API_KEY;
      if (!apiKey) {
        // Fallback to Blockchair
        const response = await axios.get(
          `https://api.blockchair.com/bitcoin-cash/dashboards/transaction/${txHash}`
        );
        const tx = response.data?.data?.[txHash]?.transaction;
        if (!tx) {
          throw new Error('Transaction not found');
        }
        
        return {
          hash: txHash,
          from: response.data?.data?.[txHash]?.inputs?.[0]?.recipient || '',
          to: response.data?.data?.[txHash]?.outputs?.[0]?.recipient || '',
          value: (response.data?.data?.[txHash]?.outputs?.[0]?.value / 100000000).toString(),
          confirmations: tx.block_id ? 1 : 0,
          blockNumber: tx.block_id,
          timestamp: new Date(tx.time).getTime() / 1000,
          status: tx.block_id ? 'confirmed' : 'pending',
        };
      }

      const response = await axios.get(
        `https://api.tatum.io/v3/bcash/transaction/${txHash}`,
        {
          headers: {
            'x-api-key': apiKey,
          },
        }
      );
      
      const tx = response.data;
      return {
        hash: tx.hash,
        from: tx.inputs?.[0]?.coin?.address || '',
        to: tx.outputs?.[0]?.address || '',
        value: tx.outputs?.[0]?.value || '0',
        confirmations: tx.confirmations || 0,
        blockNumber: tx.blockNumber,
        timestamp: tx.time,
        status: tx.confirmations > 0 ? 'confirmed' : 'pending',
      };
    } catch (error) {
      throw new Error(`Failed to fetch BCH transaction: ${error}`);
    }
  }

  getRequiredConfirmations(): number {
    return 6; // BCH typically needs more confirmations
  }
}

/**
 * BNB (Binance Smart Chain) provider - EVM compatible
 */
export class BnbProvider extends EthereumProvider {
  chain: BlockchainType = 'BNB';

  constructor(rpcUrl: string) {
    super(rpcUrl);
  }

  getRequiredConfirmations(): number {
    return 15;
  }
}

/**
 * Dogecoin provider - similar to Bitcoin but with different network params
 *
 * Reads (balance, transactions, unspent outputs, status) come from SoChain
 * (https://sochain.com/api/v3), keyless by default; set SOCHAIN_API_KEY for a
 * higher allowance. SoChain does not broadcast, so sending stays on
 * Blockcypher's transaction API.
 */
export class DogecoinProvider implements BlockchainProvider {
  chain: BlockchainType = 'DOGE';
  rpcUrl: string;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  async getBalance(address: string): Promise<string> {
    try {
      const { confirmed } = await getSoChainBalance('DOGE', address);
      return satoshisToCoins(confirmed);
    } catch (error) {
      console.error('[DOGE] Error fetching balance:', error);
      return '0';
    }
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    try {
      const tx = await getSoChainTransaction('DOGE', txHash);
      let status: TransactionDetails['status'] = tx.confirmations > 0 ? 'confirmed' : 'pending';

      // An unconfirmed transaction may already be lost: replaced by another
      // spend of its inputs, or dropped from the mempool. Report that as
      // failed rather than leaving it pending forever.
      if (status === 'pending') {
        try {
          const { status: state } = await getSoChainTransactionStatus('DOGE', txHash);
          if (state === 'replaced' || state === 'dropped') status = 'failed';
        } catch (statusError) {
          console.error('[DOGE] Error fetching transaction status:', statusError);
        }
      }

      return {
        hash: tx.hash,
        from: tx.inputs[0]?.address || '',
        to: tx.outputs[0]?.address || '',
        value: tx.outputs[0] ? satoshisToCoins(tx.outputs[0].value) : '0',
        confirmations: tx.confirmations,
        blockNumber: tx.blockHeight ?? undefined,
        timestamp: tx.time ?? undefined,
        status,
      };
    } catch (error) {
      throw new Error(`Failed to fetch DOGE transaction: ${error}`);
    }
  }

  /**
   * Confirmed spendable outputs of an address, in exact satoshis, each with
   * its funding transaction (needed to sign legacy P2PKH inputs).
   * Unconfirmed outputs are left out, as for BTC.
   */
  protected async getUTXOs(address: string): Promise<Array<UTXO & { txHex?: string }>> {
    const outputs = await getSoChainUnspentOutputs('DOGE', address);
    return outputs
      .filter((out) => out.block !== null)
      .map((out) => {
        if (out.value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('UTXO value out of range');
        return {
          txid: out.txid,
          vout: out.vout,
          value: Number(out.value),
          scriptPubKey: out.scriptPubKey,
          txHex: out.txHex,
        };
      });
  }

  async sendTransaction(
    from: string,
    to: string,
    amount: string,
    privateKey: string
  ): Promise<string> {
    // Use Blockcypher's transaction API for DOGE
    const satoshis = Math.round(parseFloat(amount) * 100000000);

    // Step 1: Create a new transaction skeleton
    const newTxRes = await axios.post(
      'https://api.blockcypher.com/v1/doge/main/txs/new',
      {
        inputs: [{ addresses: [from] }],
        outputs: [{ addresses: [to], value: satoshis }],
      }
    );

    const tmptx = newTxRes.data;

    // Step 2: Sign the transaction using tiny-secp256k1
    const secp = await import('tiny-secp256k1');
    const privKeyHex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
    const privKeyBuf = Buffer.from(privKeyHex, 'hex');
    const pubKeyBuf = secp.pointFromScalar(privKeyBuf);
    if (!pubKeyBuf) throw new Error('Invalid private key');

    const signatures: string[] = [];
    const pubkeys: string[] = [];

    for (const tosign of tmptx.tosign) {
      const msgHash = Buffer.from(tosign, 'hex');
      const sigBuf = secp.sign(msgHash, privKeyBuf);
      // Convert to DER format
      signatures.push(Buffer.from(sigBuf).toString('hex'));
      pubkeys.push(Buffer.from(pubKeyBuf).toString('hex'));
    }

    // Step 3: Send signed transaction
    const sendRes = await axios.post(
      'https://api.blockcypher.com/v1/doge/main/txs/send',
      {
        ...tmptx,
        signatures,
        pubkeys,
      }
    );

    return sendRes.data.tx.hash;
  }

  getRequiredConfirmations(): number {
    return 6;
  }
}

/**
 * XRP (Ripple) provider implementation using xrpl.js
 */
export class XrpProvider implements BlockchainProvider {
  chain: BlockchainType = 'XRP';
  rpcUrl: string;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  async getBalance(address: string): Promise<string> {
    try {
      const response = await axios.post(this.rpcUrl, {
        method: 'account_info',
        params: [{ account: address, ledger_index: 'validated' }],
      });
      const balance = response.data.result?.account_data?.Balance;
      if (!balance) return '0';
      return (Number(balance) / 1_000_000).toString();
    } catch (error: any) {
      if (error?.response?.data?.result?.error === 'actNotFound') return '0';
      console.error('[XRP] Error fetching balance:', error);
      return '0';
    }
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    try {
      const response = await axios.post(this.rpcUrl, {
        method: 'tx',
        params: [{ transaction: txHash }],
      });
      const tx = response.data.result;
      const confirmed = tx.validated === true;
      return {
        hash: tx.hash,
        from: tx.Account || '',
        to: tx.Destination || '',
        value: tx.Amount ? (Number(tx.Amount) / 1_000_000).toString() : '0',
        confirmations: confirmed ? 1 : 0,
        blockNumber: tx.ledger_index,
        timestamp: tx.date ? tx.date + 946684800 : undefined, // XRP epoch offset
        status: confirmed ? (tx.meta?.TransactionResult === 'tesSUCCESS' ? 'confirmed' : 'failed') : 'pending',
      };
    } catch (error) {
      throw new Error(`Failed to fetch XRP transaction: ${error}`);
    }
  }

  async sendTransaction(
    from: string,
    to: string,
    amount: string,
    privateKey: string
  ): Promise<string> {
    const { Client, Wallet } = await getXrpl();
    const client = new Client(this.rpcUrl.replace(/^http/, 'ws'));
    try {
      await client.connect();

      // Create wallet from hex private key
      const privHex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
      const wallet = Wallet.fromEntropy(Buffer.from(privHex, 'hex'));

      const payment = {
        TransactionType: 'Payment' as const,
        Account: from,
        Destination: to,
        Amount: String(Math.round(parseFloat(amount) * 1_000_000)),
      };

      const prepared = await client.autofill(payment);
      const signed = wallet.sign(prepared);
      const result = await client.submitAndWait(signed.tx_blob);
      return result.result.hash;
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  getRequiredConfirmations(): number {
    return 1;
  }
}

/**
 * ADA (Cardano) provider implementation using Blockfrost API
 */
export class AdaProvider implements BlockchainProvider {
  chain: BlockchainType = 'ADA';
  rpcUrl: string;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  private get headers() {
    return { project_id: process.env.BLOCKFROST_API_KEY || '' };
  }

  async getBalance(address: string): Promise<string> {
    try {
      const response = await axios.get(`${this.rpcUrl}/addresses/${address}`, {
        headers: this.headers,
      });
      const lovelace = response.data.amount?.find((a: any) => a.unit === 'lovelace');
      if (!lovelace) return '0';
      return (Number(lovelace.quantity) / 1_000_000).toString();
    } catch (error: any) {
      if (error?.response?.status === 404) return '0';
      console.error('[ADA] Error fetching balance:', error);
      return '0';
    }
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    try {
      const [txRes, utxoRes] = await Promise.all([
        axios.get(`${this.rpcUrl}/txs/${txHash}`, { headers: this.headers }),
        axios.get(`${this.rpcUrl}/txs/${txHash}/utxos`, { headers: this.headers }),
      ]);
      const tx = txRes.data;
      const utxos = utxoRes.data;

      const fromAddr = utxos.inputs?.[0]?.address || '';
      const toOutput = utxos.outputs?.[0];
      const toAddr = toOutput?.address || '';
      const lovelace = toOutput?.amount?.find((a: any) => a.unit === 'lovelace');
      const value = lovelace ? (Number(lovelace.quantity) / 1_000_000).toString() : '0';

      return {
        hash: tx.hash,
        from: fromAddr,
        to: toAddr,
        value,
        confirmations: tx.block ? 15 : 0, // Blockfrost only returns confirmed txs
        blockNumber: tx.block_height,
        timestamp: tx.block_time,
        status: tx.block ? 'confirmed' : 'pending',
      };
    } catch (error) {
      throw new Error(`Failed to fetch ADA transaction: ${error}`);
    }
  }

  async sendTransaction(
    from: string,
    to: string,
    amount: string,
    privateKey: string
  ): Promise<string> {
    try {
      const CardanoWasm = await getCardanoSerializationLib();

      // 1. Fetch UTXOs
      const utxoRes = await axios.get(`${this.rpcUrl}/addresses/${from}/utxos`, {
        headers: this.headers,
      });
      const utxos = utxoRes.data;
      if (!utxos || utxos.length === 0) throw new Error('No UTXOs available');

      // 2. Fetch protocol parameters
      const paramsRes = await axios.get(`${this.rpcUrl}/epochs/latest/parameters`, {
        headers: this.headers,
      });
      const params = paramsRes.data;

      // 3. Build transaction
      const lovelaceAmount = BigInt(Math.round(parseFloat(amount) * 1_000_000));

      const txBuilder = CardanoWasm.TransactionBuilder.new(
        CardanoWasm.TransactionBuilderConfigBuilder.new()
          .fee_algo(CardanoWasm.LinearFee.new(
            CardanoWasm.BigNum.from_str(params.min_fee_a.toString()),
            CardanoWasm.BigNum.from_str(params.min_fee_b.toString()),
          ))
          .pool_deposit(CardanoWasm.BigNum.from_str(params.pool_deposit))
          .key_deposit(CardanoWasm.BigNum.from_str(params.key_deposit))
          .coins_per_utxo_byte(CardanoWasm.BigNum.from_str(
            (params.coins_per_utxo_size || params.coins_per_utxo_word || '4310').toString()
          ))
          .max_tx_size(params.max_tx_size || 16384)
          .max_value_size(parseInt(params.max_val_size || '5000'))
          .build()
      );

      // Add inputs
      let totalInput = BigInt(0);
      for (const utxo of utxos) {
        const lovelaceIn = utxo.amount?.find((a: any) => a.unit === 'lovelace');
        if (!lovelaceIn) continue;
        const utxoAmount = BigInt(lovelaceIn.quantity);

        // Extract the public key hash from the sender address for add_key_input
        const senderAddr = CardanoWasm.Address.from_bech32(from);
        const baseAddr = CardanoWasm.BaseAddress.from_address(senderAddr)
          || CardanoWasm.EnterpriseAddress.from_address(senderAddr);
        const keyHash = baseAddr
          ? (baseAddr as any).payment_cred().to_keyhash()
          : CardanoWasm.Ed25519KeyHash.from_bytes(
              CardanoWasm.Address.from_bech32(from).to_bytes().slice(1, 29)
            );

        txBuilder.add_key_input(
          keyHash,
          CardanoWasm.TransactionInput.new(
            CardanoWasm.TransactionHash.from_bytes(Buffer.from(utxo.tx_hash, 'hex')),
            utxo.output_index
          ),
          CardanoWasm.Value.new(CardanoWasm.BigNum.from_str(lovelaceIn.quantity))
        );
        totalInput += utxoAmount;
        if (totalInput >= lovelaceAmount + BigInt(500_000)) break; // enough for amount + fee estimate
      }

      // Add output
      txBuilder.add_output(
        CardanoWasm.TransactionOutput.new(
          CardanoWasm.Address.from_bech32(to),
          CardanoWasm.Value.new(CardanoWasm.BigNum.from_str(lovelaceAmount.toString()))
        )
      );

      // Add change back to sender
      txBuilder.add_change_if_needed(CardanoWasm.Address.from_bech32(from));

      // Build transaction body
      const txBody = txBuilder.build();

      // 4. Sign using FixedTransaction which handles hashing internally
      const privHex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
      const privKeyObj = CardanoWasm.PrivateKey.from_normal_bytes(Buffer.from(privHex, 'hex'));

      const witnesses = CardanoWasm.TransactionWitnessSet.new();
      const unsignedTx = CardanoWasm.Transaction.new(txBody, witnesses);
      const fixedTx = CardanoWasm.FixedTransaction.from_bytes(unsignedTx.to_bytes());
      fixedTx.sign_and_add_vkey_signature(privKeyObj);
      const txBytes = fixedTx.to_bytes();

      // 5. Submit
      const submitRes = await axios.post(
        `${this.rpcUrl}/tx/submit`,
        Buffer.from(txBytes),
        {
          headers: {
            ...this.headers,
            'Content-Type': 'application/cbor',
          },
        }
      );

      return submitRes.data; // Blockfrost returns the tx hash as string
    } catch (error: any) {
      throw new Error(`Failed to send ADA transaction: ${error?.message || error}`);
    }
  }

  getRequiredConfirmations(): number {
    return 15;
  }
}

/**
 * USDT (TRC-20) on TRON, read through TronGrid (lib/tron/client).
 *
 * Read-only on purpose: a TRC-20 sweep needs the TRON gas relayer to pay for
 * energy first, so forwarding goes through lib/tron/forward from
 * secure-forwarding rather than a generic sendTransaction.
 */
export class TronUsdtProvider implements BlockchainProvider {
  chain: BlockchainType = 'USDT_TRON';
  rpcUrl: string;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  async getBalance(address: string): Promise<string> {
    const { getTrc20Balance, fromTokenUnits } = await import('@/lib/tron/client');
    return String(fromTokenUnits(await getTrc20Balance(address)));
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    const { getSolidifiedTxInfo } = await import('@/lib/tron/client');
    const info = await getSolidifiedTxInfo(txHash);
    return {
      hash: txHash,
      from: '',
      to: '',
      value: '0',
      // Solidified = irreversible on TRON, so it counts as fully confirmed.
      confirmations: info.found ? this.getRequiredConfirmations() : 0,
      blockNumber: info.blockNumber,
      status: !info.found ? 'pending' : info.result === 'SUCCESS' ? 'confirmed' : 'failed',
    };
  }

  /** TRON solidifies a block after ~19 confirmations. */
  getRequiredConfirmations(): number {
    return 19;
  }
}

/**
 * Convert a decimal XNO amount string to raw (10^30) without float math.
 * Accepts scientific notation (what `String(number)` yields for tiny values)
 * and truncates digits beyond the 30th decimal rather than rejecting them.
 */
export function nanoAmountToRaw(amount: string): bigint {
  const s = String(amount).trim();
  // Exponent form is expanded from its digits, not through toFixed, which
  // would surface the binary float's noise (1e-7 -> 0.0000000999999...).
  const e = s.match(/^(\d+)(?:\.(\d+))?e([+-]?\d+)$/i);
  if (e) {
    const frac = e[2] ?? '';
    const digits = BigInt(e[1] + frac);
    const shift = 30 + Number(e[3]) - frac.length;
    return shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
  }
  const m = s.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`Invalid XNO amount: ${amount}`);
  const frac = (m[2] ?? '').slice(0, 30);
  return xnoToRaw(frac ? `${m[1]}.${frac}` : m[1]);
}

/**
 * Nano (XNO). Account-based and feeless; amounts are raw (10^30 per XNO) and
 * only ever handled as BigInt. A payment to an address sits "receivable" until
 * that account publishes a receive block, so the balance this reports is
 * confirmed balance + confirmed receivable.
 */
export class NanoProvider implements BlockchainProvider {
  chain: BlockchainType = 'NANO';
  rpcUrl: string;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  private rpc() {
    return createNanoRpc(this.rpcUrl || null);
  }

  /** Balance + confirmed receivable, as a decimal XNO string (exact). */
  async getBalance(address: string): Promise<string> {
    const state = await getNanoAccountState(address, this.rpc());
    return rawToXno(state.balanceRaw + state.receivableRaw);
  }

  async getTransaction(txHash: string): Promise<TransactionDetails> {
    const hash = normalizeNanoBlockHash(txHash);
    if (!hash) throw new Error(`Invalid Nano block hash: ${txHash}`);
    const info = await this.rpc()({ action: 'block_info', json_block: 'true', hash });
    if (!info || info.error) {
      throw new Error(`Failed to fetch Nano block: ${info?.error ?? 'no response'}`);
    }
    const confirmed = info.confirmed === true || info.confirmed === 'true';
    const subtype = String(info.subtype ?? '');
    const blockAccount = String(info.block_account ?? info.contents?.account ?? '');
    // For a send, the counterparty in `contents.link_as_account` is the
    // destination; for a receive, it is the account that sent.
    const counterparty = String(info.contents?.link_as_account ?? '');
    const isSend = subtype === 'send';
    return {
      hash,
      from: isSend ? blockAccount : counterparty,
      to: isSend ? counterparty : blockAccount,
      value: info.amount ? rawToXno(String(info.amount)) : '0',
      confirmations: confirmed ? 1 : 0,
      blockNumber: info.height ? Number(info.height) : undefined,
      timestamp: info.local_timestamp ? Number(info.local_timestamp) : undefined,
      status: confirmed ? 'confirmed' : 'pending',
    };
  }

  /**
   * Send `amount` XNO. Pockets receivables first (sendNano does). Sends from
   * one account chain on its frontier, so callers must await each send before
   * starting the next from the same address.
   */
  async sendTransaction(from: string, to: string, amount: string, privateKey: string): Promise<string> {
    const keyHex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
    const key = nanoHexToBytes(keyHex);
    if (key.length !== 32) throw new Error('Nano private key must be 32 bytes');
    const owner = nanoAddressFromPrivateKey(key);
    if (from && normalizeNanoAddress(from) !== owner) {
      throw new Error('Nano private key does not match the sending address');
    }
    const amountRaw = nanoAmountToRaw(amount);
    if (amountRaw <= 0n) throw new Error('Nano send amount must be positive');
    return sendNano(key, to, amountRaw, { rpc: this.rpc() });
  }

  /** A cemented (confirmed) block is final on Nano. */
  getRequiredConfirmations(): number {
    return 1;
  }
}

/**
 * Factory function to get the appropriate provider for a blockchain
 */
export function getProvider(
  chain: BlockchainType,
  rpcUrl: string
): BlockchainProvider {
  switch (chain) {
    case 'BTC':
      return new BitcoinProvider(rpcUrl);
    case 'BCH':
      return new BitcoinCashProvider(rpcUrl);
    case 'ETH':
    case 'USDT':
    case 'USDT_ETH':
    case 'USDC':
    case 'USDC_ETH':
    case 'USDC_BASE':
      return new EthereumProvider(rpcUrl);
    case 'POL':
    case 'USDT_POL':
    case 'USDC_POL':
      return new PolygonProvider(rpcUrl);
    case 'SOL':
    case 'USDT_SOL':
    case 'USDC_SOL':
      return new SolanaProvider(rpcUrl);
    case 'BNB':
      return new BnbProvider(rpcUrl);
    case 'DOGE':
      return new DogecoinProvider(rpcUrl);
    case 'XRP':
      return new XrpProvider(rpcUrl);
    case 'ADA':
      return new AdaProvider(rpcUrl);
    case 'USDT_TRON':
      return new TronUsdtProvider(rpcUrl);
    case 'NANO':
      return new NanoProvider(rpcUrl);
    default:
      throw new Error(`Unsupported blockchain: ${chain}`);
  }
}

/**
 * Get RPC URL from environment variables
 */
export function getRpcUrl(chain: BlockchainType): string {
  const urls: Record<BlockchainType, string> = {
    BTC: process.env.BITCOIN_RPC_URL || 'https://blockchain.info',
    BCH: process.env.BCH_RPC_URL || 'https://bch.blockchain.info',
    ETH: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    POL: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
    SOL: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    DOGE: process.env.DOGE_RPC_URL || 'https://api.blockcypher.com/v1/doge/main',
    XRP: process.env.XRP_RPC_URL || 'https://xrplcluster.com',
    ADA: process.env.ADA_RPC_URL || 'https://cardano-mainnet.blockfrost.io/api/v0',
    BNB: process.env.BNB_RPC_URL || 'https://bsc-dataseed.binance.org',
    USDT: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    USDT_ETH: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    USDT_POL: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
    USDT_SOL: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    USDT_TRON: process.env.TRON_API_URL || 'https://api.trongrid.io',
    USDC: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    USDC_ETH: process.env.ETHEREUM_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    USDC_POL: process.env.POLYGON_RPC_URL || 'https://polygon-bor-rpc.publicnode.com',
    USDC_SOL: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    USDC_BASE: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
    NANO: process.env.NANO_RPC_URL || 'https://rpc.nano.to',
    AKT: process.env.AKASH_REST_URL || 'https://rest-akash.ecostake.com',
  };

  return urls[chain];
}
