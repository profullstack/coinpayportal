/**
 * CoinPay SDK
 * Cryptocurrency payment integration for Node.js
 *
 * @module @profullstack/coinpay
 *
 * @example
 * // Quick start
 * import { CoinPayClient, Blockchain } from '@profullstack/coinpay';
 *
 * const client = new CoinPayClient({ apiKey: 'cp_live_xxxxx' });
 *
 * const payment = await client.createPayment({
 *   businessId: 'your-business-id',
 *   amount: 100,
 *   blockchain: Blockchain.BTC,
 *   description: 'Order #12345'
 * });
 *
 * @example
 * // Wallet usage
 * import { WalletClient } from '@profullstack/coinpay';
 *
 * // Create a new wallet
 * const wallet = await WalletClient.create({ words: 12, chains: ['BTC', 'ETH'] });
 * console.log('Backup your seed:', wallet.getMnemonic());
 *
 * // Or import existing
 * const wallet = await WalletClient.fromSeed('your twelve word mnemonic phrase ...');
 *
 * @example
 * // Swap usage
 * import { SwapClient } from '@profullstack/coinpay';
 *
 * const swap = new SwapClient({ walletId: 'your-wallet-id' });
 * const quote = await swap.getSwapQuote('BTC', 'ETH', 0.1);
 */

import { CoinPayClient } from './client.js';
import { AgentWalletClient } from './agents.js';
import {
  createPayment,
  getPayment,
  listPayments,
  Blockchain,
  Cryptocurrency,
  PaymentStatus,
  FiatCurrency,
} from './payments.js';
import {
  getTokens,
  getSupportedCoins,
  getSupportedCoins as getSupportedPaymentCoins,
} from './tokens.js';
import {
  verifyWebhookSignature,
  generateWebhookSignature,
  parseWebhookPayload,
  createWebhookHandler,
  WebhookEvent,
} from './webhooks.js';

import {
  createEscrow,
  getEscrow,
  listEscrows,
  releaseEscrow,
  refundEscrow,
  disputeEscrow,
  getEscrowEvents,
  waitForEscrow,
  authenticateEscrow,
} from './escrow.js';

// Invoice exports
import {
  createInvoice,
  getInvoice,
  listInvoices,
  updateInvoice,
  deleteInvoice,
  publishInvoice,
  sendInvoice,
  getInvoicePaymentData,
  InvoiceStatus,
  listTaxRates,
  createTaxRate,
  deleteTaxRate,
  listInvoiceItems,
  createInvoiceItem,
  deleteInvoiceItem,
} from './invoices.js';

// Projects, time, aging, invoice settings, portal links
import {
  getArAging,
  getInvoiceSettings,
  updateInvoiceSettings,
  createClientPortalLink,
  revokeClientPortalLink,
  listProjects,
  getProject,
  createProject,
  logTime,
  startTimer,
  stopTimer,
  listTimeEntries,
  invoiceProjectTime,
} from './projects.js';

import {
  listContractors,
  getContractor,
  addContractor,
  createContractorPortalLink,
  offboardContractor,
  createContract,
  sendContract,
  endContract,
  listWorkItems,
  reviewWorkItem,
  addContractorPayment,
  listPayRuns,
  getPayRun,
  createPayRun,
  deletePayRun,
  payPayRun,
  recordPayRunPayments,
  get1099Summary,
} from './contractors.js';

import {
  listDocuments,
  getDocument,
  listDocumentVaults,
  setupDocumentsVault,
  unlockDocumentsVault,
  uploadDocument,
  shareDocument,
  newDocumentLink,
  revokeDocumentRecipient,
  voidDocument,
  deleteDocument,
  downloadDocument,
  listDocumentVersions,
  uploadDocumentVersion,
  moveDocument,
} from './documents.js';
import { publishDirectory, planPublish } from './documents-publish.js';

// Wallet exports
import {
  WalletClient,
  WalletChain,
  DEFAULT_CHAINS,
  generateMnemonic,
  validateMnemonic,
  getDerivationPath,
  restoreFromBackup,
} from './wallet.js';

// Swap exports
// Reputation exports
import {
  submitReceipt,
  getReputation,
  getCredential,
  getCredentials,
  getReceipts,
  getBadgeUrl,
  verifyCredential,
  getRevocationList,
  claimDid,
  linkDid,
  getMyDid,
} from './reputation.js';

// Auth exports
import {
  registerMerchant,
  loginMerchant,
  getMe,
} from './auth.js';

import {
  SwapClient,
  SwapCoins,
  SwapStatus,
  getSwapCoins,
  getSwapQuote,
  createSwap,
  getSwapStatus,
  getSwapHistory,
} from './swap.js';

// Payouts
import {
  createPayout,
  listPayouts,
  getPayout,
  formatPayoutAmount,
} from './payouts.js';

// Card payments
import {
  createQuickCardPayment,
  waitForStripeOnboarding,
  createCardPaymentWithOnboardingCheck,
  getPaymentMethodSupport,
  formatCardAmount,
  calculateCardPaymentFees,
  createCardEscrow,
  listCardEscrows,
  releaseCardEscrow,
  refundCardEscrow,
  getCardEscrowStatus,
} from './card-payments.js';

// Subscriptions
import {
  createSubscriptionPlan,
  listSubscriptionPlans,
  subscribeCustomer,
  cancelSubscription,
  listSubscriptions,
  getSubscription,
  formatSubscriptionAmount,
  PlanInterval,
  SubscriptionStatus,
} from './subscriptions.js';

// Lightning
import { LightningClient } from './lightning.js';

// x402 Protocol
import {
  createX402Middleware,
  verifyX402Payment,
  settleX402Payment,
  buildPaymentRequired,
  expectedForProof,
  convertUsdToAssetAmount,
  PAYMENT_METHODS,
  USDC_CONTRACTS,
  CHAIN_IDS,
} from './x402.js';

import {
  getFinanceSummary,
  listFinanceAccounts,
  listFinanceTransactions,
  listFinanceConnections,
  syncFinances,
  getDashboardStats,
  getFinanceAnalytics,
  listCryptoPayments,
  listCardTransactions,
  listCardPayouts,
  buildFinanceSnapshot,
  collectFinanceSnapshot,
  subscribeToPayments,
  periodForDays,
} from './finances.js';

export {
  AgentWalletClient,
  // Client
  CoinPayClient,
  
  // Payment functions
  createPayment,
  getPayment,
  listPayments,
  getTokens,
  getSupportedCoins,
  getSupportedPaymentCoins,
  
  // Escrow functions
  createEscrow,
  getEscrow,
  listEscrows,
  releaseEscrow,
  refundEscrow,
  disputeEscrow,
  getEscrowEvents,
  waitForEscrow,
  authenticateEscrow,
  
  // Invoice functions
  createInvoice,
  getInvoice,
  listInvoices,
  updateInvoice,
  deleteInvoice,
  publishInvoice,
  sendInvoice,
  getInvoicePaymentData,
  InvoiceStatus,
  listTaxRates,
  createTaxRate,
  deleteTaxRate,
  listInvoiceItems,
  createInvoiceItem,
  deleteInvoiceItem,
  getArAging,
  getInvoiceSettings,
  updateInvoiceSettings,
  createClientPortalLink,
  revokeClientPortalLink,
  listProjects,
  getProject,
  createProject,
  logTime,
  startTimer,
  stopTimer,
  listTimeEntries,
  invoiceProjectTime,
  listContractors,
  getContractor,
  addContractor,
  createContractorPortalLink,
  offboardContractor,
  createContract,
  sendContract,
  endContract,
  listWorkItems,
  reviewWorkItem,
  addContractorPayment,
  listPayRuns,
  getPayRun,
  createPayRun,
  deletePayRun,
  payPayRun,
  recordPayRunPayments,
  get1099Summary,
  listDocuments,
  getDocument,
  listDocumentVaults,
  setupDocumentsVault,
  unlockDocumentsVault,
  uploadDocument,
  shareDocument,
  newDocumentLink,
  revokeDocumentRecipient,
  voidDocument,
  deleteDocument,
  downloadDocument,
  listDocumentVersions,
  uploadDocumentVersion,
  moveDocument,
  publishDirectory,
  planPublish,
  
  // Wallet
  WalletClient,
  WalletChain,
  DEFAULT_CHAINS,
  generateMnemonic,
  validateMnemonic,
  getDerivationPath,
  restoreFromBackup,
  
  // Swap
  SwapClient,
  SwapCoins,
  SwapStatus,
  getSwapCoins,
  getSwapQuote,
  createSwap,
  getSwapStatus,
  getSwapHistory,
  
  // Payouts
  createPayout,
  listPayouts,
  getPayout,
  formatPayoutAmount,
  
  // Card payments
  createQuickCardPayment,
  waitForStripeOnboarding,
  createCardPaymentWithOnboardingCheck,
  getPaymentMethodSupport,
  formatCardAmount,
  calculateCardPaymentFees,
  createCardEscrow,
  listCardEscrows,
  releaseCardEscrow,
  refundCardEscrow,
  getCardEscrowStatus,
  
  // Subscriptions
  createSubscriptionPlan,
  listSubscriptionPlans,
  subscribeCustomer,
  cancelSubscription,
  listSubscriptions,
  getSubscription,
  formatSubscriptionAmount,
  PlanInterval,
  SubscriptionStatus,
  
  // Constants
  Blockchain,
  Cryptocurrency,  // Deprecated, use Blockchain
  PaymentStatus,
  FiatCurrency,
  
  // Reputation
  submitReceipt,
  getReputation,
  getCredential,
  getCredentials,
  getReceipts,
  getBadgeUrl,
  verifyCredential,
  getRevocationList,
  claimDid,
  linkDid,
  getMyDid,
  
  // Lightning
  LightningClient,
  
  // Finances (bank feeds, earnings, commission, refunds)
  getFinanceSummary,
  listFinanceAccounts,
  listFinanceTransactions,
  listFinanceConnections,
  syncFinances,
  getDashboardStats,
  getFinanceAnalytics,
  listCryptoPayments,
  listCardTransactions,
  listCardPayouts,
  buildFinanceSnapshot,
  collectFinanceSnapshot,
  subscribeToPayments,
  periodForDays,

  // Auth
  registerMerchant,
  loginMerchant,
  getMe,
  
  // x402 Protocol
  createX402Middleware,
  verifyX402Payment,
  settleX402Payment,
  buildPaymentRequired,
  expectedForProof,
  convertUsdToAssetAmount,
  PAYMENT_METHODS,
  USDC_CONTRACTS,
  CHAIN_IDS,
  
  // Webhook utilities
  verifyWebhookSignature,
  generateWebhookSignature,
  parseWebhookPayload,
  createWebhookHandler,
  WebhookEvent,
};

export default CoinPayClient;

// Finance reports, sync jobs, coverage and the statement library.
export * from './finances-reports.js';

// Fundraisers (GoFundMe-style campaigns).
export * from './fundraisers.js';
