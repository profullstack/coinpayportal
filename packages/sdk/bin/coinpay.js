#!/usr/bin/env node

/**
 * CoinPay CLI
 * Command-line interface for CoinPay cryptocurrency payments
 * with persistent GPG-encrypted wallet storage
 */

import { CoinPayClient } from '../src/client.js';
import { PaymentStatus, Blockchain, FiatCurrency } from '../src/payments.js';
import { 
  WalletClient, 
  generateMnemonic, 
  validateMnemonic,
  DEFAULT_CHAINS,
  deriveAddress,
} from '../src/wallet.js';
import { mnemonicToSeedSync } from '@scure/bip39';
import { SwapClient, SwapCoins } from '../src/swap.js';
import {
  createInvoice,
  deleteInvoice,
  getInvoice,
  listInvoices,
  publishInvoice,
  sendInvoice,
  updateInvoice,
  InvoiceStatus,
  listTaxRates,
  createTaxRate,
  deleteTaxRate,
  listInvoiceItems,
  createInvoiceItem,
  deleteInvoiceItem,
} from '../src/invoices.js';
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
} from '../src/projects.js';
import {
  listFundraisers,
  getFundraiser,
  createFundraiser,
  updateFundraiser,
  postFundraiserUpdate,
  listFundraiserDonations,
  donateToFundraiser,
} from '../src/fundraisers.js';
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
} from '../src/contractors.js';
import {
  listDocuments,
  getDocument,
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
} from '../src/documents.js';
import { publishDirectory } from '../src/documents-publish.js';
import { getVault, initVault, unlockVault, lockVault, payoutWallet } from '../src/secrets-vault.js';
import { readFileSync, writeFileSync, existsSync, unlinkSync, chmodSync } from 'fs';
import { execSync, spawn } from 'child_process';
import { createInterface } from 'readline';
import { homedir, hostname } from 'os';
import { join } from 'path';
import { tmpdir } from 'os';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HOME_DIRECTORY = process.env.COINPAY_HOME || process.env.HOME || homedir();
const CONFIG_FILE = join(HOME_DIRECTORY, '.coinpay.json');
const DEFAULT_WALLET_FILE = join(HOME_DIRECTORY, '.coinpay-wallet.gpg');
// Where `coinpay update|upgrade|remove|uninstall` re-invoke the installer.
const INSTALL_URL = process.env.COINPAY_INSTALL_URL || 'https://coinpayportal.com/install.sh';

// Self-manage the CLI by delegating to the installer, which owns the
// fetch-from-GitHub / uninstall logic. Works whether the user hit the
// shell wrapper (which also intercepts these) or the raw binary directly.
function handleSelfManage(action) {
  const label = action === 'remove' ? 'Removing' : 'Updating';
  print.info(`${label} the coinpay CLI via ${INSTALL_URL}`);
  try {
    execSync(`curl -fsSL "${INSTALL_URL}" | sh -s -- ${action}`, { stdio: 'inherit' });
  } catch {
    print.error(`coinpay ${action} failed — run it manually:\n  curl -fsSL ${INSTALL_URL} | sh -s -- ${action}`);
    process.exit(1);
  }
}

/** `coinpay self <sub>`: which installer action, or null. */
function selfAction(sub) {
  if (sub === 'update' || sub === 'upgrade' || sub === 'self-update') return 'update';
  if (sub === 'remove' || sub === 'uninstall') return 'remove';
  return null;
}

// ANSI colors
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
};

/**
 * Print colored output
 */
const print = {
  error: (msg) => console.error(`${colors.red}Error:${colors.reset} ${msg}`),
  success: (msg) => console.log(`${colors.green}✓${colors.reset} ${msg}`),
  info: (msg) => console.log(`${colors.cyan}ℹ${colors.reset} ${msg}`),
  warn: (msg) => console.log(`${colors.yellow}⚠${colors.reset} ${msg}`),
  json: (data) => console.log(JSON.stringify(data, null, 2)),
};

/**
 * Load configuration
 */
function loadConfig() {
  try {
    if (existsSync(CONFIG_FILE)) {
      return JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'));
    }
  } catch {
    // Ignore errors
  }
  return {};
}

/**
 * Save configuration
 */
function saveConfig(config) {
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
}

/**
 * Get wallet file path from config or default
 */
function getWalletFilePath(flags = {}) {
  if (flags['wallet-file']) {
    return flags['wallet-file'].replace(/^~/, HOME_DIRECTORY);
  }
  const config = loadConfig();
  if (config.walletFile) {
    return config.walletFile.replace(/^~/, HOME_DIRECTORY);
  }
  return DEFAULT_WALLET_FILE;
}

/**
 * Check if encrypted wallet exists
 */
function hasEncryptedWallet(flags = {}) {
  const walletFile = getWalletFilePath(flags);
  return existsSync(walletFile);
}

/**
 * Get API key from config or environment
 */
function getApiKey() {
  const config = loadConfig();
  return process.env.COINPAY_API_KEY || config.apiKey;
}

/**
 * Get base URL from config or environment
 */
function getBaseUrl() {
  const config = loadConfig();
  return process.env.COINPAY_BASE_URL || config.baseUrl || 'https://coinpayportal.com/api';
}

function getInvoiceShareUrl(invoiceId) {
  return new URL(`/now/${encodeURIComponent(invoiceId)}`, getBaseUrl()).toString();
}

/**
 * Create client instance
 */
function createClient() {
  // An API key, or the session token from `coinpay login` (the merchant JWT is
  // accepted by the API the same way — via its userId claim).
  const apiKey = getApiKey() || loadConfig().jwtToken;
  if (!apiKey) {
    print.error('Not authenticated. Run: coinpay login  (or coinpay config set-key <api-key>)');
    process.exit(1);
  }
  return new CoinPayClient({ apiKey, baseUrl: getBaseUrl() });
}

/**
 * Create unauthenticated client for auth operations
 */
function createUnauthenticatedClient() {
  return new CoinPayClient({ baseUrl: getBaseUrl() });
}

const BOOLEAN_FLAGS = new Set([
  // vault, payout wallet
  'no-recovery',
  'create',
  // projects, time, client portal
  'non-billable',
  // fundraisers
  'mine',
  'anonymous',
  'unbilled',
  'archived',
  'revoke',
  'active',
  // finances reports / statements
  'wait',
  'strict',
  'headed',
  'device',
  'force',
  'setup-token-stdin',
  'overwrite',
  'no-pending',
  'liability-positive',
  'acknowledge',
  'always',
  'no-model',
  'only-uncategorized',
  'no-attach',
  'with-documents',
  'estimate-gaps',
  'plain',
  'no-stream',
  'hidden',
  'active-only',
  'debug',
  'escrow',
  'escrow-mode',
  'h',
  'help',
  'json',
  'no-open',
  'no-save',
  'show',
  'v',
  'version',
  'yes',
]);

/**
 * Parse command line arguments
 */
// Flags that may be given more than once collect into an array.
const REPEATABLE_FLAGS = new Set(['item', 'header']);

function parseArgs(args) {
  const result = { command: null, subcommand: null, args: [], flags: {} };
  const setFlag = (name, value) => {
    if (REPEATABLE_FLAGS.has(name) && value !== true) {
      result.flags[name] = [...(Array.isArray(result.flags[name]) ? result.flags[name] : []), value];
    } else {
      result.flags[name] = value;
    }
  };
  
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        setFlag(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const name = arg.slice(2);
        const next = args[i + 1];
        if (BOOLEAN_FLAGS.has(name)) {
          result.flags[name] = true;
        } else if (next && (!next.startsWith('-') || /^-\d/.test(next))) {
          setFlag(name, next);
          i++;
        } else {
          result.flags[name] = true;
        }
      }
    } else if (arg.startsWith('-')) {
      const name = arg.slice(1);
      result.flags[name] = BOOLEAN_FLAGS.has(name) ? true : args[++i] ?? true;
    } else if (!result.command) {
      result.command = arg;
    } else if (!result.subcommand) {
      result.subcommand = arg;
    } else {
      result.args.push(arg);
    }
  }
  
  return result;
}

function validateBooleanFlags(flags) {
  for (const name of BOOLEAN_FLAGS) {
    if (flags[name] !== undefined && flags[name] !== true) {
      print.error('--' + name + ' does not take a value');
      process.exit(1);
    }
  }
}

function parsePositiveInteger(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
    return null;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parsePositiveAmount(value) {
  if (typeof value !== 'string') return null;

  const normalized = value.trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!match) return null;

  const cents = BigInt(match[1]) * 100n + BigInt((match[2] || '').padEnd(2, '0'));
  if (cents <= 0n || cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;

  return Number(cents) / 100;
}

function isValidDate(value) {
  if (typeof value !== 'string') return false;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;

  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function parseItemFlags(values) {
  return values.map((value) => {
    const [description, qty, price, tax, taxName] = String(value).split('|').map((p) => p.trim());
    const quantity = Number(qty);
    const unitPrice = parseNonNegativeAmount(price);
    const taxRate = tax ? Number(tax) : null;
    if (!description || !(quantity > 0) || unitPrice === null || (tax && !(taxRate >= 0 && taxRate <= 100))) {
      print.error('--item must look like "Description|qty|unit price[|tax %[|tax name]]", got: ' + value);
      process.exit(1);
    }
    return {
      description,
      quantity,
      unit_price: unitPrice,
      ...(taxRate ? { tax_rate: taxRate, tax_name: taxName || null } : {}),
    };
  });
}

function parseNonNegativeAmount(value) {
  if (typeof value !== 'string' || !/^\d+(\.\d{1,2})?$/.test(value)) return null;
  return Number(value);
}

/** "10%" is a percent discount, "25" a fixed one in the invoice currency. */
function parseDiscountFlag(value) {
  const match = /^(\d+(?:\.\d+)?)(%?)$/.exec(String(value).trim());
  if (!match || !(Number(match[1]) > 0)) {
    print.error('--discount must be a percent like 10% or a fixed amount like 25');
    process.exit(1);
  }
  return { type: match[2] ? 'percent' : 'fixed', value: Number(match[1]) };
}

function requireFlagValues(flags, names) {
  for (const name of names) {
    if (flags[name] === true) {
      print.error('--' + name + ' requires a value');
      process.exit(1);
    }
  }
}

function requireSingleInvoiceId(args, subcommand) {
  if (args.length !== 1) {
    print.error('Usage: coinpay invoice ' + subcommand + ' <id>');
    process.exit(1);
  }
  return args[0];
}

function rejectUnsupportedFlags(flags, allowed) {
  const allowedFlags = new Set([...allowed, 'debug', 'json']);
  const unsupported = Object.keys(flags).filter((name) => !allowedFlags.has(name));
  if (unsupported.length > 0) {
    print.error('Unsupported option' + (unsupported.length > 1 ? 's' : '') + ': ' +
      unsupported.map((name) => '--' + name).join(', '));
    process.exit(1);
  }
}

function invoiceForOutput(data, fallbackId) {
  const invoice = data?.invoice ?? data ?? {};
  const output = {
    id: invoice.id ?? fallbackId,
    invoiceNumber: invoice.invoiceNumber ?? invoice.invoice_number,
    businessId: invoice.businessId ?? invoice.business_id,
    clientId: invoice.clientId ?? invoice.client_id,
    currency: invoice.currency,
    amount: invoice.amount,
    lineItems: invoice.lineItems ?? invoice.line_items ?? null,
    subtotal: invoice.subtotal ?? null,
    discountTotal: invoice.discountTotal ?? invoice.discount_total ?? null,
    taxTotal: invoice.taxTotal ?? invoice.tax_total ?? null,
    cryptoCurrency: invoice.cryptoCurrency ?? invoice.crypto_currency,
    cryptoAmount: invoice.cryptoAmount ?? invoice.crypto_amount,
    status: invoice.status,
    dueDate: invoice.dueDate ?? invoice.due_date,
    notes: invoice.notes,
    walletId: invoice.walletId ?? invoice.wallet_id,
    merchantWalletAddress:
      invoice.merchantWalletAddress ?? invoice.merchant_wallet_address,
    paymentAddress: invoice.paymentAddress ?? invoice.payment_address,
    stripeCheckoutUrl: invoice.stripeCheckoutUrl ?? invoice.stripe_checkout_url,
    paidAt: invoice.paidAt ?? invoice.paid_at,
    sentAt: invoice.sentAt ?? invoice.sent_at,
    createdAt: invoice.createdAt ?? invoice.created_at,
    updatedAt: invoice.updatedAt ?? invoice.updated_at,
  };

  return Object.fromEntries(
    Object.entries(output).filter(([, value]) => value !== undefined)
  );
}

function assertInvoiceUpdatesApplied(invoice, updates) {
  if (invoice.status !== InvoiceStatus.DRAFT) {
    throw new Error('Invoice changed state before the update completed; no draft update was confirmed');
  }

  const mismatches = Object.entries(updates).filter(([field, expected]) => {
    const actual = invoice[field];
    if (field === 'amount') return Number(actual) !== Number(expected);
    if (field === 'dueDate') return String(actual || '').slice(0, 10) !== expected;
    return actual !== expected;
  });

  if (mismatches.length > 0) {
    throw new Error(
      'Invoice update was not confirmed for: ' + mismatches.map(([field]) => field).join(', ')
    );
  }
}

function describeInvoiceRouting(invoice) {
  const crypto = invoice.cryptoCurrency || 'unset crypto';
  const destination = invoice.merchantWalletAddress || 'resolved payee';
  return crypto + ' -> ' + destination;
}

/**
 * Show help
 */
function showHelp() {
  console.log(`
${colors.bright}CoinPay CLI${colors.reset} v${VERSION}

${colors.cyan}Usage:${colors.reset}
  coinpay <command> [options]

${colors.cyan}Commands:${colors.reset}
  ${colors.bright}config${colors.reset}
    set-key <api-key>     Set your API key
    set-url <base-url>    Set custom API URL
    show                  Show current configuration

  ${colors.bright}login${colors.reset}                 Sign in (OAuth 2.1: browser + PKCE, or the device flow over SSH / --device)
  ${colors.bright}logout${colors.reset}                Sign out and revoke the session at CoinPay

  ${colors.bright}auth${colors.reset}
    register              Register new merchant account
    login                 Same as \`coinpay login\` (OAuth 2.1; --device over SSH).
                            --email/--password is the old password sign-in (deprecated)
    me                    Show current merchant info

  ${colors.bright}payment${colors.reset}
    create                Create a new payment
    get <id>              Get payment details
    list                  List payments
    qr <id>               Get payment QR code

  ${colors.bright}invoice${colors.reset}
    create                Create a draft invoice (--amount, or one or more
                          --item "Desc|qty|price[|tax %[|tax name]]" and
                          an optional --discount 10% / --discount 25)
      --wallet-id <id>    Route settlement through a saved wallet
      --merchant-wallet-address <address>
                            Route settlement to a direct address
    get <id>              Get invoice details
    list                  List invoices with optional filters
    update <id>           Update editable fields on a draft invoice
    publish <id>          Create payment details without emailing the client
    send <id>             Create payment details and email the client
    delete <id>           Permanently delete a draft invoice
      --yes               Skip confirmation for publish/send/delete

  ${colors.bright}invoice aging${colors.reset}     Unpaid invoices by days past due (--business-id)
  ${colors.bright}invoice settings${colors.reset}  Show reminders, late fee, branding; change with
                    --reminders "-3,0,7" | off, --late-fee 1.5% | 25 | none,
                    --late-fee-after 3, --brand-color "#7c3aed", --logo-url, --footer

  ${colors.bright}client${colors.reset}
    portal-link <client-id>   Create a portal link listing all their invoices
                              (replaces the old link; --revoke to turn it off)

  ${colors.bright}contractor${colors.reset}
    list                  Contractors (--business-id, --all includes offboarded)
    add                   --name, --email [--country US] [--title] [--no-invite]
    get <id>              Wallet, tax form, contracts and work lines
    link <id>             New portal link (--email to send it)
    contract <id>         Draft: --title --kind fixed|hourly --rate 2000 [--frequency monthly]
    send <contract-id>    Sign as the business and send: --signature "Your Name"
    end <contract-id>     [--reason] [--end YYYY-MM-DD]
    pending               Work waiting for approval
    approve <id>...       Approve work lines; reject <id> --note "why"
    bonus | expense       --contract <id> --amount 250 --description "..."
    1099                  Totals and who needs a 1099-NEC (--year 2026)
    offboard <id>         End contracts and revoke the portal link

  ${colors.bright}document${colors.reset}  (end-to-end encrypted: CoinPay never sees the contents)
    vault-setup           Create the documents passphrase (--business-id, admins)
    list                  Documents (--business-id) with signing progress
    upload <file>         Encrypt and upload: --business-id [--folder a/b] [--title] [--message]
    publish <dir>         Sync a whole directory, keeping its structure: --business-id
                          [--folder dest | --folder / for top level] [--dry-run] [--include-hidden]
                          new files upload, changed ones become versions, signed ones are left alone
    move <id> <folder>    File a document elsewhere (/ = top level)
    share <id>            --signers "Ada <ada@x.com>, bob@y.com" [--editors "..."] [--viewers "..."]
                          [--message] [--no-email] [--email-key puts the key in the email]
                          Prints each full link (with #k= key): send it privately
    get <id>              Status, people and audit trail
    link <id> <recipient> New link for one person (old one stops working)
    revoke <id> <recipient>  Remove someone who has not signed
    versions <id>         The history: every uploaded version
    new-version <id> <file>  Encrypt and upload the next version [--note]
    download <id>         Decrypt to a file [--signed | --revision N] [--out path]
    void <id>             [--reason]    delete <id>
                          Passphrase: COINPAY_DOCUMENTS_PASSPHRASE or a hidden prompt

  ${colors.bright}payrun${colors.reset}
    list                  Pay runs
    create                Draft from fixed fees due + approved work [--date YYYY-MM-DD]
    get <id>              Per-contractor amounts, lines and warnings
    pay <id> --yes        Send from the business payout wallet (owner login only)
    record <id>           You paid yourself: --item <item-id> --tx <hash>
    delete <id>           Discard a draft

  ${colors.bright}project${colors.reset}
    list                  Projects (--business-id, --archived)
    create                --name, [--client-id] [--rate 120] [--budget 40]
    get <id>              Hours, unbilled, billed and paid
    invoice <id>          Bill unbilled time as a draft invoice

  ${colors.bright}fund${colors.reset}                    Fundraisers (GoFundMe-style; donors pay any coin or PayPal)
    list                  Public campaigns [--category medical] [--q text] | --mine
    get <slug>            Raised, goal, recent donations and updates
    create                --title "..." --goal 5000 [--business-id] [--story-file f.md] [--summary] [--category] [--image-url] [--ends YYYY-MM-DD]
    edit <slug>           [--title] [--goal] [--story-file] [--summary] [--category] [--image-url] [--ends]
    pause|resume|close <slug>   after approval
    resubmit <slug>       Send a rejected fundraiser back for review
    withdraw <slug>       Withdraw one that is still in review
    update <slug>         --message "Progress so far..."   post an update to donors
    donations <slug>      Donors with emails (organizer) [--status paid|pending]
    donate <slug>         --amount 25 --email you@x.com [--name] [--message] [--anonymous]   prints the checkout link

  ${colors.bright}time${colors.reset}
    log                   --project <id> --minutes 90 | --hours 1.5 [--description] [--non-billable]
    start                 --project <id> [--description]   start a timer
    stop                  stop your running timer
    list                  --project <id> [--unbilled]

  ${colors.bright}item${colors.reset}
    list                  Saved products/services (--business-id)
    create                Save one: --name, --price [--unit hour] [--description]
                          [--tax-rate-id <id>]
    delete <id>           Delete a saved item (issued invoices keep their copy)

  ${colors.bright}tax-rate${colors.reset}
    list                  Saved tax rates (--business-id)
    create                Save one: --name "CA Sales Tax" --rate 8.25 [--default]
    delete <id>           Delete a saved tax rate

  ${colors.bright}tokens${colors.reset}
    list                  List checkout tokens (--business-id, --active-only)

  ${colors.bright}business${colors.reset}
    create                Create a new business
      --name <name>       Required
      --category <slug>   Required; see: coinpay business categories
      --description <s>   Optional
      --webhook-url <url> Optional; enables webhooks and a generated secret
      --webhook-secret <s>  Optional; supply your own instead
    categories            List the valid business category slugs
    get <id>              Get business details
    list                  List businesses
    update <id>           Update business
    payout-wallet <id>    Show the business payout (hot) wallet; --create makes it
                          (needs the secrets vault set up + unlocked, and an API key)

  ${colors.bright}vault${colors.reset}             Your secrets vault (sealed to a passphrase only you know;
                    payouts, bank links and payout wallets need it). Needs an API key
                    (COINPAY_API_KEY / config set-key): apps signed in with CoinPay cannot.
                    Passphrase: COINPAY_VAULT_PASSPHRASE or a hidden prompt.
    status                Exists? Unlocked until when?
    init                  Create it and unlock it; prints a recovery key ONCE
                          [--no-recovery] [--ttl 8]
    unlock                [--ttl 8 (hours, max 168)] [--recovery-key KEY]
    lock                  Forget the unlock on the server now

  ${colors.bright}rates${colors.reset}
    get <crypto>          Get exchange rate
    list                  Get all exchange rates

  ${colors.bright}wallet${colors.reset}
    create                Create new wallet (saves encrypted)
    import <mnemonic>     Import wallet (saves encrypted)
    unlock                Decrypt wallet and show info
    info                  Show wallet info
    addresses             List all addresses
    derive <chain>        Derive new address
    derive-missing        Derive addresses for missing chains
    balance [chain]       Get balance(s)
    send                  Send a transaction
    history               Transaction history
    backup                Export encrypted backup
    delete                Delete local wallet file

  ${colors.bright}swap${colors.reset}
    coins                 List supported coins
    quote                 Get swap quote
    create                Create swap transaction
    status <swap-id>      Check swap status
    history               Swap history

  ${colors.bright}payout${colors.reset}
    create                Create a payout to your Stripe account
    list                  List payouts
    get <id>              Get payout details

  ${colors.bright}card${colors.reset}
    create                Create a card payment via Stripe
    get <id>              Get card payment status
    list                  List card payments
    connect onboard <id>  Create Stripe onboarding link (--country required first time)
    connect status <id>   Check Stripe account status
    escrow release <id>   Release card escrow funds
    escrow refund <id>    Refund card escrow

  ${colors.bright}finances${colors.reset}       (also: coinpay money)
    [tui]                 Live dashboard: earnings, commission, refunds,
                            bank & credit-card feeds, ledger, invoices, escrow
      --days <n>          Window for earnings/cashflow (7, 30, 90, 365; default 30)
      --interval <s>      Refresh every s seconds (default 30)
      --business-id <id>  Narrow payments to one business
    summary               Plain-text headline numbers (--json for machines)
    position              Debt vs income, credits vs debits, recurring bills
                            (also: coinpay finances debt)
    scope <id> <side>     Put an account on the business or personal books
                            (side: business | personal | clear)
    accounts              Linked bank and card accounts with balances
    ledger                Bank/card transactions (--limit, --search, --category, --account)
    connections           Linked institutions and their last sync
    sync                  Pull fresh balances from the bank bridge (--days)
    connect               Link SimpleFIN: token prompted without echo, or --setup-token-stdin
    disconnect <id>       Stop syncs and drop the credential; history stays (--yes)
    consent <id> on|off   Opt a connection into a once-daily background sync
    backfill              Fetch a calendar period in safe chunks (--period 2026-Q2 |
                            --from/--to, --connection, --timezone, --wait, --json)
    jobs [get|cancel <id>] Persisted sync/report jobs; reading one costs no request
    coverage              What part of a period was ever fetched (--period, --account)
    report                Monthly/quarterly/custom activity report (--period 2026-08 |
                            --from/--to; --account, --scope, --timezone, --format pdf|csv|html|json,
                            --output <file>, --strict, --estimate-gaps, --wait, --json)
    reports [get|download|delete <id>]  Report history and downloads
    statements import <pdf>  Keep an original bank statement (--account, --period|--from/--to)
    statements list|get|download|reconcile|delete
                          Statement library; reconcile takes --report --opening --closing --currency
    statements banks      Linked banks: signed in for statement downloads? last fetch?
    statements login <bank>  Sign in once in a window (no password is stored; Chrome profile on this machine)
    statements fetch [bank…]  Download every new PDF statement from the banks and import it
                            (--since YYYY-MM, --max N, --headed, --render S; exits 3 if a bank needs you)
    statements assist <bank>  A window: every PDF you download is imported
    statements assist ftb|irs|irs-business  Tax sources (no linked bank needed): every
                            notice, letter or transcript you download is filed under
                            Documents (tax). IRS: use this, locally (ID.me blocks clouds).
                            Throttled: 2 visits per 30 min, 4 per day; lockouts respected
    statements login|fetch|assist webull  Brokerage (no linked account needed): monthly
                            statements, trade confirmations and 1099s are filed under Documents
    statements coverage   Which account-months have a statement (--months 12)
    statements runs|local|retry  Fetch history, the local archive, re-import what failed
    statements cloud [status]  CoinPay cloud fetching (Professional; free for admins)
    statements cloud connect <bank|ftb|irs|webull>  Sign in once in CoinPay's cloud browser (opens your browser)
    statements cloud fetch [bank] [--wait]  Fetch now in the cloud; weekly by default
    statements cloud schedule <bank> weekly|off | cloud forget <bank>
    books [queue]         Transactions awaiting category review (--status, --scope, --search)
    books confirm <id>    Confirm a row (--category, --tax, --scope, --note, --always makes a rule)
    books confirm-all     Accept every pending suggestion (--yes)
    books categorize      Rules, heuristics, then the model over unreviewed rows (--wait)
    books rules [add|delete]  Merchant category rules
    books summary         Totals by tax category (--period 2026|2026-Q3|2026-08, --scope)
    books export          CPA pack (--period, --scope, --format csv|pdf|html|json, --output;
                            --with-documents: a ZIP with the period's tax documents, up to 8 MiB)
    pnl                   Profit and loss, personal and business as separate files
                            (--scope personal|business, --months 3 (default: last 3
                            complete months) or --from/--to, --name "Holder", --format pdf|html|csv|json,
                            --newest-first puts the latest month first)
    payloads [list|download <id>]  Raw provider responses, exactly as received
    reports send <id>     Email a report (--to a@x,b@y, --format pdf,csv, --message, --no-attach)
    books send            Email the CPA pack (--to, --period, --scope, --format,
                            --with-documents attaches the period's tax documents within
                            8 MiB; only to your own address)
    digest [show|set|off|send-now]  Weekly digest email (--days mon,fri --hour 8 --to …)
    due [--days 7]        What is due and overdue across every account (--days up to 60)
    recurring             Every recurring charge detected, with next date and monthly cost
                            (origin: observed, declared, or matched = both, counted once)
    costs [list|import|clear]  Declared recurring costs no feed shows (servers paid by PayPal/crypto):
                            import <file|url> takes an OpenDevice inventory or @profullstack/fleet
                            toCoinPayCosts rows (--source opendevice, --header "K: V" for a URL)
    due-day <id> <1-31|clear>  A card/loan's statement due day (--amount 810.46, or balance)
    daily [show|on|off|send-now]  Daily summary email: spend vs target, top cuts, due soon, position (--hour 7 --to …, --target 100)
    goals [list|show|create|contribute|report|digest|sources|archive|delete]
                            Savings and payoff goals (house, car, emergency fund, debt) by a deadline;
                            progress from linked accounts/wallets or recorded contributions.
                            report --period daily|weekly|monthly|quarterly · digest on --cadence monthly

  ${colors.bright}escrow${colors.reset}
    create                Create a new escrow
    get <id>              Get escrow status
    list                  List escrows
    release <id>          Release funds to beneficiary
    refund <id>           Refund funds to depositor
    dispute <id>          Open a dispute
    events <id>           Get escrow audit log
    auth <id>             Authenticate with escrow token

  ${colors.bright}oauth${colors.reset}
    list                  List OAuth clients
    create                Create a new OAuth client
    get <id>              Get OAuth client details
    delete <id>           Delete an OAuth client

  ${colors.bright}reputation${colors.reset}
    submit                Submit a task receipt
    query <agent-did>     Query agent reputation
    credential <id>       Get credential details
    credentials [did]     List all credentials for a DID
    receipts [did]        List all task receipts for a DID
    badge [did]           Get embeddable reputation badge URL
    verify <id>           Verify a credential
    revocations           List revoked credentials
    did setup             Use existing DID or create one automatically
    did claim             Claim (auto-generate) a new DID
    did me                Show your current DID
    issuer register       Register platform issuer (--name, --domain)
    issuer list           List your platform issuers
    issuer rotate         Rotate issuer API key (--id)
    issuer deactivate     Deactivate an issuer (--id)

  ${colors.bright}webhook${colors.reset}
    logs <business-id>    Get webhook logs
    test <business-id>    Send test webhook

  ${colors.bright}self${colors.reset}                  (each also works without "self": coinpay update)
    update                Update the coinpay CLI to the latest version
    upgrade               Alias for update
    remove                Uninstall the coinpay CLI
    uninstall             Alias for remove

  ${colors.bright}mcp${colors.reset}                   Serve CoinPay finances to an AI agent over MCP (stdio):
                          claude mcp add coinpay -- coinpay mcp

${colors.cyan}Wallet Options:${colors.reset}
  --words <12|24>         Number of mnemonic words (default: 12)
  --chains <BTC,ETH,...>  Chains to derive (default: BTC,ETH,SOL,POL,BCH; also BNB, NANO, USDC_*, USDT_*)
  --chain <chain>         Single chain for operations
  --to <address>          Recipient address
  --amount <amount>       Amount to send (crypto)
  --amount-fiat <amount>  Amount to send (fiat, requires --fiat)
  --fiat <currency>       Fiat currency (USD, EUR, GBP, CAD, AUD, JPY, CHF, CNY, INR, BRL)
  --password <pass>       Wallet encryption password
  --wallet-file <path>    Custom wallet file (default: ~/.coinpay-wallet.gpg)
  --no-save               Don't save wallet locally after create/import

${colors.cyan}Escrow Options:${colors.reset}
  --chain <chain>         Blockchain (BTC, ETH, SOL, POL, BCH, etc.)
  --amount <amount>       Crypto amount to escrow
  --amount-fiat <amount>  Fiat amount to escrow (alternative to --amount)
  --fiat <currency>       Fiat currency (required with --amount-fiat)
  --depositor <address>   Depositor wallet address
  --beneficiary <address> Beneficiary wallet address
  --token <token>         Release or beneficiary token (for auth/release/refund)

${colors.cyan}Swap Options:${colors.reset}
  --from <coin>           Source coin (e.g., BTC)
  --to <coin>             Destination coin (e.g., ETH)
  --amount <amount>       Amount to swap
  --refund <address>      Refund address (recommended)

${colors.cyan}Examples:${colors.reset}
  # Create a new wallet (auto-saves encrypted)
  coinpay wallet create --words 12

  # Import existing wallet
  coinpay wallet import "word1 word2 ... word12"

  # Get wallet balance (auto-decrypts)
  coinpay wallet balance

  # Send transaction (auto-decrypts for signing)
  coinpay wallet send --chain ETH --to 0x123... --amount 0.1
  
  # Send transaction with fiat amount
  coinpay wallet send --chain SOL --to abc123... --amount-fiat 10 --fiat USD

  # Create escrow with crypto amount
  coinpay escrow create --chain SOL --amount 0.5 --depositor abc... --beneficiary def...
  
  # Create escrow with fiat amount
  coinpay escrow create --chain SOL --amount-fiat 50 --fiat USD --depositor abc... --beneficiary def...
  
  # Authenticate with escrow token
  coinpay escrow auth escr_123 --token rel_abc456

  # Swap BTC to ETH
  coinpay swap quote --from BTC --to ETH --amount 0.1
  coinpay swap create --from BTC --to ETH --amount 0.1 --settle 0x...

  # Connect Stripe to a business (country is locked at Stripe account creation)
  coinpay card connect onboard <business-id> --country CA --email merchant@example.com

  # List payment tokens for a business
  coinpay tokens list --business-id <business-id> --active-only

${colors.cyan}Environment Variables:${colors.reset}
  COINPAY_API_KEY         API key (overrides config)
  COINPAY_BASE_URL        Custom API URL
`);
}

/**
 * Prompt for user input
 */
function prompt(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * Prompt for password (hidden input)
 */
function promptPassword(promptText = 'Password: ') {
  return new Promise((resolve) => {
    process.stdout.write(promptText);
    
    if (process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => {
        if (typeof chunk === 'string' && chunk !== promptText && chunk !== '\n' && chunk !== '\r\n') {
          return true;
        }
        return origWrite(chunk);
      };
      
      rl.question('', (answer) => {
        process.stdout.write = origWrite;
        process.stdout.write('\n');
        rl.close();
        resolve(answer);
      });
    } else {
      const chunks = [];
      process.stdin.on('data', (chunk) => chunks.push(chunk));
      process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString().trim()));
      process.stdin.resume();
    }
  });
}

/**
 * Prompt yes/no confirmation
 */
async function promptYesNo(question, defaultYes = true) {
  const suffix = defaultYes ? '[Y/n]' : '[y/N]';
  const answer = await prompt(`${question} ${suffix} `);
  
  if (!answer) return defaultYes;
  return answer.toLowerCase().startsWith('y');
}

async function promptYesNoOnStderr(question) {
  const answer = await new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question + ' [y/N] ', (value) => {
      rl.close();
      resolve(value.trim());
    });
  });
  return answer.toLowerCase().startsWith('y');
}

async function confirmInvoiceMutation(flags, question) {
  if (flags.yes === true) return true;
  if (flags.json) {
    throw new Error('--json requires --yes for invoice publish/send/delete');
  }
  if (!process.stdin.isTTY) {
    throw new Error('Confirmation requires an interactive terminal; rerun with --yes');
  }
  return promptYesNoOnStderr(question);
}

/**
 * Run gpg with the passphrase on a dedicated file descriptor and the plaintext
 * on stdin, so neither ever touches the filesystem.
 *
 * This replaces a pair of temporary files in the system temp directory that
 * held the wallet MNEMONIC and the password in plaintext for the duration of
 * the gpg call. Three things made that dangerous:
 *
 *   1. The names were predictable — built from Date.now() — so another process
 *      could poll the temp directory for `coinpay-wallet-*`.
 *   2. Mode 0600 keeps out other OS users. It does not keep out anything
 *      running AS the same user, which is the realistic threat on a developer
 *      machine: a malicious npm postinstall, a compromised editor extension.
 *   3. Overwrite-then-unlink does not reliably erase data on journalling or
 *      copy-on-write filesystems, or on SSDs that remap blocks.
 *
 * The mnemonic derives every private key on every chain, so this window was
 * worth removing rather than narrowing. Using fd 3 also keeps the passphrase
 * off the command line, where it would be visible in `ps`.
 */
function runGpg(args, { stdinData, passphrase }) {
  return new Promise((resolve, reject) => {
    const child = spawn('gpg', args, { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });

    const stdout = [];
    let stderr = '';

    child.stdout.on('data', (d) => stdout.push(d));
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new Error(stderr.trim() || `gpg exited with code ${code}`));
    });

    const passFd = child.stdio[3];
    passFd.on('error', () => {});
    passFd.end(passphrase);

    child.stdin.on('error', () => {});
    if (stdinData !== undefined) child.stdin.end(stdinData);
    else child.stdin.end();
  });
}

/**
 * Check if gpg is available
 */
function hasGpg() {
  try {
    execSync('gpg --version', { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Encrypt mnemonic with GPG and save to file
 */

/**
 * Minimum strength for a passphrase that protects an exported wallet.
 *
 * F5-L1-07 / L6B-05: there was no minimum at all here, while the sibling
 * `generate-hd-wallets` backup asks for eight characters and the web wallet's
 * create/import flow requires length >= 8 AND a strength score. A one-character
 * passphrase was accepted on the path that produces a file an attacker can walk
 * away with — and GPG's default KDF is far cheaper to attack on a GPU than the
 * scrypt used by the other backup, so the passphrase is doing most of the work.
 */
function assertStrongPassphrase(password) {
  const problems = [];
  if (!password || password.length < 12) {
    problems.push('at least 12 characters');
  }
  if (!/[a-z]/.test(password ?? '') || !/[A-Z]/.test(password ?? '')) {
    problems.push('both upper and lower case');
  }
  if (!/\d/.test(password ?? '') && !/[^A-Za-z0-9]/.test(password ?? '')) {
    problems.push('a digit or a symbol');
  }
  if (problems.length > 0) {
    throw new Error(
      'Passphrase too weak — this is the only thing protecting your wallet file. ' +
      'It needs ' + problems.join(', ') + '.'
    );
  }
}

async function saveEncryptedWallet(mnemonic, walletId, password, walletFile) {
  assertStrongPassphrase(password);

  if (!hasGpg()) {
    throw new Error('GPG is required for wallet encryption. Install: apt install gnupg');
  }
  
  const content = JSON.stringify({
    version: 1,
    walletId,
    mnemonic,
    createdAt: new Date().toISOString(),
  });
  
  // The mnemonic goes to gpg on stdin and the passphrase on fd 3. Neither is
  // written to disk, and neither appears in the process arguments.
  await runGpg(
    [
      '--batch',
      '--yes',
      '--passphrase-fd', '3',
      '--pinentry-mode', 'loopback',
      '--symmetric',
      '--cipher-algo', 'AES256',
      '--output', walletFile,
    ],
    { stdinData: content, passphrase: password }
  );

  // Restrict the file gpg just created (F-L7-01 / F5-L1-02).
  //
  // `--output` means GPG creates the file itself, at the process umask — so it
  // typically lands world-readable, and every other local user can copy an
  // encrypted wallet at their leisure and attack the passphrase offline.
  // Sibling writes in this same CLI pass `{ mode: 0o600 }`, but that option
  // only applies when Node does the writing.
  try {
    chmodSync(walletFile, 0o600);
  } catch (err) {
    console.warn(
      `Warning: could not restrict permissions on ${walletFile} — ` +
      'other local users may be able to read it. ' + (err?.message ?? err)
    );
  }

  return true;
}

/**
 * Decrypt wallet file and return contents
 */
async function loadEncryptedWallet(password, walletFile) {
  if (!hasGpg()) {
    throw new Error('GPG is required for wallet decryption');
  }
  
  if (!existsSync(walletFile)) {
    throw new Error(`Wallet file not found: ${walletFile}`);
  }
  
  const result = await runGpg(
    [
      '--batch',
      '--yes',
      '--passphrase-fd', '3',
      '--pinentry-mode', 'loopback',
      '--decrypt', walletFile,
    ],
    { passphrase: password }
  );

  return JSON.parse(result.toString());
}

/**
 * Get decrypted mnemonic from wallet file
 * Prompts for password if needed
 */
async function getDecryptedMnemonic(flags) {
  const walletFile = getWalletFilePath(flags);
  
  if (!existsSync(walletFile)) {
    return null;
  }
  
  let password = flags.password;
  if (!password) {
    if (!process.stdin.isTTY) {
      throw new Error('Password required. Use --password or run interactively.');
    }
    password = await promptPassword('Wallet password: ');
  }
  
  try {
    const data = await loadEncryptedWallet(password, walletFile);
    return data.mnemonic;
  } catch (error) {
    if (error.message.includes('decrypt')) {
      throw new Error('Wrong password or corrupted wallet file');
    }
    throw error;
  }
}

/**
 * Securely clear a string from memory
 */
function clearString(str) {
  if (str && typeof str === 'string') {
    // Can't truly clear in JS, but we can try to minimize exposure
    return '';
  }
  return str;
}

// ═══════════════════════════════════════════════════════════════
// COMMAND HANDLERS
// ═══════════════════════════════════════════════════════════════

/**
 * Config commands
 */
async function handleConfig(subcommand, args) {
  const config = loadConfig();
  
  switch (subcommand) {
    case 'set-key':
      if (!args[0]) {
        print.error('API key required');
        return;
      }
      config.apiKey = args[0];
      saveConfig(config);
      print.success('API key saved');
      break;
      
    case 'set-url':
      if (!args[0]) {
        print.error('Base URL required');
        return;
      }
      config.baseUrl = args[0];
      saveConfig(config);
      print.success('Base URL saved');
      break;
      
    case 'show':
      print.info(`Config file: ${CONFIG_FILE}`);
      print.json({
        apiKey: config.apiKey ? `${config.apiKey.slice(0, 10)}...` : '(not set)',
        baseUrl: config.baseUrl || '(default)',
        walletId: config.walletId || '(none)',
        walletFile: config.walletFile || DEFAULT_WALLET_FILE,
      });
      break;
      
    default:
      print.error(`Unknown config command: ${subcommand}`);
      showHelp();
  }
}

/**
 * Payment commands
 */
async function handlePayment(subcommand, args, flags) {
  const client = createClient();
  
  switch (subcommand) {
    case 'create': {
      const { 'business-id': businessId, amount, currency = 'USD', blockchain, description } = flags;
      
      if (!businessId || !amount || !blockchain) {
        print.error('Required: --business-id, --amount, --blockchain');
        print.info('Example: coinpay payment create --business-id biz_123 --amount 100 --blockchain BTC');
        return;
      }
      
      const payment = await client.createPayment({
        businessId,
        amount: parseFloat(amount),
        currency,
        blockchain,
        description,
      });
      
      print.success('Payment created');
      if (payment.payment) {
        print.info(`Payment Address: ${payment.payment.payment_address}`);
        print.info(`Amount: ${payment.payment.crypto_amount} ${payment.payment.blockchain}`);
        print.info(`Expires: ${payment.payment.expires_at}`);
      }
      if (flags.json) {
        print.json(payment);
      }
      break;
    }
    
    case 'get': {
      const paymentId = args[0];
      if (!paymentId) {
        print.error('Payment ID required');
        return;
      }
      
      const payment = await client.getPayment(paymentId);
      print.json(payment);
      break;
    }
    
    case 'list': {
      const { 'business-id': businessId, status, limit } = flags;
      
      if (!businessId) {
        print.error('Required: --business-id');
        return;
      }
      
      const payments = await client.listPayments({
        businessId,
        status,
        limit: limit ? parseInt(limit, 10) : undefined,
      });
      
      print.json(payments);
      break;
    }
    
    case 'qr': {
      const paymentId = args[0];
      
      if (!paymentId) {
        print.error('Payment ID required');
        return;
      }
      
      const url = client.getPaymentQRUrl(paymentId);
      print.info(`QR Code URL: ${url}`);
      break;
    }
    
    default:
      print.error(`Unknown payment command: ${subcommand}`);
      showHelp();
  }
}

function printInvoiceDetails(invoice, { shareUrl } = {}) {
  const label = invoice.invoiceNumber || invoice.id;
  console.log('\n' + colors.bright + label + colors.reset);
  print.info('ID: ' + invoice.id);
  print.info('Status: ' + (invoice.status || 'unknown'));
  if (Array.isArray(invoice.lineItems) && invoice.lineItems.length > 0) {
    for (const line of invoice.lineItems) {
      const tax = line.tax_rate ? ' +' + line.tax_rate + '% ' + (line.tax_name || 'tax') : '';
      print.info('  ' + line.description.split('\n')[0] + ': ' + line.quantity + ' x ' + line.unit_price + ' = ' + line.amount + tax);
    }
    print.info('Subtotal: ' + invoice.subtotal);
    if (Number(invoice.discountTotal) > 0) print.info('Discount: -' + invoice.discountTotal);
    if (Number(invoice.taxTotal) > 0) print.info('Tax: ' + invoice.taxTotal);
  }
  print.info('Amount: ' + invoice.amount + ' ' + (invoice.currency || ''));
  if (invoice.businessId) print.info('Business: ' + invoice.businessId);
  if (invoice.clientId) print.info('Client: ' + invoice.clientId);
  if (invoice.cryptoCurrency) print.info('Crypto: ' + invoice.cryptoCurrency);
  if (invoice.walletId) print.info('Wallet reference: ' + invoice.walletId);
  if (invoice.merchantWalletAddress) {
    print.info('Settlement address: ' + invoice.merchantWalletAddress);
  }
  if (invoice.paymentAddress) print.info('Payment address: ' + invoice.paymentAddress);
  if (invoice.dueDate) print.info('Due: ' + invoice.dueDate);
  if (invoice.notes) print.info('Notes: ' + invoice.notes);
  if (shareUrl) {
    print.info('Share link: ' + shareUrl);
  }
  console.log();
}

/**
 * Invoice commands
 */
async function handleClientCommand(subcommand, args, flags) {
  const client = createClient();
  if (subcommand !== 'portal-link' || args.length !== 1) {
    print.error('Usage: coinpay client portal-link <client-id> [--revoke]');
    process.exit(1);
  }
  if (flags.revoke) {
    await revokeClientPortalLink(client, args[0]);
    print.success('Portal link revoked');
    return;
  }
  const url = await createClientPortalLink(client, args[0]);
  if (flags.json) print.json({ url });
  else {
    print.success('Portal link (any earlier link no longer works):');
    console.log(url);
  }
}

function hoursOf(minutes) {
  return minutes == null ? 'running' : Math.floor(minutes / 60) + 'h' + String(minutes % 60).padStart(2, '0') + 'm';
}

const usdText = (n) => '$' + Number(n).toFixed(2);

function usageExit(usage) {
  print.error('Usage: ' + usage);
  process.exit(1);
}

/** "Ada <ada@x.com>, bob@y.com" -> [{ name, email }] */
function parsePeople(text, role) {
  return String(text || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = /^(.*?)\s*<([^>]+)>$/.exec(s);
      const email = (m ? m[2] : s).trim();
      return { name: (m && m[1].trim()) || email, email, role };
    });
}

async function documentsVault(client, businessId) {
  const passphrase = process.env.COINPAY_DOCUMENTS_PASSPHRASE || (await promptPassword('Documents passphrase: '));
  return unlockDocumentsVault(client, { businessId, passphrase });
}

async function handleDocument(subcommand, args, flags) {
  const client = createClient();
  requireFlagValues(flags, ['business-id', 'title', 'message', 'signers', 'viewers', 'editors', 'reason', 'out', 'note', 'revision', 'folder']);
  switch (subcommand) {
    case 'vault-setup': {
      if (!flags['business-id']) usageExit('coinpay document vault-setup --business-id <id>');
      print.warn('If this passphrase is lost, nobody (including CoinPay) can recover the documents.');
      const passphrase = process.env.COINPAY_DOCUMENTS_PASSPHRASE || (await promptPassword('New documents passphrase: '));
      if (!process.env.COINPAY_DOCUMENTS_PASSPHRASE && (await promptPassword('Repeat it: ')) !== passphrase) usageExit('The passphrases do not match');
      const vault = await setupDocumentsVault(client, { businessId: flags['business-id'], passphrase });
      return flags.json ? print.json({ version: vault.version }) : print.success('Documents vault created (version ' + vault.version + ')');
    }
    case 'list': {
      const rows = await listDocuments(client, { businessId: flags['business-id'] });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('No documents');
      for (const d of rows) {
        const progress = d.signers ? '  ' + d.signed + '/' + d.signers + ' signed' : '';
        print.info(d.id + '  ' + (d.folder ? d.folder + '/' : '') + d.title + '  ' + d.status + progress);
      }
      return;
    }
    case 'publish': {
      if (args.length !== 1 || !flags['business-id']) usageExit('coinpay document publish <dir> --business-id <id> [--folder path | --folder /] [--dry-run] [--include-hidden]');
      if (!existsSync(args[0])) usageExit('No such directory: ' + args[0]);
      const businessId = flags['business-id'];
      const dryRun = !!flags['dry-run'];
      const vault = dryRun ? undefined : await documentsVault(client, businessId);
      const labels = { upload: 'new', version: 'new version', unchanged: 'unchanged', locked: 'signed, left alone', too_large: 'too large (9 MB max)', empty: 'empty, skipped' };
      const result = await publishDirectory(client, {
        businessId,
        vault,
        dir: args[0],
        folder: flags.folder,
        includeHidden: !!flags['include-hidden'],
        dryRun,
        onFile: (p) => {
          if (flags.json) return;
          const where = (p.folder ? p.folder + '/' : '') + p.filename;
          if (p.result === 'ok') print.success((p.action === 'upload' ? 'uploaded ' : 'v' + p.version + ' ') + where);
          else print.error('failed ' + where + ': ' + p.error);
        },
      });
      if (flags.json) return print.json(result);
      const count = (a) => result.plan.filter((p) => p.action === a).length;
      if (dryRun) {
        for (const p of result.plan) print.info(labels[p.action].padEnd(20) + ' ' + (p.folder ? p.folder + '/' : '') + p.filename);
        print.info('Dry run: nothing was uploaded.');
      }
      const failed = result.plan.filter((p) => p.result === 'failed').length;
      print.info(
        'Into ' + (result.folder ? result.folder + '/' : 'the top level') + ': ' +
          count('upload') + ' new, ' + count('version') + ' new versions, ' + count('unchanged') + ' unchanged' +
          (count('locked') ? ', ' + count('locked') + ' signed (left alone)' : '') +
          (count('too_large') ? ', ' + count('too_large') + ' too large' : '') +
          (result.skippedHidden ? ', ' + result.skippedHidden + ' hidden skipped' : '') +
          (failed ? ', ' + failed + ' FAILED' : '')
      );
      if (failed) process.exitCode = 1;
      return;
    }
    case 'move': {
      if (args.length !== 2) usageExit('coinpay document move <id> <folder>   (use / for the top level)');
      const result = await moveDocument(client, args[0], args[1]);
      return flags.json ? print.json(result) : print.success('Moved to ' + (result.folder || 'the top level'));
    }
    case 'upload': {
      if (args.length !== 1 || !flags['business-id']) usageExit('coinpay document upload <file> --business-id <id> [--folder path] [--title "..."] [--message "..."]');
      const vault = await documentsVault(client, flags['business-id']);
      const doc = await uploadDocument(client, {
        businessId: flags['business-id'],
        vault,
        bytes: readFileSync(args[0]),
        filename: args[0],
        title: flags.title,
        message: flags.message,
        folder: flags.folder,
      });
      if (flags.json) return print.json(doc);
      print.success('Uploaded (encrypted): ' + doc.id);
      return print.info('Send it with: coinpay document share ' + doc.id + ' --signers "Name <email>"');
    }
    case 'share': {
      const recipients = [...parsePeople(flags.signers, 'signer'), ...parsePeople(flags.editors, 'editor'), ...parsePeople(flags.viewers, 'viewer')];
      if (args.length !== 1 || !recipients.length) usageExit('coinpay document share <id> --signers "Ada <ada@x.com>" [--editors "..."] [--viewers "..."] [--message] [--no-email] [--email-key]');
      const { document } = await getDocument(client, args[0]);
      const vault = await documentsVault(client, document.business_id);
      const result = await shareDocument(client, args[0], {
        recipients,
        message: flags.message,
        sendEmail: !flags['no-email'],
        emailKey: !!flags['email-key'],
        vault,
      });
      if (flags.json) return print.json(result);
      print.success('Shared; document is now ' + result.status);
      if (!flags['email-key']) print.warn('The emails do NOT contain the key. Send each person their full link below on another channel:');
      for (const r of result.recipients) print.info(r.role.padEnd(6) + ' ' + r.email + '  ' + r.link);
      return;
    }
    case 'get': {
      if (args.length !== 1) usageExit('coinpay document get <id>');
      const data = await getDocument(client, args[0]);
      if (flags.json) return print.json(data);
      const d = data.document;
      print.info(d.title + '  ' + d.status + '  ' + d.filename + ' (' + d.bytes + ' bytes)');
      print.info('sha256 ' + d.sha256 + (d.signed_sha256 ? '\nsigned sha256 ' + d.signed_sha256 : ''));
      for (const r of data.recipients) {
        if (r.revoked_at) continue;
        print.info('  ' + r.id + '  ' + r.role + '  ' + r.name + ' <' + r.email + '>  ' + r.status + (r.signed_at ? ' ' + r.signed_at : ''));
      }
      for (const e of data.events) print.info('  ' + e.created_at + '  ' + e.event + (e.actor_label ? '  ' + e.actor_label : '') + (e.ip ? '  ' + e.ip : ''));
      return;
    }
    case 'link': {
      if (args.length !== 2) usageExit('coinpay document link <id> <recipient-id> [--no-email] [--email-key]');
      const { document } = await getDocument(client, args[0]);
      const vault = await documentsVault(client, document.business_id);
      const result = await newDocumentLink(client, args[0], args[1], { sendEmail: !flags['no-email'], emailKey: !!flags['email-key'], vault });
      return flags.json ? print.json(result) : print.info(result.link);
    }
    case 'revoke': {
      if (args.length !== 2) usageExit('coinpay document revoke <id> <recipient-id>');
      const result = await revokeDocumentRecipient(client, args[0], args[1]);
      return flags.json ? print.json(result) : print.success('Revoked; document is now ' + result.status);
    }
    case 'versions': {
      if (args.length !== 1) usageExit('coinpay document versions <id>');
      const rows = await listDocumentVersions(client, args[0]);
      if (flags.json) return print.json(rows);
      for (const v of rows) print.info('v' + v.version + '  ' + v.created_at + '  ' + v.filename + '  ' + v.bytes + ' bytes' + (v.uploaded_by ? '  ' + v.uploaded_by : '') + (v.note ? '  ' + v.note : ''));
      return;
    }
    case 'new-version': {
      if (args.length !== 2) usageExit('coinpay document new-version <id> <file> [--note "what changed"]');
      const { document } = await getDocument(client, args[0]);
      const vault = await documentsVault(client, document.business_id);
      const result = await uploadDocumentVersion(client, args[0], { vault, bytes: readFileSync(args[1]), filename: args[1], note: flags.note });
      return flags.json ? print.json(result) : print.success('Uploaded version ' + result.version + ' (encrypted)');
    }
    case 'download': {
      if (args.length !== 1) usageExit('coinpay document download <id> [--signed | --revision N] [--out path]');
      const { document } = await getDocument(client, args[0]);
      const vault = await documentsVault(client, document.business_id);
      const file = await downloadDocument(client, args[0], {
        version: flags.signed ? 'signed' : 'original',
        revision: flags.revision ? Number(flags.revision) : undefined,
        vault,
      });
      const out = flags.out || file.filename;
      writeFileSync(out, file.bytes, { mode: 0o600 });
      return print.success('Decrypted ' + file.bytes.length + ' bytes to ' + out + ' (sha256 verified)');
    }
    case 'void': {
      if (args.length !== 1) usageExit('coinpay document void <id> [--reason "..."]');
      await voidDocument(client, args[0], { reason: flags.reason });
      return print.success('Voided');
    }
    case 'delete': {
      if (args.length !== 1) usageExit('coinpay document delete <id>');
      await deleteDocument(client, args[0]);
      return print.success('Deleted');
    }
    default:
      usageExit('coinpay document <vault-setup|list|upload|publish|move|share|get|versions|new-version|link|revoke|download|void|delete>');
  }
}

async function handleContractor(subcommand, args, flags) {
  const client = createClient();
  requireFlagValues(flags, ['business-id', 'name', 'email', 'country', 'title', 'kind', 'rate', 'frequency', 'start', 'end', 'note', 'signature', 'reason', 'amount', 'contract', 'description', 'status', 'year']);
  switch (subcommand) {
    case 'list': {
      const rows = await listContractors(client, { businessId: flags['business-id'], includeOffboarded: !!flags.all });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('No contractors');
      for (const c of rows) {
        const bits = [c.status, c.payout_currency || 'no wallet', c.tax_form ? c.tax_form + ' ' + c.tax_status : 'no tax form'];
        if (c.pending_approvals) bits.push(c.pending_approvals + ' to approve');
        print.info(c.id + '  ' + c.name + ' <' + c.email + '>  ' + bits.join(' · '));
      }
      return;
    }
    case 'add': {
      if (!flags.name || !flags.email) usageExit('coinpay contractor add --name "Ada" --email ada@example.com [--country US] [--no-invite]');
      const result = await addContractor(client, {
        businessId: flags['business-id'],
        name: flags.name,
        email: flags.email,
        country: flags.country?.toUpperCase(),
        jobTitle: flags.title,
        sendInvite: !flags['no-invite'],
      });
      if (flags.json) return print.json(result);
      print.success('Contractor added: ' + result.contractor.id + (flags['no-invite'] ? '' : ' (invite emailed)'));
      return print.info('Portal link: ' + result.portal_url);
    }
    case 'get': {
      if (args.length !== 1) usageExit('coinpay contractor get <id>');
      const data = await getContractor(client, args[0]);
      if (flags.json) return print.json(data);
      const c = data.contractor;
      print.info(c.name + ' <' + c.email + '>  ' + c.status);
      print.info('Wallet: ' + (c.payout_wallet ? c.payout_currency + ' ' + c.payout_wallet : 'not set'));
      print.info('Tax form: ' + (c.tax_form ? c.tax_form + ' ' + c.tax_status + (c.tax_id_last4 ? ' •••' + c.tax_id_last4 : '') : 'missing'));
      for (const k of data.contracts) {
        const terms = k.kind === 'fixed' ? usdText(k.rate) + ' ' + k.frequency : k.kind === 'hourly' ? usdText(k.rate) + '/h' : 'milestones';
        print.info('  contract ' + k.id + '  ' + k.title + '  ' + terms + '  ' + k.status);
      }
      for (const w of data.work_items.slice(0, 20)) print.info('  ' + w.work_date + '  ' + w.kind + '  ' + usdText(w.amount) + '  ' + w.status + '  ' + w.id);
      return;
    }
    case 'link': {
      if (args.length !== 1) usageExit('coinpay contractor link <id> [--email]');
      const url = await createContractorPortalLink(client, args[0], { sendEmail: !!flags.email });
      return flags.json ? print.json({ url }) : print.info(url);
    }
    case 'offboard': {
      if (args.length !== 1) usageExit('coinpay contractor offboard <id>');
      await offboardContractor(client, args[0]);
      return print.success('Offboarded');
    }
    case 'contract': {
      if (args.length !== 1 || !flags.title || !flags.kind) {
        usageExit('coinpay contractor contract <id> --title "Retainer" --kind fixed|hourly --rate 2000 [--frequency monthly] [--start YYYY-MM-DD]');
      }
      if (flags.kind === 'milestone') usageExit('milestone contracts are created in the dashboard (they need a milestone list)');
      const rate = parseNonNegativeAmount(String(flags.rate ?? ''));
      if (!rate) usageExit('--rate must be an amount with at most two decimals');
      const contract = await createContract(client, args[0], {
        title: flags.title,
        kind: flags.kind,
        rate,
        frequency: flags.frequency,
        startDate: flags.start,
        endDate: flags.end,
      });
      if (flags.json) return print.json(contract);
      print.success('Draft contract: ' + contract.id);
      return print.info('Send it with: coinpay contractor send ' + contract.id + ' --signature "Your Name"');
    }
    case 'send': {
      if (args.length !== 1 || !flags.signature) usageExit('coinpay contractor send <contract-id> --signature "Your Name"');
      const contract = await sendContract(client, args[0], { signature: flags.signature });
      return flags.json ? print.json(contract) : print.success('Signed and sent: ' + contract.title);
    }
    case 'end': {
      if (args.length !== 1) usageExit('coinpay contractor end <contract-id> [--reason "..."] [--end YYYY-MM-DD]');
      const contract = await endContract(client, args[0], { reason: flags.reason, endDate: flags.end });
      return flags.json ? print.json(contract) : print.success('Contract ended ' + contract.end_date);
    }
    case 'pending': {
      const rows = await listWorkItems(client, { businessId: flags['business-id'], status: flags.status || 'submitted' });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('Nothing waiting');
      for (const w of rows) {
        print.info(w.id + '  ' + (w.contractors?.name || '') + '  ' + w.kind + (w.minutes ? ' ' + (w.minutes / 60).toFixed(2) + 'h' : '') + '  ' + usdText(w.amount) + '  ' + w.description);
      }
      return;
    }
    case 'approve':
    case 'reject': {
      if (!args.length) usageExit('coinpay contractor ' + subcommand + ' <work-item-id>...' + (subcommand === 'reject' ? ' --note "why"' : ''));
      for (const workId of args) {
        const w = await reviewWorkItem(client, workId, { action: subcommand, note: flags.note });
        print.success((subcommand === 'approve' ? 'Approved ' : 'Rejected ') + w.id + '  ' + usdText(w.amount));
      }
      return;
    }
    case 'bonus':
    case 'expense': {
      if (!flags.contract || !flags.amount || !flags.description) {
        usageExit('coinpay contractor ' + subcommand + ' --contract <id> --amount 250 --description "..."');
      }
      const amount = parseNonNegativeAmount(String(flags.amount));
      if (!amount) usageExit('--amount must be an amount with at most two decimals');
      const w = await addContractorPayment(client, { businessId: flags['business-id'], contractId: flags.contract, kind: subcommand, amount, description: flags.description });
      return flags.json ? print.json(w) : print.success(subcommand + ' added: ' + usdText(w.amount) + ' (goes into the next pay run)');
    }
    case '1099': {
      const year = flags.year ? Number(flags.year) : new Date().getUTCFullYear() - 1;
      const data = await get1099Summary(client, { businessId: flags['business-id'], year });
      if (flags.json) return print.json(data);
      if (!data.contractors.length) return print.info('No contractor payments in ' + year);
      for (const r of data.contractors) {
        print.info(String(r.name).padEnd(30) + usdText(r.total_paid).padStart(14) + '  ' + (r.needs_1099_nec ? '1099-NEC' : r.missing_w9 ? 'MISSING W-9' : '-'));
      }
      return print.info('Full CSV with tax ids: the Contractors page, Tax forms & 1099 tab (owner only).');
    }
    default:
      usageExit('coinpay contractor <list|add|get|link|offboard|contract|send|end|pending|approve|reject|bonus|expense|1099>');
  }
}

async function handlePayRun(subcommand, args, flags) {
  const client = createClient();
  requireFlagValues(flags, ['business-id', 'date', 'item', 'tx']);
  switch (subcommand) {
    case 'list': {
      const rows = await listPayRuns(client, { businessId: flags['business-id'] });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('No pay runs');
      for (const r of rows) print.info(r.id + '  #' + r.number + '  ' + r.pay_date + '  ' + usdText(r.total) + '  ' + r.status + '  ' + r.paid + '/' + r.contractors + ' paid');
      return;
    }
    case 'create': {
      const run = await createPayRun(client, { businessId: flags['business-id'], payDate: flags.date });
      if (flags.json) return print.json(run);
      print.success('Drafted pay run #' + run.number + ' for ' + usdText(run.total) + ': ' + run.id);
      return print.info('Review it with: coinpay payrun get ' + run.id);
    }
    case 'get': {
      if (args.length !== 1) usageExit('coinpay payrun get <id>');
      const data = await getPayRun(client, args[0]);
      if (flags.json) return print.json(data);
      const r = data.pay_run;
      print.info('Pay run #' + r.number + '  ' + r.pay_date + '  ' + usdText(r.total) + '  ' + r.status);
      for (const i of data.items) {
        print.info('  ' + i.id + '  ' + String(i.contractors?.name || '').padEnd(24) + usdText(i.amount).padStart(12) + '  ' + i.status + (i.tx_hash ? '  ' + i.tx_hash : '') + (i.can_send_from_wallet ? '' : '  (pay manually)'));
        for (const w of i.warnings || []) print.info('      ! ' + w);
      }
      return;
    }
    case 'pay': {
      if (args.length !== 1) usageExit('coinpay payrun pay <id> --yes   (sends from the business payout wallet; needs `coinpay login` as the owner)');
      if (!flags.yes) {
        print.error('This sends crypto and cannot be undone. Review with `coinpay payrun get ' + args[0] + '`, then add --yes.');
        process.exit(1);
      }
      const result = await payPayRun(client, args[0]);
      if (flags.json) return print.json(result);
      for (const o of result.outcomes) {
        const line = o.contractor + ': ' + o.status + (o.tx_hash ? ' ' + o.tx_hash : '') + (o.error ? ' · ' + o.error : '');
        if (o.error) print.error(line);
        else print.success(line);
      }
      return print.info('Pay run is ' + result.pay_run.status);
    }
    case 'record': {
      if (args.length !== 1 || !flags.item || !flags.tx) usageExit('coinpay payrun record <id> --item <item-id> --tx <hash>   (you paid from your own wallet)');
      const result = await recordPayRunPayments(client, args[0], [{ itemId: flags.item, txHash: flags.tx }]);
      if (flags.json) return print.json(result);
      const o = result.outcomes[0];
      return o.error ? print.error(o.error) : print.success('Recorded. Pay run is ' + result.pay_run.status);
    }
    case 'delete': {
      if (args.length !== 1) usageExit('coinpay payrun delete <id>');
      await deletePayRun(client, args[0]);
      return print.success('Draft deleted; its lines go back to the approved pool');
    }
    default:
      usageExit('coinpay payrun <list|create|get|pay|record|delete>');
  }
}

function fundUsage(msg) {
  print.error(msg);
  process.exit(1);
}

function printFundraiser(f) {
  const usd = (n) => '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
  print.info(`${f.title}  [${f.status}]`);
  print.info(`  ${usd(f.raised_usd)} of ${usd(f.goal_usd)} (${f.percent}%), ${f.donation_count} donations`);
  print.info(`  ${f.url}`);
}

async function fundFields(flags) {
  const out = {};
  if (flags.title !== undefined) out.title = String(flags.title);
  if (flags.goal !== undefined) {
    const goal = parseNonNegativeAmount(String(flags.goal));
    if (goal === null || goal < 1) fundUsage('--goal must be an amount of at least 1 (USD)');
    out.goalUsd = goal;
  }
  if (flags['story-file'] !== undefined) {
    const { readFileSync } = await import('node:fs');
    out.story = readFileSync(String(flags['story-file']), 'utf8');
  } else if (flags.story !== undefined) {
    out.story = String(flags.story);
  }
  if (flags.summary !== undefined) out.summary = String(flags.summary);
  if (flags.beneficiary !== undefined) out.beneficiary = String(flags.beneficiary);
  if (flags.category !== undefined) out.category = String(flags.category);
  if (flags['image-url'] !== undefined) out.imageUrl = String(flags['image-url']);
  if (flags.ends !== undefined) out.endsAt = new Date(String(flags.ends) + 'T23:59:59').toISOString();
  return out;
}

async function handleFund(subcommand, args, flags) {
  requireFlagValues(flags, ['business-id', 'title', 'goal', 'story', 'story-file', 'summary', 'beneficiary', 'category', 'image-url', 'ends', 'message', 'amount', 'email', 'name', 'status', 'q']);
  const slug = args[0];
  switch (subcommand) {
    case 'list': {
      const rows = flags.mine
        ? await listFundraisers(createClient(), { mine: true })
        : await listFundraisers(createUnauthenticatedClient(), { category: flags.category, q: flags.q });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('No fundraisers');
      for (const f of rows) printFundraiser(f);
      return;
    }
    case 'get': {
      if (!slug) fundUsage('Usage: coinpay fund get <slug>');
      const data = await getFundraiser(createUnauthenticatedClient(), slug);
      if (flags.json) return print.json(data);
      printFundraiser(data.fundraiser);
      for (const d of data.donations.slice(0, 10)) print.info(`  + $${d.amount_usd} from ${d.name}${d.message ? ': ' + d.message : ''}`);
      return;
    }
    case 'create': {
      const fields = await fundFields(flags);
      if (!fields.title || fields.goalUsd === undefined) fundUsage('Usage: coinpay fund create --title "..." --goal 5000 [--business-id <id>]');
      const f = await createFundraiser(createClient(), { ...fields, businessId: flags['business-id'] });
      if (flags.json) return print.json(f);
      print.success('Submitted for review. It goes public at ' + f.url + ' once CoinPay approves it.');
      return;
    }
    case 'edit': {
      if (!slug) fundUsage('Usage: coinpay fund edit <slug> [--title] [--goal] ...');
      const f = await updateFundraiser(createClient(), slug, await fundFields(flags));
      if (flags.json) return print.json(f);
      return printFundraiser(f);
    }
    case 'pause':
    case 'resume':
    case 'close':
    case 'resubmit':
    case 'withdraw': {
      if (!slug) fundUsage(`Usage: coinpay fund ${subcommand} <slug>`);
      const status = { pause: 'paused', resume: 'active', close: 'closed', resubmit: 'pending_review', withdraw: 'closed' }[subcommand];
      const f = await updateFundraiser(createClient(), slug, { status });
      if (flags.json) return print.json(f);
      return print.success(`${f.slug} is now ${f.status}`);
    }
    case 'update': {
      if (!slug || !flags.message) fundUsage('Usage: coinpay fund update <slug> --message "..."');
      const u = await postFundraiserUpdate(createClient(), slug, String(flags.message));
      if (flags.json) return print.json(u);
      return print.success('Update posted');
    }
    case 'donations': {
      if (!slug) fundUsage('Usage: coinpay fund donations <slug> [--status paid|pending]');
      const rows = await listFundraiserDonations(createClient(), slug, { status: flags.status });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('No donations');
      for (const d of rows) {
        print.info(`${(d.paid_at || d.created_at).slice(0, 10)}  ${d.status.padEnd(7)}  $${d.amount_usd}  ${d.donor_name || '-'}${d.is_anonymous ? ' (anon)' : ''} <${d.donor_email}>`);
      }
      return;
    }
    case 'donate': {
      if (!slug || !flags.amount || !flags.email) fundUsage('Usage: coinpay fund donate <slug> --amount 25 --email you@example.com');
      const r = await donateToFundraiser(createUnauthenticatedClient(), slug, {
        amount: Number(flags.amount),
        email: String(flags.email),
        name: flags.name,
        message: flags.message,
        anonymous: !!flags.anonymous,
      });
      if (flags.json) return print.json(r);
      return print.success('Pay here: ' + r.checkout_url);
    }
    default:
      fundUsage('Usage: coinpay fund <list|get|create|edit|pause|resume|close|resubmit|withdraw|update|donations|donate>');
  }
}

async function handleProject(subcommand, args, flags) {
  const client = createClient();
  requireFlagValues(flags, ['business-id', 'name', 'client-id', 'rate', 'budget', 'currency']);
  switch (subcommand) {
    case 'list': {
      const rows = await listProjects(client, { businessId: flags['business-id'], includeArchived: !!flags.archived });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('No projects');
      for (const p of rows) {
        print.info(p.id + '  ' + p.name + (p.hourly_rate != null ? '  ' + p.hourly_rate + '/hr' : '') + (p.status === 'archived' ? '  (archived)' : ''));
      }
      return;
    }
    case 'create': {
      if (!flags.name) {
        print.error('--name is required');
        process.exit(1);
      }
      const rate = flags.rate === undefined ? undefined : parseNonNegativeAmount(String(flags.rate));
      if (rate === null) {
        print.error('--rate must be an amount with at most two decimals');
        process.exit(1);
      }
      const project = await createProject(client, {
        businessId: flags['business-id'],
        name: flags.name,
        clientId: flags['client-id'],
        hourlyRate: rate,
        currency: flags.currency?.toUpperCase(),
        budgetHours: flags.budget === undefined ? undefined : Number(flags.budget),
      });
      if (flags.json) return print.json(project);
      return print.success('Project created: ' + project.id);
    }
    case 'get': {
      if (args.length !== 1) {
        print.error('Usage: coinpay project get <id>');
        process.exit(1);
      }
      const { project, stats } = await getProject(client, args[0]);
      if (flags.json) return print.json({ project, stats });
      print.info(project.name + (project.hourly_rate != null ? '  ' + project.hourly_rate + '/hr' : ''));
      print.info('Hours: ' + stats.hours + (project.budget_hours ? ' of ' + project.budget_hours : '') + ' (' + stats.billable_hours + ' billable)');
      print.info('Unbilled: ' + stats.unbilled_amount + '   Billed: ' + stats.billed_amount + '   Paid: ' + stats.paid_amount);
      return;
    }
    case 'invoice': {
      if (args.length !== 1) {
        print.error('Usage: coinpay project invoice <id>');
        process.exit(1);
      }
      const result = await invoiceProjectTime(client, args[0]);
      if (flags.json) return print.json(result);
      print.success('Draft ' + result.invoice.invoice_number + ' for ' + result.invoice.amount + ' from ' + result.entries_billed + ' entries');
      return print.info('Review and send: coinpay invoice send ' + result.invoice.id);
    }
    default:
      print.error('Usage: coinpay project <list|create|get|invoice>');
      process.exit(1);
  }
}

async function handleTime(subcommand, args, flags) {
  const client = createClient();
  requireFlagValues(flags, ['project', 'minutes', 'hours', 'description', 'business-id']);
  switch (subcommand) {
    case 'log': {
      const minutes = flags.minutes !== undefined ? Number(flags.minutes) : Math.round(Number(flags.hours) * 60);
      if (!flags.project || !Number.isInteger(minutes) || minutes < 1) {
        print.error('Usage: coinpay time log --project <id> --minutes 90 (or --hours 1.5) [--description "..."]');
        process.exit(1);
      }
      const entry = await logTime(client, {
        projectId: flags.project,
        minutes,
        description: flags.description,
        billable: flags['non-billable'] ? false : undefined,
      });
      if (flags.json) return print.json(entry);
      return print.success('Logged ' + hoursOf(entry.minutes));
    }
    case 'start': {
      if (!flags.project) {
        print.error('Usage: coinpay time start --project <id> [--description "..."]');
        process.exit(1);
      }
      const entry = await startTimer(client, { projectId: flags.project, description: flags.description });
      if (flags.json) return print.json(entry);
      return print.success('Timer started (' + entry.id + ')');
    }
    case 'stop': {
      const entry = await stopTimer(client, { entryId: args[0], businessId: flags['business-id'] });
      if (flags.json) return print.json(entry);
      return print.success('Timer stopped: ' + hoursOf(entry.minutes));
    }
    case 'list': {
      const rows = await listTimeEntries(client, { projectId: flags.project, businessId: flags['business-id'], unbilled: !!flags.unbilled });
      if (flags.json) return print.json(rows);
      if (!rows.length) return print.info('No time logged');
      for (const e of rows) {
        print.info(
          e.started_at.slice(0, 10) + '  ' + hoursOf(e.minutes).padStart(8) + '  ' + (e.invoice_id ? 'billed  ' : e.billable ? 'unbilled' : 'internal') + '  ' + (e.description || '')
        );
      }
      return;
    }
    default:
      print.error('Usage: coinpay time <log|start|stop|list>');
      process.exit(1);
  }
}

async function handleCatalog(kind, subcommand, args, flags) {
  const client = createClient();
  const isItem = kind === 'item';
  requireFlagValues(flags, ['business-id', 'name', 'price', 'unit', 'description', 'tax-rate-id', 'rate']);

  switch (subcommand) {
    case 'list': {
      const rows = isItem
        ? await listInvoiceItems(client, { businessId: flags['business-id'] })
        : await listTaxRates(client, { businessId: flags['business-id'] });
      if (flags.json) {
        print.json(rows);
        break;
      }
      if (rows.length === 0) {
        print.info(isItem ? 'No saved items' : 'No saved tax rates');
        break;
      }
      for (const row of rows) {
        print.info(
          isItem
            ? row.id + '  ' + row.name + '  ' + row.unit_price + (row.unit ? ' / ' + row.unit : '')
            : row.id + '  ' + row.name + '  ' + row.rate + '%' + (row.is_default ? '  (default)' : '')
        );
      }
      break;
    }

    case 'create': {
      if (!flags.name) {
        print.error('--name is required');
        process.exit(1);
      }
      let row;
      if (isItem) {
        const unitPrice = parseNonNegativeAmount(flags.price);
        if (unitPrice === null) {
          print.error('--price must be a decimal with at most two decimal places');
          process.exit(1);
        }
        row = await createInvoiceItem(client, {
          businessId: flags['business-id'],
          name: flags.name,
          unitPrice,
          description: flags.description,
          unit: flags.unit,
          taxRateId: flags['tax-rate-id'],
        });
      } else {
        const rate = Number(flags.rate);
        if (flags.rate === undefined || !(rate >= 0 && rate <= 100)) {
          print.error('--rate must be a percent between 0 and 100');
          process.exit(1);
        }
        row = await createTaxRate(client, {
          businessId: flags['business-id'],
          name: flags.name,
          rate,
          isDefault: flags.default === true || flags.default === 'true',
        });
      }
      if (flags.json) {
        print.json(row);
        break;
      }
      print.success((isItem ? 'Item' : 'Tax rate') + ' saved: ' + row.id);
      break;
    }

    case 'delete': {
      if (args.length !== 1) {
        print.error('Usage: coinpay ' + kind + ' delete <id>');
        process.exit(1);
      }
      if (isItem) await deleteInvoiceItem(client, args[0]);
      else await deleteTaxRate(client, args[0]);
      print.success('Deleted ' + args[0]);
      break;
    }

    default:
      print.error('Usage: coinpay ' + kind + ' <list|create|delete>');
      process.exit(1);
  }
}

async function handleInvoice(subcommand, args, flags) {
  const client = createClient();

  switch (subcommand) {
    case 'create': {
      requireFlagValues(flags, [
        'amount',
        'business-id',
        'client-id',
        'currency',
        'crypto-currency',
        'due-date',
        'notes',
        'wallet-id',
        'merchant-wallet-address',
        'item',
        'discount',
      ]);

      // --item "Description|qty|unit price[|tax %[|tax name]]", repeatable.
      const lineItems = flags.item === undefined ? undefined : parseItemFlags(flags.item);
      const discount = flags.discount === undefined ? undefined : parseDiscountFlag(flags.discount);
      if (discount && !lineItems) {
        print.error('--discount applies to itemised invoices; add one or more --item');
        process.exit(1);
      }

      const amount = lineItems ? undefined : parsePositiveAmount(flags.amount);
      if (!lineItems && amount === null) {
        print.error('--amount must be a positive decimal with at most two decimal places');
        print.info('Example: coinpay invoice create --amount 125 --currency USD --notes "Consulting"');
        print.info('Or itemise: coinpay invoice create --item "Design|3|100" --item "Hosting|1|19.99|8.25|CA tax"');
        process.exit(1);
      }

      const currency = flags.currency || 'USD';
      if (!/^[A-Za-z]{3}$/.test(currency)) {
        print.error('--currency must be a three-letter currency code');
        process.exit(1);
      }

      const dueDate = flags['due-date'];
      if (dueDate !== undefined && !isValidDate(dueDate)) {
        print.error('--due-date must be a valid date in YYYY-MM-DD format');
        process.exit(1);
      }

      const cryptoCurrency = flags['crypto-currency'];
      const invoice = await createInvoice(client, {
        businessId: flags['business-id'],
        clientId: flags['client-id'],
        currency: currency.toUpperCase(),
        amount,
        lineItems,
        discount,
        cryptoCurrency: cryptoCurrency?.toUpperCase(),
        dueDate,
        notes: flags.notes,
        walletId: flags['wallet-id'],
        merchantWalletAddress: flags['merchant-wallet-address'],
      });
      if (flags.json) {
        print.json(invoice);
        break;
      }

      print.success('Draft invoice created');
      printInvoiceDetails(invoice);
      break;
    }

    case 'list': {
      requireFlagValues(flags, ['business-id', 'status', 'client-id', 'date-from', 'date-to']);

      const status = flags.status?.toLowerCase();
      const validStatuses = new Set(Object.values(InvoiceStatus));
      if (status !== undefined && !validStatuses.has(status)) {
        print.error('--status must be one of: ' + [...validStatuses].join(', '));
        process.exit(1);
      }

      const dateFrom = flags['date-from'];
      const dateTo = flags['date-to'];
      if (dateFrom !== undefined && !isValidDate(dateFrom)) {
        print.error('--date-from must be a valid date in YYYY-MM-DD format');
        process.exit(1);
      }
      if (dateTo !== undefined && !isValidDate(dateTo)) {
        print.error('--date-to must be a valid date in YYYY-MM-DD format');
        process.exit(1);
      }
      if (dateFrom && dateTo && dateFrom > dateTo) {
        print.error('--date-from must not be later than --date-to');
        process.exit(1);
      }

      const result = await listInvoices(client, {
        businessId: flags['business-id'],
        status,
        clientId: flags['client-id'],
        dateFrom,
        dateTo,
      });

      if (flags.json) {
        print.json(result);
        break;
      }

      if (result.invoices.length === 0) {
        print.info('No invoices found');
        break;
      }

      console.log('\n' + colors.bright + 'Invoices' + colors.reset + ' (' + (result.total ?? result.invoices.length) + ')\n');
      for (const invoice of result.invoices) {
        const label = invoice.invoiceNumber || invoice.id;
        const created = invoice.createdAt ? invoice.createdAt.slice(0, 10) : '-';
        console.log(
          '  ' + colors.bright + label + colors.reset +
          '  ' + (invoice.status || 'unknown') +
          '  ' + invoice.amount + ' ' + (invoice.currency || '') +
          '  ' + created
        );
        if (invoice.invoiceNumber && invoice.id) console.log('    ' + invoice.id);
      }
      console.log();
      break;
    }

    case 'get': {
      rejectUnsupportedFlags(flags, []);
      const id = requireSingleInvoiceId(args, 'get');

      const invoice = await getInvoice(client, id);
      if (flags.json) {
        print.json(invoice);
        break;
      }

      printInvoiceDetails(invoice);
      break;
    }

    case 'update': {
      const updateFlags = [
        'amount',
        'currency',
        'crypto-currency',
        'due-date',
        'notes',
        'client-id',
        'wallet-id',
        'merchant-wallet-address',
      ];
      rejectUnsupportedFlags(flags, updateFlags);
      if (flags.notes === true) {
        print.error('--notes requires a value; use --notes= to clear existing notes');
        process.exit(1);
      }
      requireFlagValues(flags, updateFlags);
      const id = requireSingleInvoiceId(args, 'update');
      const updates = {};

      if (flags.amount !== undefined) {
        const amount = parsePositiveAmount(flags.amount);
        if (amount === null) {
          print.error('--amount must be a positive decimal with at most two decimal places');
          process.exit(1);
        }
        updates.amount = amount;
      }

      if (flags.currency !== undefined) {
        if (!/^[A-Za-z]{3}$/.test(flags.currency)) {
          print.error('--currency must be a three-letter currency code');
          process.exit(1);
        }
        updates.currency = flags.currency.toUpperCase();
      }

      if (flags['crypto-currency'] !== undefined) {
        const cryptoCurrency = flags['crypto-currency'].trim();
        if (!cryptoCurrency) {
          print.error('--crypto-currency must not be empty');
          process.exit(1);
        }
        updates.cryptoCurrency = cryptoCurrency.toUpperCase();
      }

      if (flags['due-date'] !== undefined) {
        if (!isValidDate(flags['due-date'])) {
          print.error('--due-date must be a valid date in YYYY-MM-DD format');
          process.exit(1);
        }
        updates.dueDate = flags['due-date'];
      }

      if (flags.notes !== undefined) updates.notes = flags.notes;

      const stringUpdates = [
        ['client-id', 'clientId'],
        ['wallet-id', 'walletId'],
        ['merchant-wallet-address', 'merchantWalletAddress'],
      ];
      for (const [flag, field] of stringUpdates) {
        if (flags[flag] === undefined) continue;
        const value = flags[flag].trim();
        if (!value) {
          print.error('--' + flag + ' must not be empty');
          process.exit(1);
        }
        updates[field] = value;
      }

      if (Object.keys(updates).length === 0) {
        print.error('Provide at least one editable field for invoice update');
        print.info('Example: coinpay invoice update <id> --amount 125 --notes "Updated scope"');
        process.exit(1);
      }

      const current = await getInvoice(client, id);
      if (current.status !== InvoiceStatus.DRAFT) {
        throw new Error('Only draft invoices can be updated (current: ' +
          (current.status || 'unknown') + ')');
      }

      const updated = await updateInvoice(client, id, updates);
      assertInvoiceUpdatesApplied(updated, updates);

      if (flags.json) {
        print.json(updated);
        break;
      }

      print.success('Draft invoice updated');
      const routingFields = ['cryptoCurrency', 'merchantWalletAddress'];
      if (routingFields.some((field) => updates[field] !== undefined)) {
        print.info('Payment routing: ' + describeInvoiceRouting(current) +
          ' => ' + describeInvoiceRouting(updated));
      }
      if (updates.walletId !== undefined) {
        print.info('Wallet reference: ' + (current.walletId || 'unset') +
          ' => ' + updated.walletId);
      }
      printInvoiceDetails(updated);
      break;
    }

    case 'publish': {
      rejectUnsupportedFlags(flags, ['yes']);
      const id = requireSingleInvoiceId(args, 'publish');
      const current = await getInvoice(client, id);
      const existingShareUrl = getInvoiceShareUrl(id);

      if (current.status === InvoiceStatus.SENT) {
        if (!current.paymentAddress) {
          throw new Error(
            'Published invoice has no active payment address; refresh it in the web app'
          );
        }
        if (flags.json) {
          print.json({
            ...current,
            shareUrl: existingShareUrl,
            emailAttempted: false,
            idempotentReplay: true,
          });
          break;
        }
        print.success('Invoice is already published; no email sent');
        printInvoiceDetails(current, { shareUrl: existingShareUrl });
        break;
      }

      if (current.status !== InvoiceStatus.DRAFT) {
        throw new Error(
          'Only draft invoices can be published (current: ' + (current.status || 'unknown') + ')'
        );
      }
      if (!current.cryptoCurrency) {
        throw new Error('Set --crypto-currency before publishing this invoice');
      }

      const label = current.invoiceNumber || current.id;
      const confirmed = await confirmInvoiceMutation(
        flags,
        'Publish ' +
          label +
          ' for ' +
          current.amount +
          ' ' +
          (current.currency || '') +
          ' using ' +
          current.cryptoCurrency +
          '? This creates live payment details but does not email the client.'
      );
      if (!confirmed) {
        print.info('Aborted');
        break;
      }

      const result = await publishInvoice(client, id);
      const published = invoiceForOutput(result, id);
      if (
        result?.success === false ||
        published.status !== InvoiceStatus.SENT ||
        !published.paymentAddress
      ) {
        throw new Error('Invoice publish was not confirmed by the server');
      }
      const shareUrl =
        typeof result?.paymentLink === 'string'
          ? result.paymentLink
          : getInvoiceShareUrl(published.id);

      if (flags.json) {
        print.json({
          ...published,
          shareUrl,
          emailAttempted: false,
          idempotentReplay: result?.idempotentReplay === true,
        });
        break;
      }

      print.success('Invoice published; no email sent');
      printInvoiceDetails(published, { shareUrl });
      break;
    }

    case 'send': {
      rejectUnsupportedFlags(flags, ['yes']);
      const id = requireSingleInvoiceId(args, 'send');
      const current = await getInvoice(client, id);
      const sendable = new Set([InvoiceStatus.DRAFT, InvoiceStatus.OVERDUE]);
      if (!sendable.has(current.status)) {
        throw new Error('Only draft or overdue invoices can be sent (current: ' +
          (current.status || 'unknown') + ')');
      }
      if (!current.cryptoCurrency) {
        throw new Error('Set --crypto-currency before sending this invoice');
      }

      const label = current.invoiceNumber || current.id;
      const recipient = current.clientId ? 'client ' + current.clientId : 'the configured client';
      const amount = current.amount + ' ' + (current.currency || '');
      const resendWarning = current.status === InvoiceStatus.OVERDUE
        ? ' This will issue new payment details and email the client again.'
        : ' This will create payment details and email the client.';
      const confirmed = await confirmInvoiceMutation(
        flags,
        'Send ' + label + ' to ' + recipient + ' for ' + amount +
          ' using ' + current.cryptoCurrency + '?' + resendWarning
      );
      if (!confirmed) {
        print.info('Aborted');
        break;
      }

      const result = await sendInvoice(client, id);
      let sent = invoiceForOutput(result, id);
      const legacySuccess = result?.success === true &&
        !Object.prototype.hasOwnProperty.call(result, 'invoice') &&
        sent.status === undefined;

      if (legacySuccess) {
        sent = invoiceForOutput({
          ...current,
          ...result,
          status: InvoiceStatus.SENT,
        }, id);
      } else if (result?.success === false || sent.status !== InvoiceStatus.SENT) {
        throw new Error('Invoice send was not confirmed by the server');
      }
      const shareUrl = getInvoiceShareUrl(sent.id);

      if (flags.json) {
        const delivery = {};
        for (const field of ['emailAccepted', 'emailTrackingSaved', 'warning', 'emailError']) {
          if (Object.prototype.hasOwnProperty.call(result ?? {}, field)) {
            delivery[field] = result[field];
          }
        }
        print.json({ ...sent, shareUrl, ...delivery });
        break;
      }

      if (result?.emailAccepted === false) {
        print.warn('Invoice payment link created, but the email provider did not accept the message');
      } else if (result?.emailAccepted === true) {
        print.success('Invoice sent; email accepted by provider');
      } else {
        print.success('Invoice sent; email status was not reported by the server');
      }
      if (legacySuccess) {
        print.warn('The server returned limited invoice details; run coinpay invoice get ' +
          id + ' to refresh them.');
      }
      printInvoiceDetails(sent, { shareUrl });
      break;
    }

    case 'delete': {
      rejectUnsupportedFlags(flags, ['yes']);
      const id = requireSingleInvoiceId(args, 'delete');
      const current = await getInvoice(client, id);
      if (current.status !== InvoiceStatus.DRAFT) {
        throw new Error('Only draft invoices can be deleted (current: ' +
          (current.status || 'unknown') + ')');
      }

      const label = current.invoiceNumber || current.id;
      const confirmed = await confirmInvoiceMutation(
        flags,
        'Permanently delete draft invoice ' + label + ' for ' + current.amount +
          ' ' + (current.currency || '') + '?'
      );
      if (!confirmed) {
        print.info('Aborted');
        break;
      }

      const result = await deleteInvoice(client, id);
      if (result?.success === false) {
        throw new Error('Invoice deletion was not confirmed by the server');
      }

      if (flags.json) {
        print.json({ id, deleted: true });
        break;
      }
      print.success('Draft invoice deleted: ' + id);
      break;
    }

    case 'aging': {
      requireFlagValues(flags, ['business-id']);
      const report = await getArAging(client, { businessId: flags['business-id'] });
      if (flags.json) {
        print.json(report);
        break;
      }
      if (!report.totals?.length) {
        print.info('Nothing outstanding');
        break;
      }
      const cols = ['current', '1_30', '31_60', '61_90', '90_plus', 'total'];
      print.info('                          current     1-30    31-60    61-90      90+    total');
      for (const row of [...report.totals.map((t) => ({ ...t, name: 'TOTAL ' + t.currency })), ...report.clients]) {
        print.info(
          String(row.name).slice(0, 24).padEnd(24) +
            cols.map((c) => String(row[c] ? row[c].toFixed(2) : '-').padStart(9)).join('')
        );
      }
      break;
    }

    case 'settings': {
      requireFlagValues(flags, ['business-id', 'reminders', 'late-fee', 'late-fee-after', 'brand-color', 'logo-url', 'footer']);
      const changes = {};
      if (flags.reminders !== undefined) {
        if (flags.reminders === 'off') changes.reminders_enabled = false;
        else {
          const days = String(flags.reminders).split(',').map((d) => Number(d.trim()));
          if (days.some((d) => !Number.isInteger(d))) {
            print.error('--reminders must be days relative to the due date, like "-3,0,7", or off');
            process.exit(1);
          }
          changes.reminders_enabled = true;
          changes.reminder_days = days;
        }
      }
      if (flags['late-fee'] !== undefined) {
        const fee = String(flags['late-fee']).trim();
        const m = /^(\d+(?:\.\d{1,2})?)(%?)$/.exec(fee);
        if (fee === 'none') changes.late_fee_type = 'none';
        else if (m) Object.assign(changes, { late_fee_type: m[2] ? 'percent' : 'fixed', late_fee_value: Number(m[1]) });
        else {
          print.error('--late-fee must be a percent like 1.5%, an amount like 25, or none');
          process.exit(1);
        }
      }
      if (flags['late-fee-after'] !== undefined) changes.late_fee_after_days = Number(flags['late-fee-after']);
      if (flags['brand-color'] !== undefined) changes.brand_color = flags['brand-color'] === 'none' ? null : flags['brand-color'];
      if (flags['logo-url'] !== undefined) changes.logo_url = flags['logo-url'] === 'none' ? null : flags['logo-url'];
      if (flags.footer !== undefined) changes.invoice_footer = flags.footer === 'none' ? null : flags.footer;

      const settings = Object.keys(changes).length
        ? await updateInvoiceSettings(client, { businessId: flags['business-id'], ...changes })
        : await getInvoiceSettings(client, { businessId: flags['business-id'] });
      if (flags.json) {
        print.json(settings);
        break;
      }
      print.info('Reminders: ' + (settings.reminders_enabled ? settings.reminder_days.join(', ') + ' days from due' : 'off'));
      print.info(
        'Late fee: ' +
          (settings.late_fee_type === 'none'
            ? 'none'
            : (settings.late_fee_type === 'percent' ? settings.late_fee_value + '%' : settings.late_fee_value) +
              ', ' + settings.late_fee_after_days + ' days after due')
      );
      print.info('Brand colour: ' + (settings.brand_color || 'default'));
      print.info('Logo: ' + (settings.logo_url || 'none'));
      if (settings.invoice_footer) print.info('Footer: ' + settings.invoice_footer);
      break;
    }

    default:
      print.error('Unknown invoice command: ' + subcommand);
      print.info('Available: create, list, get, update, publish, send, delete, aging, settings');
      process.exit(1);
  }
}

/**
 * Token discovery commands
 */
async function handleTokens(subcommand, args, flags) {
  const client = createClient();

  switch (subcommand) {
    case 'list': {
      const businessId = flags['business-id'];
      const activeOnly = flags['active-only'] === true || flags.active === true;
      const result = await client.getTokens({ businessId, activeOnly });

      if (flags.json) {
        print.json(result);
        break;
      }

      const tokens = result.tokens || [];
      print.info(`Payment tokens (${tokens.length})`);
      for (const token of tokens) {
        const chain = token.chain ? ` on ${token.chain}` : '';
        const source = token.wallet_source ? ` (${token.wallet_source})` : '';
        console.log(`  ${colors.bright}${token.code}${colors.reset} ${token.ticker || token.symbol}${chain}${source}`);
      }
      break;
    }

    default:
      print.error(`Unknown tokens command: ${subcommand}`);
      print.info('Available: list');
  }
}

/**
 * Business commands
 */
async function readVaultPassphrase(confirm = false) {
  if (process.env.COINPAY_VAULT_PASSPHRASE) return process.env.COINPAY_VAULT_PASSPHRASE;
  const pass = await promptPassword('Vault passphrase: ');
  if (confirm) {
    const again = await promptPassword('Repeat passphrase: ');
    if (again !== pass) {
      print.error('Passphrases do not match');
      process.exit(1);
    }
  }
  return pass;
}

function vaultTtl(flags) {
  if (flags.ttl === undefined) return 8;
  const ttl = Number(flags.ttl);
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 168) usageExit('--ttl is hours, 1 to 168');
  return ttl;
}

async function handleVault(subcommand, args, flags) {
  const client = createClient();
  switch (subcommand || 'status') {
    case 'status': {
      const v = await getVault(client);
      if (flags.json) return print.json({ exists: v.exists, unlocked: !!v.unlocked, expiresAt: v.expiresAt ?? null });
      if (!v.exists) return print.info('No secrets vault yet: coinpay vault init');
      return v.unlocked
        ? print.success('Vault unlocked until ' + v.expiresAt)
        : print.info('Vault exists and is locked: coinpay vault unlock');
    }
    case 'init': {
      const passphrase = await readVaultPassphrase(!process.env.COINPAY_VAULT_PASSPHRASE);
      const out = await initVault(client, { passphrase, withRecoveryKey: !flags['no-recovery'], ttlHours: vaultTtl(flags) });
      if (flags.json) return print.json(out);
      print.success('Secrets vault created and unlocked until ' + out.expiresAt);
      if (out.recoveryKey) {
        print.warn('Recovery key (shown once; store it somewhere safe, it opens the vault without the passphrase):');
        console.log(out.recoveryKey);
      }
      return;
    }
    case 'unlock': {
      const recoveryKey = flags['recovery-key'];
      const passphrase = recoveryKey ? undefined : await readVaultPassphrase();
      const out = await unlockVault(client, { passphrase, recoveryKey, ttlHours: vaultTtl(flags) });
      return flags.json ? print.json(out) : print.success('Vault unlocked until ' + out.expiresAt);
    }
    case 'lock': {
      await lockVault(client);
      return print.success('Vault locked');
    }
    default:
      usageExit('coinpay vault <status|init|unlock|lock>');
  }
}

async function handleBusiness(subcommand, args, flags) {
  const client = createClient();
  
  switch (subcommand) {
    case 'create': {
      const {
        name,
        category,
        description,
        'webhook-url': webhookUrl,
        'webhook-secret': webhookSecret,
      } = flags;

      if (!name || !category) {
        // The API has required a category since businesses started being
        // classified on create, and this command had no way to send one -- so it
        // failed with "Select a valid business category" and no route to fixing
        // it. Naming the flag here is cheaper than reading the taxonomy.
        print.error('Required: --name <name> --category <slug>');
        print.info('Categories: coinpay business categories');
        return;
      }

      const business = await client.createBusiness({
        name,
        category,
        description,
        webhookUrl,
        webhookSecret,
      });
      print.success('Business created');
      print.json(business);
      break;
    }

    case 'payout-wallet': {
      if (!args[0]) usageExit('coinpay business payout-wallet <business-id> [--create]');
      const out = await payoutWallet(client, args[0], { create: !!flags.create });
      print.json(out.payout_wallet ?? out);
      break;
    }

    case 'categories': {
      // Fetched rather than hardcoded: the taxonomy is server-side and a stale
      // copy in the CLI is how "Select a valid business category" happens twice.
      const result = await client.listBusinessCategories();
      print.json(result);
      break;
    }
    
    case 'get': {
      const businessId = args[0];
      if (!businessId) {
        print.error('Business ID required');
        return;
      }
      
      const business = await client.getBusiness(businessId);
      print.json(business);
      break;
    }
    
    case 'list': {
      const businesses = await client.listBusinesses();
      print.json(businesses);
      break;
    }
    
    case 'update': {
      const businessId = args[0];
      const { name, 'webhook-url': webhookUrl } = flags;
      
      if (!businessId) {
        print.error('Business ID required');
        return;
      }
      
      const updates = {};
      if (name) updates.name = name;
      if (webhookUrl) updates.webhookUrl = webhookUrl;
      
      const business = await client.updateBusiness(businessId, updates);
      print.success('Business updated');
      print.json(business);
      break;
    }
    
    default:
      print.error(`Unknown business command: ${subcommand}`);
      showHelp();
  }
}

/**
 * Rates commands
 */
async function handleRates(subcommand, args, flags) {
  const client = createClient();
  
  switch (subcommand) {
    case 'get': {
      const crypto = args[0];
      const { fiat } = flags;
      
      if (!crypto) {
        print.error('Blockchain code required (BTC, ETH, SOL, etc.)');
        return;
      }
      
      const rate = await client.getExchangeRate(crypto, fiat);
      print.json(rate);
      break;
    }
    
    case 'list': {
      const { fiat } = flags;
      const cryptos = Object.values(Blockchain);
      const rates = await client.getExchangeRates(cryptos, fiat);
      print.json(rates);
      break;
    }
    
    default:
      print.error(`Unknown rates command: ${subcommand}`);
      showHelp();
  }
}

/**
 * Webhook commands
 */
async function handleWebhook(subcommand, args, flags) {
  const client = createClient();
  
  switch (subcommand) {
    case 'logs': {
      const businessId = args[0];
      const { limit } = flags;
      
      if (!businessId) {
        print.error('Business ID required');
        return;
      }
      
      const logs = await client.getWebhookLogs(businessId, limit ? parseInt(limit, 10) : undefined);
      print.json(logs);
      break;
    }
    
    case 'test': {
      const businessId = args[0];
      const { event } = flags;
      
      if (!businessId) {
        print.error('Business ID required');
        return;
      }
      
      const result = await client.testWebhook(businessId, event);
      print.success('Test webhook sent');
      print.json(result);
      break;
    }
    
    default:
      print.error(`Unknown webhook command: ${subcommand}`);
      showHelp();
  }
}

/**
 * Wallet commands
 */
async function handleWallet(subcommand, args, flags) {
  const baseUrl = getBaseUrl();
  const config = loadConfig();
  const walletFile = getWalletFilePath(flags);
  
  switch (subcommand) {
    case 'create': {
      const words = parseInt(flags.words || '12', 10);
      const chainsStr = flags.chains || DEFAULT_CHAINS.join(',');
      const chains = chainsStr.split(',').map(c => c.trim().toUpperCase());
      const noSave = flags['no-save'] === true;
      
      if (words !== 12 && words !== 24) {
        print.error('Words must be 12 or 24');
        return;
      }
      
      // Check if wallet already exists
      if (hasEncryptedWallet(flags)) {
        const overwrite = await promptYesNo('Wallet already exists. Overwrite?', false);
        if (!overwrite) {
          print.info('Aborted');
          return;
        }
      }
      
      print.info(`Creating wallet with ${words} words...`);
      
      // Generate mnemonic locally
      const mnemonic = generateMnemonic(words);
      
      try {
        // Register with server
        const wallet = await WalletClient.create({
          words,
          chains,
          baseUrl,
        });
        
        const walletId = wallet.getWalletId();
        
        // Show mnemonic to user
        console.log(`\n${colors.bright}${colors.yellow}⚠️  BACKUP YOUR SEED PHRASE:${colors.reset}`);
        console.log(`${colors.yellow}${wallet.getMnemonic()}${colors.reset}\n`);
        print.warn('Write this down and store it safely. It CANNOT be recovered!');
        
        // Save encrypted locally (unless --no-save)
        if (!noSave) {
          let shouldSave = true;
          if (process.stdin.isTTY) {
            shouldSave = await promptYesNo('\nSave encrypted wallet locally?', true);
          }
          
          if (shouldSave) {
            let password = flags.password;
            if (!password) {
              password = await promptPassword('Create wallet password: ');
              const confirm = await promptPassword('Confirm password: ');
              if (password !== confirm) {
                print.error('Passwords do not match. Wallet not saved locally.');
                print.warn('Your wallet is registered but NOT saved locally. Save your seed phrase!');
              } else {
                await saveEncryptedWallet(wallet.getMnemonic(), walletId, password, walletFile);
                print.success(`Encrypted wallet saved to: ${walletFile}`);
              }
            } else {
              await saveEncryptedWallet(wallet.getMnemonic(), walletId, password, walletFile);
              print.success(`Encrypted wallet saved to: ${walletFile}`);
            }
          }
        }
        
        // Update config
        config.walletId = walletId;
        config.walletFile = walletFile;
        saveConfig(config);
        
        print.success(`Wallet created: ${walletId}`);
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'import': {
      const mnemonic = args.join(' ') || flags.mnemonic;
      const noSave = flags['no-save'] === true;
      
      if (!mnemonic) {
        print.error('Mnemonic required');
        print.info('Usage: coinpay wallet import "word1 word2 ... word12"');
        return;
      }
      
      if (!validateMnemonic(mnemonic)) {
        print.error('Invalid mnemonic phrase');
        return;
      }
      
      // Check if wallet already exists
      if (hasEncryptedWallet(flags)) {
        const overwrite = await promptYesNo('Wallet already exists. Overwrite?', false);
        if (!overwrite) {
          print.info('Aborted');
          return;
        }
      }
      
      const chainsStr = flags.chains || DEFAULT_CHAINS.join(',');
      const chains = chainsStr.split(',').map(c => c.trim().toUpperCase());
      
      print.info('Importing wallet...');
      
      try {
        let walletId = null;
        try {
          const wallet = await WalletClient.fromSeed(mnemonic, {
            chains,
            baseUrl,
          });
          walletId = wallet.getWalletId();
        } catch (serverErr) {
          print.warn(`Server registration failed (wallet saved locally only): ${serverErr.message || serverErr}`);
        }
        
        // Save encrypted locally (unless --no-save)
        if (!noSave) {
          let shouldSave = true;
          if (process.stdin.isTTY) {
            shouldSave = await promptYesNo('Save encrypted wallet locally?', true);
          }
          
          if (shouldSave) {
            let password = flags.password;
            if (!password) {
              password = await promptPassword('Create wallet password: ');
              const confirm = await promptPassword('Confirm password: ');
              if (password !== confirm) {
                print.error('Passwords do not match. Wallet not saved locally.');
              } else {
                await saveEncryptedWallet(mnemonic, walletId, password, walletFile);
                print.success(`Encrypted wallet saved to: ${walletFile}`);
              }
            } else {
              await saveEncryptedWallet(mnemonic, walletId, password, walletFile);
              print.success(`Encrypted wallet saved to: ${walletFile}`);
            }
          }
        }
        
        // Update config
        config.walletId = walletId;
        config.walletFile = walletFile;
        saveConfig(config);
        
        print.success(walletId ? `Wallet imported (ID: ${walletId})` : 'Wallet imported (local only)');
      } catch (error) {
        print.error(error.message || String(error));
      }
      break;
    }
    
    case 'unlock': {
      if (!hasEncryptedWallet(flags)) {
        print.error(`No wallet file found at: ${walletFile}`);
        print.info('Create a wallet with: coinpay wallet create');
        return;
      }
      
      try {
        const mnemonic = await getDecryptedMnemonic(flags);
        
        print.success('Wallet unlocked');
        print.info(`Wallet ID: ${config.walletId || '(local only)'}`);
        print.info(`Wallet file: ${walletFile}`);
        
        if (flags.show) {
          console.log(`\n${colors.bright}Seed Phrase:${colors.reset}`);
          console.log(`${colors.yellow}${mnemonic}${colors.reset}\n`);
          print.warn('This is sensitive data — do not share it.');
        }
        
        // Clear from memory
        clearString(mnemonic);
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'info': {
      if (!config.walletId && !hasEncryptedWallet(flags)) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      print.info(`Wallet ID: ${config.walletId || '(unknown)'}`);
      print.info(`Wallet file: ${walletFile}`);
      print.info(`File exists: ${existsSync(walletFile) ? 'yes' : 'no'}`);
      
      if (flags.json) {
        print.json({
          walletId: config.walletId,
          walletFile,
          exists: existsSync(walletFile),
        });
      }
      break;
    }
    
    case 'addresses': {
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      // Derived locally from the encrypted seed: nothing leaves this machine.
      // These are the receiving addresses to hand a marketplace (ugig.net
      // profile payout wallets, invoices, bounties) so it pays you directly.
      if (!hasEncryptedWallet(flags)) {
        print.info(`Wallet: ${config.walletId}`);
        print.error('No encrypted wallet file found, so no addresses can be derived here.');
        return;
      }
      try {
        const mnemonic = await getDecryptedMnemonic(flags);
        const seed = mnemonicToSeedSync(mnemonic.trim());
        clearString(mnemonic);
        const chains = (flags.chains ? String(flags.chains).split(',') : DEFAULT_CHAINS)
          .map((c) => c.trim().toUpperCase())
          .filter(Boolean);
        const index = parseInt(flags.index || '0', 10);
        const addresses = [];
        for (const chain of chains) {
          try {
            addresses.push({ chain, index, address: deriveAddress(seed, chain, index) });
          } catch (err) {
            addresses.push({ chain, index, error: err.message });
          }
        }
        if (flags.json) {
          print.json({ walletId: config.walletId, addresses });
        } else {
          print.info(`Wallet: ${config.walletId}`);
          for (const a of addresses) {
            console.log(`  ${a.chain.padEnd(9)} ${a.address || a.error}`);
          }
        }
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'derive': {
      const chain = (args[0] || flags.chain || '').toUpperCase();
      const index = parseInt(flags.index || '0', 10);
      
      if (!chain) {
        print.error('Chain required');
        print.info('Usage: coinpay wallet derive ETH --index 0');
        return;
      }
      
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      // Need mnemonic for derivation
      if (!hasEncryptedWallet(flags)) {
        print.error('No encrypted wallet found. Cannot derive addresses.');
        return;
      }
      
      try {
        const mnemonic = await getDecryptedMnemonic(flags);
        
        // Create wallet client with mnemonic
        const wallet = await WalletClient.fromSeed(mnemonic, { baseUrl });
        const result = await wallet.deriveAddress(chain, index);
        
        print.success(`Derived ${chain} address at index ${index}`);
        if (flags.json) {
          print.json(result);
        }
        
        clearString(mnemonic);
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'derive-missing': {
      const chainsStr = flags.chains;
      
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      if (!hasEncryptedWallet(flags)) {
        print.error('No encrypted wallet found.');
        return;
      }
      
      try {
        const mnemonic = await getDecryptedMnemonic(flags);
        const wallet = await WalletClient.fromSeed(mnemonic, { baseUrl });
        
        const chains = chainsStr ? chainsStr.split(',').map(c => c.trim().toUpperCase()) : undefined;
        const results = await wallet.deriveMissingChains(chains);
        
        print.success(`Derived ${results.length} new addresses`);
        if (flags.json) {
          print.json(results);
        }
        
        clearString(mnemonic);
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'balance': {
      const chain = (args[0] || flags.chain || '').toUpperCase();
      
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      // For balance, we need the wallet client with mnemonic for authenticated requests
      if (!hasEncryptedWallet(flags)) {
        print.info(`Wallet: ${config.walletId}`);
        if (chain) {
          print.info(`Chain: ${chain}`);
        }
        print.info('Note: Balance check requires encrypted wallet file.');
        return;
      }
      
      try {
        const mnemonic = await getDecryptedMnemonic(flags);
        const wallet = await WalletClient.fromSeed(mnemonic, { baseUrl });
        
        const result = chain ? await wallet.getBalance(chain) : await wallet.getBalances();
        
        if (flags.json) {
          print.json(result);
        } else {
          print.success('Balances:');
          for (const bal of result.balances || []) {
            console.log(`  ${colors.bright}${bal.chain}${colors.reset}: ${bal.balance}`);
          }
        }
        
        clearString(mnemonic);
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'send': {
      const chain = (flags.chain || '').toUpperCase();
      const to = flags.to;
      const amount = flags.amount;
      const amountFiat = flags['amount-fiat'] ? parseFloat(flags['amount-fiat']) : undefined;
      const fiatCurrency = flags.fiat;
      const priority = flags.priority || 'medium';
      
      if (!chain || !to || (!amount && !amountFiat)) {
        print.error('Required: --chain, --to, --amount (or --amount-fiat --fiat)');
        print.info('Usage: coinpay wallet send --chain ETH --to 0x123... --amount 0.1');
        print.info('   or: coinpay wallet send --chain SOL --to abc123... --amount-fiat 10 --fiat USD');
        return;
      }

      if (amountFiat && !fiatCurrency) {
        print.error('--fiat is required when using --amount-fiat');
        return;
      }
      
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      if (!hasEncryptedWallet(flags)) {
        print.error('No encrypted wallet found. Cannot sign transactions.');
        return;
      }
      
      try {
        let finalAmount = amount;

        // Convert fiat to crypto if needed
        if (amountFiat && fiatCurrency) {
          print.info(`Converting ${fiatCurrency} ${amountFiat.toFixed(2)} to ${chain}...`);
          const apiClient = createClient();
          const conversion = await apiClient.convertFiatToCrypto(amountFiat, fiatCurrency, chain);
          finalAmount = conversion.cryptoAmount.toString();
          print.success(`Converting ${fiatCurrency} ${amountFiat.toFixed(2)} → ${conversion.cryptoAmount.toFixed(6)} ${chain} (rate: 1 ${chain} = ${fiatCurrency} ${conversion.rate.toFixed(2)})`);
        }

        const mnemonic = await getDecryptedMnemonic(flags);
        const wallet = await WalletClient.fromSeed(mnemonic, { baseUrl });
        
        print.info(`Sending ${finalAmount} ${chain} to ${to}...`);
        
        const result = await wallet.send({ chain, to, amount: finalAmount, priority });
        
        print.success('Transaction sent!');
        if (result.tx_hash) {
          print.info(`TX Hash: ${result.tx_hash}`);
        }
        
        if (flags.json) {
          print.json(result);
        }
        
        clearString(mnemonic);
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'history': {
      const chain = (flags.chain || '').toUpperCase();
      const limit = parseInt(flags.limit || '20', 10);
      
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      if (!hasEncryptedWallet(flags)) {
        print.info(`Wallet: ${config.walletId}`);
        print.info('Note: Transaction history requires encrypted wallet file.');
        return;
      }
      
      try {
        const mnemonic = await getDecryptedMnemonic(flags);
        const wallet = await WalletClient.fromSeed(mnemonic, { baseUrl });
        
        const result = await wallet.getHistory({ chain: chain || undefined, limit });
        
        if (flags.json) {
          print.json(result);
        } else {
          print.info(`Transactions (${result.total || 0} total):`);
          for (const tx of result.transactions || []) {
            const dir = tx.direction === 'incoming' ? colors.green + '←' : colors.red + '→';
            console.log(`  ${dir}${colors.reset} ${tx.amount} ${tx.chain} | ${tx.status} | ${tx.created_at}`);
          }
        }
        
        clearString(mnemonic);
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'backup': {
      if (!hasEncryptedWallet(flags)) {
        print.error(`No wallet file found at: ${walletFile}`);
        return;
      }
      
      const outputPath = flags.output || `coinpay-wallet-backup-${Date.now()}.gpg`;
      
      try {
        // Just copy the encrypted file
        const content = readFileSync(walletFile);
        writeFileSync(outputPath, content, { mode: 0o600 });
        
        print.success(`Backup saved to: ${outputPath}`);
        print.info('This file is GPG encrypted. Keep your password safe!');
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'delete': {
      if (!hasEncryptedWallet(flags)) {
        print.info('No wallet file to delete');
        return;
      }
      
      const confirm = await promptYesNo('Are you sure you want to delete the local wallet?', false);
      if (!confirm) {
        print.info('Aborted');
        return;
      }
      
      try {
        unlinkSync(walletFile);
        
        // Clear from config
        delete config.walletFile;
        saveConfig(config);
        
        print.success('Wallet file deleted');
        print.warn('Your wallet is still registered on the server. Keep your seed phrase safe!');
      } catch (error) {
        print.error(error.message);
      }
      break;
    }

    default:
      print.error(`Unknown wallet command: ${subcommand}`);
      print.info('Available: create, import, unlock, info, addresses, derive, derive-missing, balance, send, history, backup, delete');
      process.exit(1);
  }
}

/**
 * Swap commands
 */
async function handleSwap(subcommand, args, flags) {
  const baseUrl = getBaseUrl();
  const config = loadConfig();
  const swap = new SwapClient({ baseUrl, walletId: config.walletId });
  
  switch (subcommand) {
    case 'coins': {
      const result = await swap.getSwapCoins({ search: flags.search });
      
      if (flags.json) {
        print.json(result);
      } else {
        print.info(`Supported coins (${result.count}):`);
        for (const coin of result.coins) {
          console.log(`  ${colors.bright}${coin.symbol}${colors.reset} - ${coin.name} (${coin.network})`);
        }
      }
      break;
    }
    
    case 'quote': {
      const from = (flags.from || '').toUpperCase();
      const to = (flags.to || '').toUpperCase();
      const amount = flags.amount;
      
      if (!from || !to || !amount) {
        print.error('Required: --from, --to, --amount');
        print.info('Example: coinpay swap quote --from BTC --to ETH --amount 0.1');
        return;
      }
      
      try {
        const result = await swap.getSwapQuote(from, to, amount);
        
        if (flags.json) {
          print.json(result);
        } else {
          const q = result.quote;
          print.success('Swap Quote:');
          console.log(`  ${colors.bright}${q.from}${colors.reset} → ${colors.bright}${q.to}${colors.reset}`);
          console.log(`  You send: ${colors.yellow}${q.depositAmount} ${q.from}${colors.reset}`);
          console.log(`  You receive: ${colors.green}~${q.settleAmount} ${q.to}${colors.reset}`);
          console.log(`  Rate: 1 ${q.from} = ${q.rate} ${q.to}`);
          console.log(`  Min amount: ${q.minAmount} ${q.from}`);
        }
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'create': {
      const from = (flags.from || '').toUpperCase();
      const to = (flags.to || '').toUpperCase();
      const amount = flags.amount;
      const settleAddress = flags.settle;
      const refundAddress = flags.refund;
      
      if (!from || !to || !amount) {
        print.error('Required: --from, --to, --amount');
        print.info('Example: coinpay swap create --from BTC --to ETH --amount 0.1 --settle 0x...');
        return;
      }
      
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      if (!settleAddress) {
        print.error('Required: --settle <address>');
        return;
      }
      
      print.info(`Creating swap: ${amount} ${from} → ${to}`);
      
      try {
        const result = await swap.createSwap({
          from,
          to,
          amount,
          settleAddress,
          refundAddress,
        });
        
        if (flags.json) {
          print.json(result);
        } else {
          const s = result.swap;
          print.success('Swap created!');
          console.log(`\n  ${colors.bright}Swap ID:${colors.reset} ${s.id}`);
          console.log(`  ${colors.bright}Status:${colors.reset} ${s.status}`);
          console.log(`\n  ${colors.yellow}⚠️  Send exactly ${s.depositAmount} ${from} to:${colors.reset}`);
          console.log(`  ${colors.bright}${s.depositAddress}${colors.reset}\n`);
        }
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'status': {
      const swapId = args[0] || flags.id;
      
      if (!swapId) {
        print.error('Swap ID required');
        print.info('Usage: coinpay swap status <swap-id>');
        return;
      }
      
      try {
        const result = await swap.getSwapStatus(swapId);
        
        if (flags.json) {
          print.json(result);
        } else {
          const s = result.swap;
          const statusColor = s.status === 'settled' ? colors.green : 
                             s.status === 'failed' ? colors.red : colors.yellow;
          
          print.info(`Swap ${s.id}:`);
          console.log(`  Status: ${statusColor}${s.status}${colors.reset}`);
          console.log(`  ${s.depositCoin || s.from} → ${s.settleCoin || s.to}`);
          console.log(`  Deposit: ${s.depositAmount}`);
          if (s.settleAmount) {
            console.log(`  Settled: ${s.settleAmount}`);
          }
        }
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'history': {
      const limit = parseInt(flags.limit || '20', 10);
      
      if (!config.walletId) {
        print.error('No wallet configured. Run: coinpay wallet create');
        return;
      }
      
      try {
        const result = await swap.getSwapHistory(config.walletId, {
          status: flags.status,
          limit,
        });
        
        if (flags.json) {
          print.json(result);
        } else {
          print.info(`Swap history (${result.pagination?.total || 0} total):`);
          
          if (!result.swaps || result.swaps.length === 0) {
            console.log('  No swaps found.');
          } else {
            for (const s of result.swaps) {
              const statusColor = s.status === 'settled' ? colors.green : 
                                 s.status === 'failed' ? colors.red : colors.yellow;
              console.log(`  ${s.id} | ${s.from_coin} → ${s.to_coin} | ${statusColor}${s.status}${colors.reset}`);
            }
          }
        }
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    default:
      print.error(`Unknown swap command: ${subcommand}`);
      print.info('Available: coins, quote, create, status, history');
      process.exit(1);
  }
}

/**
 * Escrow commands
 */
async function handleEscrow(subcommand, args, flags) {
  const client = createClient();

  switch (subcommand) {
    case 'create': {
      const chain = flags.chain || flags.blockchain;
      const amount = flags.amount ? parseFloat(flags.amount) : undefined;
      const amountFiat = flags['amount-fiat'] ? parseFloat(flags['amount-fiat']) : undefined;
      const fiatCurrency = flags.fiat;
      const depositor = flags.depositor || flags['depositor-address'];
      const beneficiary = flags.beneficiary || flags['beneficiary-address'];

      if (!chain || (!amount && !amountFiat) || !depositor || !beneficiary) {
        print.error('Required: --chain, --amount (or --amount-fiat --fiat), --depositor, --beneficiary');
        process.exit(1);
      }

      if (amountFiat && !fiatCurrency) {
        print.error('--fiat is required when using --amount-fiat');
        process.exit(1);
      }

      // Show conversion if using fiat
      let finalAmount = amount;
      if (amountFiat && fiatCurrency) {
        print.info(`Converting ${fiatCurrency} ${amountFiat.toFixed(2)} to ${chain}...`);
        const conversion = await client.convertFiatToCrypto(amountFiat, fiatCurrency, chain);
        finalAmount = conversion.cryptoAmount;
        print.success(`Converting ${fiatCurrency} ${amountFiat.toFixed(2)} → ${finalAmount.toFixed(6)} ${chain} (rate: 1 ${chain} = ${fiatCurrency} ${conversion.rate.toFixed(2)})`);
      }

      print.info(`Creating escrow: ${finalAmount} ${chain}`);

      const escrow = await client.createEscrow({
        chain,
        amount: finalAmount,
        depositorAddress: depositor,
        beneficiaryAddress: beneficiary,
        metadata: flags.metadata ? JSON.parse(flags.metadata) : undefined,
        expiresInHours: flags['expires-in'] ? parseFloat(flags['expires-in']) : undefined,
      });

      print.success(`Escrow created: ${escrow.id}`);
      print.info(`  Deposit to: ${escrow.escrowAddress}`);
      print.info(`  Status: ${escrow.status}`);
      print.warn(`  Release Token: ${escrow.releaseToken}`);
      print.warn(`  Beneficiary Token: ${escrow.beneficiaryToken}`);
      print.warn('  ⚠️  Save these tokens!');
      print.info(`  Manage: coinpay escrow auth ${escrow.id} --token <token>`);

      if (flags.json) print.json(escrow);
      break;
    }

    case 'get': {
      const id = args[0];
      if (!id) { print.error('Escrow ID required'); process.exit(1); }

      const escrow = await client.getEscrow(id);
      print.success(`Escrow ${escrow.id}`);
      print.info(`  Status: ${escrow.status}`);
      print.info(`  Chain: ${escrow.chain}`);
      print.info(`  Amount: ${escrow.amount}`);

      if (flags.json) print.json(escrow);
      break;
    }

    case 'list': {
      const result = await client.listEscrows({
        status: flags.status,
        limit: flags.limit ? parseInt(flags.limit) : 20,
      });

      print.info(`Escrows (${result.total} total):`);
      for (const e of result.escrows) {
        console.log(`  ${e.id} | ${e.status} | ${e.amount} ${e.chain}`);
      }

      if (flags.json) print.json(result);
      break;
    }

    case 'release': {
      const id = args[0];
      const token = flags.token;
      if (!id || !token) { print.error('Required: <id> --token <token>'); process.exit(1); }

      const escrow = await client.releaseEscrow(id, token);
      print.success(`Escrow ${id} released`);
      break;
    }

    case 'refund': {
      const id = args[0];
      const token = flags.token;
      if (!id || !token) { print.error('Required: <id> --token <token>'); process.exit(1); }

      const escrow = await client.refundEscrow(id, token);
      print.success(`Escrow ${id} refunded`);
      break;
    }

    case 'dispute': {
      const id = args[0];
      const token = flags.token;
      const reason = flags.reason;
      if (!id || !token || !reason) {
        print.error('Required: <id> --token <token> --reason "description"');
        process.exit(1);
      }

      const escrow = await client.disputeEscrow(id, token, reason);
      print.success(`Escrow ${id} disputed`);
      break;
    }

    case 'events': {
      const id = args[0];
      if (!id) { print.error('Escrow ID required'); process.exit(1); }

      const events = await client.getEscrowEvents(id);
      print.info(`Events for escrow ${id}:`);
      for (const e of events) {
        console.log(`  ${e.createdAt} | ${e.eventType}`);
      }

      if (flags.json) print.json(events);
      break;
    }

    case 'auth': {
      const id = args[0];
      const token = flags.token;
      if (!id || !token) { 
        print.error('Required: <id> --token <token>'); 
        process.exit(1); 
      }

      const auth = await client.authenticateEscrow(id, token);
      print.success(`Authenticated as: ${auth.role}`);
      print.info(`Escrow Details:`);
      print.info(`  ID: ${auth.escrow.id}`);
      print.info(`  Status: ${auth.escrow.status}`);
      print.info(`  Chain: ${auth.escrow.chain}`);
      print.info(`  Amount: ${auth.escrow.amount}`);
      print.info(`  Depositor: ${auth.escrow.depositorAddress}`);
      print.info(`  Beneficiary: ${auth.escrow.beneficiaryAddress}`);
      
      // Show available actions based on role and status
      if (auth.escrow.status === 'funded') {
        if (auth.role === 'depositor') {
          print.info(`Available actions: release, refund, dispute`);
        } else if (auth.role === 'beneficiary') {
          print.info(`Available actions: dispute`);
        }
      } else if (auth.escrow.status === 'pending') {
        print.info(`Waiting for deposit to: ${auth.escrow.escrowAddress}`);
      }

      if (flags.json) print.json(auth);
      break;
    }

    case 'series': {
      const seriesCmd = args[0];
      const seriesId = args[1];

      switch (seriesCmd) {
        case 'create': {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          const ask = (q) => new Promise((r) => rl.question(q, r));

          try {
            const businessId = flags['business-id'] || await ask('Business ID: ');
            const paymentMethod = flags['payment-method'] || await ask('Payment method (crypto/card): ');
            const amount = flags.amount || await ask('Amount (cents for card, satoshis-equiv for crypto): ');
            const currency = flags.currency || await ask('Currency [USD]: ') || 'USD';
            const interval = flags.interval || await ask('Interval (weekly/biweekly/monthly): ');
            const maxPeriods = flags['max-periods'] || await ask('Max periods (blank=infinite): ') || undefined;
            const customerEmail = flags.email || await ask('Customer email (optional): ') || undefined;
            const description = flags.description || await ask('Description (optional): ') || undefined;

            const params = {
              business_id: businessId,
              payment_method: paymentMethod,
              amount: parseInt(amount),
              currency,
              interval,
              max_periods: maxPeriods ? parseInt(maxPeriods) : undefined,
              customer_email: customerEmail,
              description,
            };

            if (paymentMethod === 'crypto') {
              params.coin = flags.coin || await ask('Coin (BTC/ETH/SOL/etc): ');
              params.beneficiary_address = flags.beneficiary || await ask('Beneficiary address: ');
              params.depositor_address = flags.depositor || await ask('Depositor address: ');
            } else {
              params.stripe_account_id = flags['stripe-account'] || await ask('Stripe account ID: ');
            }

            rl.close();

            const series = await client.createEscrowSeries(params);
            print.success(`Escrow series created: ${series.id}`);
            print.info(`  Status: ${series.status}`);
            print.info(`  Interval: ${series.interval}`);
            print.info(`  Amount: ${series.amount} ${series.currency}`);
            if (flags.json) print.json(series);
          } catch (e) {
            rl.close();
            throw e;
          }
          break;
        }

        case 'list': {
          const businessId = flags['business-id'];
          if (!businessId) { print.error('--business-id required'); process.exit(1); }
          const result = await client.listEscrowSeries(businessId, flags.status);
          print.info(`Series (${result.series.length}):`);
          for (const s of result.series) {
            console.log(`  ${s.id} | ${s.status} | ${s.payment_method} | ${s.interval} | ${s.amount} ${s.currency}`);
          }
          if (flags.json) print.json(result);
          break;
        }

        case 'get': {
          if (!seriesId) { print.error('Series ID required'); process.exit(1); }
          const result = await client.getEscrowSeries(seriesId);
          print.success(`Series ${result.series.id}`);
          print.info(`  Status: ${result.series.status}`);
          print.info(`  Method: ${result.series.payment_method}`);
          print.info(`  Amount: ${result.series.amount} ${result.series.currency}`);
          print.info(`  Interval: ${result.series.interval}`);
          print.info(`  Periods: ${result.series.periods_completed}${result.series.max_periods ? '/' + result.series.max_periods : ''}`);
          print.info(`  Next charge: ${result.series.next_charge_at}`);
          print.info(`  Crypto escrows: ${result.escrows.crypto.length}`);
          print.info(`  Stripe escrows: ${result.escrows.stripe.length}`);
          if (flags.json) print.json(result);
          break;
        }

        case 'pause': {
          if (!seriesId) { print.error('Series ID required'); process.exit(1); }
          await client.updateEscrowSeries(seriesId, { status: 'paused' });
          print.success(`Series ${seriesId} paused`);
          break;
        }

        case 'resume': {
          if (!seriesId) { print.error('Series ID required'); process.exit(1); }
          await client.updateEscrowSeries(seriesId, { status: 'active' });
          print.success(`Series ${seriesId} resumed`);
          break;
        }

        case 'cancel': {
          if (!seriesId) { print.error('Series ID required'); process.exit(1); }
          await client.cancelEscrowSeries(seriesId);
          print.success(`Series ${seriesId} cancelled`);
          break;
        }

        default:
          print.error(`Unknown series command: ${seriesCmd}`);
          print.info('Available: create, list, get, pause, resume, cancel');
          process.exit(1);
      }
      break;
    }

    default:
      print.error(`Unknown escrow command: ${subcommand}`);
      print.info('Available: create, get, list, release, refund, dispute, events, auth, series');
      process.exit(1);
  }
}

/**
 * Auth commands
 */
async function handleAuth(subcommand, args, flags) {
  const config = loadConfig();
  
  switch (subcommand) {
    case 'register': {
      const email = flags.email;
      const password = flags.password;
      const name = flags.name;
      
      if (!email || !password) {
        print.error('Required: --email <email> --password <password>');
        print.info('Example: coinpay auth register --email user@example.com --password mysecret --name "My Company"');
        return;
      }
      
      try {
        const client = createUnauthenticatedClient();
        const { registerMerchant } = await import('../src/auth.js');
        const result = await registerMerchant(client, { email, password, name });
        
        if (result.success) {
          // Store the JWT token in config
          config.jwtToken = result.token;
          saveConfig(config);
          
          print.success('Registration successful!');
          print.info(`Merchant ID: ${result.merchant.id}`);
          print.info(`Email: ${result.merchant.email}`);
          if (result.merchant.name) {
            print.info(`Name: ${result.merchant.name}`);
          }
          print.success('JWT token saved to config');
        } else {
          print.error(result.error || 'Registration failed');
        }
        
        if (flags.json) {
          print.json(result);
        }
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'login': {
      const email = flags.email;
      const password = flags.password;

      // `auth login` is the documented way in; it is the same OAuth 2.1 sign-in
      // as `coinpay login`. Only an explicit --email/--password takes the old path.
      if (email === undefined && password === undefined) {
        await handleLogin(flags);
        return;
      }
      print.warn('Password sign-in (--email/--password) is deprecated; use `coinpay login` (OAuth 2.1) or `coinpay login --device`.');
      if (!email || !password || email === true || password === true) {
        print.error('Required: --email <email> --password <password>');
        print.info('Or sign in without a password: coinpay auth login');
        process.exit(1);
      }

      try {
        const client = createUnauthenticatedClient();
        const { loginMerchant } = await import('../src/auth.js');
        const result = await loginMerchant(client, { email, password });
        
        if (result.success) {
          // Store the JWT token in config
          config.jwtToken = result.token;
          saveConfig(config);
          
          print.success('Login successful!');
          print.info(`Merchant ID: ${result.merchant.id}`);
          print.info(`Email: ${result.merchant.email}`);
          if (result.merchant.name) {
            print.info(`Name: ${result.merchant.name}`);
          }
          print.success('JWT token saved to config');
        } else {
          print.error(result.error || 'Login failed');
        }
        
        if (flags.json) {
          print.json(result);
        }
      } catch (error) {
        print.error(error.message);
      }
      break;
    }
    
    case 'me': {
      try {
        // Check if we have a JWT token
        const jwtToken = config.jwtToken;
        if (!jwtToken) {
          print.error('Not authenticated. Run: coinpay auth login');
          return;
        }
        
        // Create client with JWT token instead of API key
        const client = new CoinPayClient({ apiKey: jwtToken, baseUrl: getBaseUrl() });
        const { getMe } = await import('../src/auth.js');
        const result = await getMe(client);
        const me = result?.merchant || result;

        print.success('Current merchant:');
        print.info(`ID: ${me.id}`);
        print.info(`Email: ${me.email}`);
        if (me.name) {
          print.info(`Name: ${me.name}`);
        }
        if (me.created_at) print.info(`Created: ${me.created_at}`);

        if (flags.json) {
          print.json(me);
        }
      } catch (error) {
        if (error.message.includes('401') || error.message.includes('403')) {
          print.error('Authentication failed. Please run: coinpay auth login');
        } else {
          print.error(error.message);
        }
      }
      break;
    }
    
    default:
      print.error(`Unknown auth command: ${subcommand}`);
      print.info('Available: register, login, me');
      process.exit(1);
  }
}

/**
 * Reputation commands
 */
async function handleReputation(subcommand, args, flags) {
  switch (subcommand) {
    case 'submit': {
      const receiptArg = flags.receipt;
      if (!receiptArg) {
        print.error('Required: --receipt <json-file-or-inline-json>');
        print.info('Example: coinpay reputation submit --receipt receipt.json');
        print.info('Example: coinpay reputation submit --receipt \'{"receipt_id":"..."}\'');
        return;
      }

      let receipt;
      try {
        if (existsSync(receiptArg)) {
          receipt = JSON.parse(readFileSync(receiptArg, 'utf-8'));
        } else {
          receipt = JSON.parse(receiptArg);
        }
      } catch {
        print.error('Could not parse receipt JSON. Provide a valid JSON file path or inline JSON.');
        return;
      }

      const client = createClient();
      const { submitReceipt } = await import('../src/reputation.js');
      const result = await submitReceipt(client, receipt);

      if (result.success) {
        print.success('Receipt submitted');
      } else {
        print.error(result.error || 'Submission failed');
      }

      if (flags.json) print.json(result);
      else if (result.receipt) print.json(result.receipt);
      break;
    }

    case 'query': {
      const agentDid = args[0];
      if (!agentDid) {
        print.error('Agent DID required');
        print.info('Usage: coinpay reputation query <agent-did> [--window 30d|90d|all]');
        return;
      }

      const client = createClient();
      const { getReputation } = await import('../src/reputation.js');
      const result = await getReputation(client, agentDid);

      if (flags.json) {
        print.json(result);
      } else if (result.success && result.reputation) {
        const rep = result.reputation;
        const windowKey = flags.window === '90d' ? 'last_90_days'
          : flags.window === 'all' ? 'all_time'
          : 'last_30_days';
        const label = flags.window || '30d';
        const w = rep.windows[windowKey];

        print.info(`Reputation for ${rep.agent_did} (${label}):`);
        console.log(`  Tasks: ${w.task_count}`);
        console.log(`  Accepted: ${w.accepted_count} (${(w.accepted_rate * 100).toFixed(1)}%)`);
        console.log(`  Disputed: ${w.disputed_count} (${(w.dispute_rate * 100).toFixed(1)}%)`);
        console.log(`  Volume: ${w.total_volume.toFixed(2)}`);
        console.log(`  Avg Value: ${w.avg_task_value.toFixed(2)}`);
        console.log(`  Unique Buyers: ${w.unique_buyers}`);

        if (rep.anti_gaming.flagged) {
          print.warn(`Anti-gaming flags: ${rep.anti_gaming.flags.join(', ')}`);
        }
      } else {
        print.json(result);
      }
      break;
    }

    case 'credential': {
      const credentialId = args[0];
      if (!credentialId) {
        print.error('Credential ID required');
        print.info('Usage: coinpay reputation credential <credential-id>');
        return;
      }

      const client = createClient();
      const { getCredential } = await import('../src/reputation.js');
      const result = await getCredential(client, credentialId);

      if (result.success && result.credential) {
        print.success(`Credential ${result.credential.id}`);
        console.log(`  Agent: ${result.credential.agent_did}`);
        console.log(`  Type: ${result.credential.credential_type}`);
        console.log(`  Issued: ${result.credential.issued_at}`);
        console.log(`  Revoked: ${result.credential.revoked ? 'YES' : 'no'}`);
      }

      if (flags.json) print.json(result);
      break;
    }

    case 'verify': {
      const credentialId = args[0];
      if (!credentialId) {
        print.error('Credential ID required');
        print.info('Usage: coinpay reputation verify <credential-id>');
        return;
      }

      const client = createClient();
      const { verifyCredential } = await import('../src/reputation.js');
      const result = await verifyCredential(client, { credential_id: credentialId });

      if (result.valid) {
        print.success('Credential is valid');
      } else {
        print.error(`Credential invalid: ${result.reason}`);
      }

      if (flags.json) print.json(result);
      break;
    }

    case 'revocations': {
      const client = createClient();
      const { getRevocationList } = await import('../src/reputation.js');
      const result = await getRevocationList(client);

      if (flags.json) {
        print.json(result);
      } else {
        const revocations = result.revocations || [];
        print.info(`Revoked credentials: ${revocations.length}`);
        for (const r of revocations) {
          console.log(`  ${r.credential_id} — ${r.reason || 'no reason'} (${r.revoked_at})`);
        }
      }
      break;
    }

    case 'did': {
      const didSubcommand = args[0];
      const client = createClient();

      if (didSubcommand === 'claim') {
        const { claimDid, getMyDid } = await import('../src/reputation.js');

        // Idempotent: a merchant can only hold one principal DID, so if one
        // already exists just show it (exit 0) instead of erroring with
        // "already has a principal DID". This lets automated setup (e.g.
        // c0mpute worker onboarding) call `did claim` unconditionally.
        let existing = null;
        try {
          existing = await getMyDid(client);
        } catch {
          existing = null; // no DID yet — fall through to claim
        }

        const result = existing?.did ? existing : await claimDid(client);

        if (result.did) {
          print.success(`${existing?.did ? 'DID ready' : 'DID claimed'}: ${result.did}`);
          console.log(`  Public Key: ${result.public_key}`);
          console.log(`  Verified: ${result.verified}`);
        } else {
          print.error(result.error || 'Failed to claim DID');
          process.exitCode = 1;
        }

        if (flags.json) print.json(result);
      } else if (didSubcommand === 'link') {
        const didValue = flags.did;
        const publicKey = flags['public-key'];
        const signature = flags.signature;

        if (!didValue || !publicKey || !signature) {
          print.error('Required: --did <did> --public-key <key> --signature <sig>');
          print.info('Usage: coinpay reputation did link --did <did> --public-key <key> --signature <sig>');
          break;
        }

        const { linkDid } = await import('../src/reputation.js');
        const result = await linkDid(client, { did: didValue, publicKey, signature });

        if (result.did) {
          print.success(`DID linked: ${result.did}`);
          console.log(`  Verified: ${result.verified}`);
        } else {
          print.error(result.error || 'Failed to link DID');
        }

        if (flags.json) print.json(result);
      } else if (didSubcommand === 'me') {
        // Show current DID
        const { getMyDid } = await import('../src/reputation.js');
        const result = await getMyDid(client);

        if (result.did) {
          print.success(`Your DID: ${result.did}`);
          console.log(`  Public Key: ${result.public_key}`);
          console.log(`  Verified: ${result.verified}`);
          console.log(`  Created: ${result.created_at}`);
        } else {
          print.info('No DID found. Run: coinpay reputation did claim');
        }

        if (flags.json) print.json(result);
      } else if (didSubcommand === 'setup') {
        // Ensure the merchant has a payable DID, hands-free: use the existing
        // one if there is one, otherwise create it automatically. No prompts —
        // worker onboarding (c0mpute worker register) must never block.
        const { getMyDid, claimDid } = await import('../src/reputation.js');

        let existing = null;
        try {
          existing = await getMyDid(client);
        } catch {
          existing = null; // none yet — create below
        }

        const result = existing?.did ? existing : await claimDid(client);

        if (result.did) {
          print.success(`${existing?.did ? 'Using existing DID' : 'Created DID'}: ${result.did}`);
          console.log(`  Public Key: ${result.public_key}`);
          console.log(`  Verified: ${result.verified}`);
        } else {
          print.error(result.error || 'Failed to set up DID');
          process.exitCode = 1;
        }

        if (flags.json) print.json(result);
      } else {
        // Default: show current DID
        const { getMyDid } = await import('../src/reputation.js');
        const result = await getMyDid(client);

        if (result.did) {
          print.success(`Your DID: ${result.did}`);
          console.log(`  Public Key: ${result.public_key}`);
          console.log(`  Verified: ${result.verified}`);
          console.log(`  Created: ${result.created_at}`);
        } else {
          print.info('No DID found. Run: coinpay reputation did claim');
        }

        if (flags.json) print.json(result);
      }
      break;
    }

    case 'credentials': {
      const did = args[0];
      if (!did) {
        // Try to get own DID
        const { getMyDid } = await import('../src/reputation.js');
        const myDid = await getMyDid(client);
        if (!myDid?.did) {
          print.error('Usage: coinpay reputation credentials <did>');
          print.info('Or claim a DID first: coinpay reputation did claim');
          process.exit(1);
        }
        const { getCredentials } = await import('../src/reputation.js');
        const result = await getCredentials(client, myDid.did);
        if (result.credentials && result.credentials.length > 0) {
          print.success(`${result.credentials.length} credential(s) for ${myDid.did}:`);
          for (const cred of result.credentials) {
            print.info(`  ${cred.id} | ${cred.credential_type} | ${cred.revoked ? '❌ Revoked' : '✅ Active'} | ${new Date(cred.issued_at).toLocaleDateString()}`);
          }
        } else {
          print.info('No credentials found. Complete escrow transactions to earn credentials.');
        }
        if (flags.json) print.json(result);
      } else {
        const { getCredentials } = await import('../src/reputation.js');
        const result = await getCredentials(client, did);
        if (result.credentials && result.credentials.length > 0) {
          print.success(`${result.credentials.length} credential(s) for ${did}:`);
          for (const cred of result.credentials) {
            print.info(`  ${cred.id} | ${cred.credential_type} | ${cred.revoked ? '❌ Revoked' : '✅ Active'} | ${new Date(cred.issued_at).toLocaleDateString()}`);
          }
        } else {
          print.info('No credentials found for this DID.');
        }
        if (flags.json) print.json(result);
      }
      break;
    }

    case 'receipts': {
      const did = args[0];
      if (!did) {
        const { getMyDid } = await import('../src/reputation.js');
        const myDid = await getMyDid(client);
        if (!myDid?.did) {
          print.error('Usage: coinpay reputation receipts <did>');
          print.info('Or claim a DID first: coinpay reputation did claim');
          process.exit(1);
        }
        const { getReceipts } = await import('../src/reputation.js');
        const result = await getReceipts(client, myDid.did);
        if (result.receipts && result.receipts.length > 0) {
          print.success(`${result.receipts.length} receipt(s) for ${myDid.did}:`);
          for (const r of result.receipts) {
            print.info(`  ${r.receipt_id} | ${r.outcome} | $${r.amount || 0} ${r.currency || ''} | ${new Date(r.created_at).toLocaleDateString()}`);
          }
        } else {
          print.info('No receipts found. Complete escrow transactions to generate receipts.');
        }
        if (flags.json) print.json(result);
      } else {
        const { getReceipts } = await import('../src/reputation.js');
        const result = await getReceipts(client, did);
        if (result.receipts && result.receipts.length > 0) {
          print.success(`${result.receipts.length} receipt(s) for ${did}:`);
          for (const r of result.receipts) {
            print.info(`  ${r.receipt_id} | ${r.outcome} | $${r.amount || 0} ${r.currency || ''} | ${new Date(r.created_at).toLocaleDateString()}`);
          }
        } else {
          print.info('No receipts found for this DID.');
        }
        if (flags.json) print.json(result);
      }
      break;
    }

    case 'issuer': {
      const issuerSubcommand = args[0];
      const client = createClient();

      switch (issuerSubcommand) {
        case 'register': {
          const name = flags.name;
          const domain = flags.domain;
          if (!name || !domain) {
            print.error('Required: --name <name> --domain <domain>');
            return;
          }
          const { registerPlatformIssuer } = await import('../src/reputation.js');
          const result = await registerPlatformIssuer(client, { name, domain, did: flags.did });

          if (result.success) {
            print.success(`Issuer registered: ${result.issuer.name}`);
            print.info(`  ID: ${result.issuer.id}`);
            print.info(`  DID: ${result.issuer.did}`);
            print.info(`  Domain: ${result.issuer.domain}`);
            console.log(`\n  ${colors.bright}${colors.yellow}⚠️  API Key (shown only once):${colors.reset}`);
            console.log(`  ${colors.yellow}${result.api_key}${colors.reset}\n`);
          } else {
            print.error(result.error || 'Registration failed');
          }
          if (flags.json) print.json(result);
          break;
        }

        case 'list': {
          const { listPlatformIssuers } = await import('../src/reputation.js');
          const result = await listPlatformIssuers(client);

          if (result.success) {
            print.info(`Platform issuers (${result.issuers.length}):`);
            for (const iss of result.issuers) {
              const status = iss.active ? `${colors.green}active${colors.reset}` : `${colors.red}inactive${colors.reset}`;
              console.log(`  ${iss.id} | ${iss.name} | ${iss.domain} | ${status} | key: ${iss.api_key || 'none'}`);
            }
          } else {
            print.error(result.error || 'Failed to list issuers');
          }
          if (flags.json) print.json(result);
          break;
        }

        case 'rotate': {
          const id = flags.id || args[1];
          if (!id) {
            print.error('Required: --id <issuer-id>');
            return;
          }
          const { rotatePlatformApiKey } = await import('../src/reputation.js');
          const result = await rotatePlatformApiKey(client, id);

          if (result.success) {
            print.success(`API key rotated for: ${result.issuer.name}`);
            console.log(`\n  ${colors.bright}${colors.yellow}⚠️  New API Key (shown only once):${colors.reset}`);
            console.log(`  ${colors.yellow}${result.api_key}${colors.reset}\n`);
          } else {
            print.error(result.error || 'Rotation failed');
          }
          if (flags.json) print.json(result);
          break;
        }

        case 'deactivate': {
          const id = flags.id || args[1];
          if (!id) {
            print.error('Required: --id <issuer-id>');
            return;
          }
          const { deactivatePlatformIssuer } = await import('../src/reputation.js');
          const result = await deactivatePlatformIssuer(client, id);

          if (result.success) {
            print.success(`Issuer deactivated: ${result.issuer.name}`);
          } else {
            print.error(result.error || 'Deactivation failed');
          }
          if (flags.json) print.json(result);
          break;
        }

        default:
          print.error(`Unknown issuer command: ${issuerSubcommand}`);
          print.info('Available: register, list, rotate, deactivate');
          process.exit(1);
      }
      break;
    }

    case 'badge': {
      const did = args[0];
      if (!did) {
        const { getMyDid } = await import('../src/reputation.js');
        const myDid = await getMyDid(client);
        if (!myDid?.did) {
          print.error('Usage: coinpay reputation badge <did>');
          process.exit(1);
        }
        const { getBadgeUrl } = await import('../src/reputation.js');
        const url = getBadgeUrl(client.baseUrl || 'https://coinpayportal.com', myDid.did);
        print.success('Badge URL:');
        print.info(`  ${url}`);
        print.info('');
        print.info('Markdown embed:');
        print.info(`  ![Reputation](${url})`);
      } else {
        const { getBadgeUrl } = await import('../src/reputation.js');
        const url = getBadgeUrl(client.baseUrl || 'https://coinpayportal.com', did);
        print.success('Badge URL:');
        print.info(`  ${url}`);
        print.info('');
        print.info('Markdown embed:');
        print.info(`  ![Reputation](${url})`);
      }
      break;
    }

    default:
      print.error(`Unknown reputation command: ${subcommand}`);
      print.info('Available: submit, query, credential, credentials, receipts, badge, verify, revocations, did');
      process.exit(1);
  }
}

/**
 * Payout commands
 */
async function handlePayout(subcommand, args, flags) {
  const client = createClient();

  switch (subcommand) {
    case 'create': {
      const amount = parsePositiveInteger(flags.amount);
      if (amount === null) {
        print.error('--amount must be a positive integer in cents (e.g., 5000 for $50.00)');
        print.info('Example: coinpay payout create --amount 5000 --description "Weekly payout"');
        process.exit(1);
      }

      const result = await client.createPayout({
        amount,
        currency: flags.currency || 'usd',
        description: flags.description,
        metadata: flags.metadata ? JSON.parse(flags.metadata) : undefined,
      });

      print.success('Payout created');
      print.json(result);
      break;
    }

    case 'list': {
      const result = await client.listPayouts({
        status: flags.status,
        dateFrom: flags['date-from'] || flags.dateFrom,
        dateTo: flags['date-to'] || flags.dateTo,
        limit: flags.limit ? parseInt(flags.limit) : undefined,
        offset: flags.offset ? parseInt(flags.offset) : undefined,
      });

      if (result.payouts && result.payouts.length > 0) {
        console.log(`\n${colors.bright}Payouts${colors.reset} (${result.pagination?.total || result.payouts.length} total)\n`);
        for (const p of result.payouts) {
          const statusColor = p.status === 'paid' ? colors.green : p.status === 'failed' ? colors.red : colors.yellow;
          console.log(`  ${p.id}  ${statusColor}${p.status}${colors.reset}  $${p.amount_usd || ((p.amount_cents || 0) / 100).toFixed(2)}  ${new Date(p.created_at).toLocaleDateString()}`);
        }
        console.log();
      } else {
        print.info('No payouts found');
      }
      break;
    }

    case 'get': {
      const id = args[0];
      if (!id) {
        print.error('Usage: coinpay payout get <id>');
        process.exit(1);
      }

      const result = await client.getPayout(id);
      print.json(result);
      break;
    }

    default:
      print.error(`Unknown payout command: ${subcommand}`);
      print.info('Available: create, list, get');
      process.exit(1);
  }
}

/**
 * Card (Stripe) commands
 */
async function handleCard(subcommand, args, flags) {
  const client = createClient();

  switch (subcommand) {
    case 'create': {
      const { 'business-id': businessId, amount, currency = 'usd', description } = flags;
      const escrowMode = flags['escrow'] === true || flags['escrow-mode'] === true;

      if (!businessId || !amount) {
        print.error('Required: --business-id, --amount (in cents)');
        print.info('Example: coinpay card create --business-id biz_123 --amount 5000 --description "Order #123"');
        return;
      }

      const payment = await client.createCardPayment({
        businessId,
        amount: parseInt(amount, 10),
        currency,
        description,
        metadata: flags.metadata ? JSON.parse(flags.metadata) : undefined,
        successUrl: flags['success-url'],
        cancelUrl: flags['cancel-url'],
        escrowMode,
      });

      print.success('Card payment created');
      if (payment.checkout_url) {
        print.info(`Checkout URL: ${payment.checkout_url}`);
      }
      if (payment.checkout_session_id) {
        print.info(`Session ID: ${payment.checkout_session_id}`);
      }
      if (flags.json) print.json(payment);
      break;
    }

    case 'get': {
      const id = args[0];
      if (!id) {
        print.error('Payment ID required');
        print.info('Usage: coinpay card get <id>');
        return;
      }

      // Card payments use Stripe account status endpoint for now
      // or we can query the stripe_transactions table via the API
      const result = await client.request(`/stripe/payments/${id}`);
      print.json(result);
      break;
    }

    case 'list': {
      const { 'business-id': businessId, status, limit } = flags;

      if (!businessId) {
        print.error('Required: --business-id');
        return;
      }

      const params = new URLSearchParams({ businessId });
      if (status) params.append('status', status);
      if (limit) params.append('limit', limit);

      const result = await client.request(`/stripe/payments?${params.toString()}`);
      print.json(result);
      break;
    }

    case 'connect': {
      const connectSubcommand = args[0];
      const merchantId = args[1];

      if (!connectSubcommand) {
        print.error('Usage: coinpay card connect <onboard|status> <merchantId>');
        return;
      }

      switch (connectSubcommand) {
        case 'onboard': {
          if (!merchantId) {
            print.error('Merchant ID required');
            print.info('Usage: coinpay card connect onboard <merchantId> --country <ISO-2> [--email <email>]');
            print.info('Country is required on first onboarding (e.g. US, CA, GB, AU, DE) and is locked once the Stripe account is created.');
            return;
          }

          const result = await client.createStripeOnboardingLink(merchantId, {
            email: flags.email,
            country: flags.country,
          });

          print.success('Onboarding link created');
          if (result.onboarding_url) {
            print.info(`Onboarding URL: ${result.onboarding_url}`);
          }
          if (result.stripe_account_id) {
            print.info(`Stripe Account: ${result.stripe_account_id}`);
          }
          if (flags.json) print.json(result);
          break;
        }

        case 'status': {
          if (!merchantId) {
            print.error('Merchant ID required');
            print.info('Usage: coinpay card connect status <merchantId>');
            return;
          }

          const result = await client.getStripeAccountStatus(merchantId);

          print.info(`Stripe Account Status for ${merchantId}:`);
          if (result.onboarding_complete) {
            print.success('Onboarding complete — can accept card payments');
          } else {
            print.warn('Onboarding incomplete');
          }
          print.info(`  Charges enabled: ${result.charges_enabled}`);
          print.info(`  Payouts enabled: ${result.payouts_enabled}`);
          print.info(`  Details submitted: ${result.details_submitted}`);
          if (result.requirements_due?.length > 0) {
            print.info(`  Requirements due: ${result.requirements_due.join(', ')}`);
          }
          if (flags.json) print.json(result);
          break;
        }

        default:
          print.error(`Unknown connect command: ${connectSubcommand}`);
          print.info('Available: onboard, status');
          process.exit(1);
      }
      break;
    }

    case 'escrow': {
      const escrowSubcommand = args[0];
      const escrowId = args[1];

      if (!escrowSubcommand) {
        print.error('Usage: coinpay card escrow <release|refund> <id>');
        return;
      }

      switch (escrowSubcommand) {
        case 'release': {
          if (!escrowId) {
            print.error('Escrow ID required');
            print.info('Usage: coinpay card escrow release <id> [--reason "..."]');
            return;
          }

          const result = await client.releaseCardEscrow(escrowId, flags.reason);

          print.success(`Card escrow ${escrowId} released`);
          if (result.transfer_id) {
            print.info(`Transfer ID: ${result.transfer_id}`);
          }
          if (result.amount_transferred) {
            print.info(`Amount: $${(result.amount_transferred / 100).toFixed(2)}`);
          }
          if (flags.json) print.json(result);
          break;
        }

        case 'refund': {
          if (!escrowId) {
            print.error('Escrow ID required');
            print.info('Usage: coinpay card escrow refund <id> [--reason "..."] [--amount <cents>]');
            return;
          }

          const result = await client.refundCardPayment(escrowId, {
            amount: flags.amount ? parseInt(flags.amount, 10) : undefined,
            reason: flags.reason,
          });

          print.success(`Card escrow ${escrowId} refunded`);
          if (result.refund_id) {
            print.info(`Refund ID: ${result.refund_id}`);
          }
          if (result.amount_refunded) {
            print.info(`Amount refunded: $${(result.amount_refunded / 100).toFixed(2)}`);
          }
          if (flags.json) print.json(result);
          break;
        }

        default:
          print.error(`Unknown card escrow command: ${escrowSubcommand}`);
          print.info('Available: release, refund');
          process.exit(1);
      }
      break;
    }

    default:
      print.error(`Unknown card command: ${subcommand}`);
      print.info('Available: create, get, list, connect, escrow');
      process.exit(1);
  }
}

/**
 * Main entry point
 */
// Top-level commands offered by the interactive menu (shown when `coinpay` is
// run with no arguments in a TTY). Self-manage commands are intentionally omitted.
const MENU_COMMANDS = [
  ['login', 'Log in headlessly — approve in a browser on any device'],
  ['whoami', 'Show the signed-in merchant'],
  ['logout', 'Sign out on this device'],
  ['config', 'API key & endpoint (set-key, set-url, show)'],
  ['auth', 'Merchant account (register, login, me)'],
  ['finances', 'Live money dashboard (earnings, cards, bank feeds, ledger)'],
  ['payment', 'Payments (create, get, list, qr)'],
  ['invoice', 'Invoices (create, list, get, update, publish, send, delete)'],
  ['tokens', 'List checkout tokens'],
  ['business', 'Businesses (create, get, list, update)'],
  ['rates', 'Exchange rates (get, list)'],
  ['wallet', 'Local encrypted wallet (create, import, balance, send, history…)'],
  ['swap', 'Cross-chain swaps'],
  ['escrow', 'Escrow & series operations'],
  ['ln', 'Lightning wallet'],
  ['webhook', 'Webhook management'],
  ['payout', 'Payouts'],
  ['card', 'Card payments & issuing'],
  ['reputation', 'DID, credentials, receipts, issuer'],
  ['x402', 'x402 protocol operations'],
  ['oauth', 'OAuth operations'],
];

// Subcommands per command group (name → [[subcommand, description], …]).
const SUBCOMMANDS = {
  config: [['set-key', 'Set your API key'], ['set-url', 'Set custom API URL'], ['show', 'Show current configuration']],
  auth: [['register', 'Register new merchant account'], ['login', 'Login to merchant account'], ['me', 'Show current merchant info']],
  finances: [['tui', 'Live dashboard (default)'], ['summary', 'Headline numbers as text'], ['position', 'Debt vs income, credits vs debits'], ['scope', 'Set an account business or personal'], ['accounts', 'Bank & card accounts'], ['ledger', 'Bank/card transactions'], ['connections', 'Linked institutions'], ['sync', 'Pull fresh bank data'], ['report', 'Monthly/quarterly activity report'], ['backfill', 'Fetch a calendar period'], ['statements', 'Original bank statements'], ['jobs', 'Sync and report jobs'], ['ofx', 'Preview, save, undo and export statement files']],
  payment: [['create', 'Create a new payment'], ['get', 'Get payment details <id>'], ['list', 'List payments'], ['qr', 'Get payment QR code <id>']],
  invoice: [['create', 'Create a draft invoice'], ['list', 'List invoices'], ['get', 'Get invoice details <id>'], ['update', 'Update a draft invoice <id>'], ['publish', 'Publish an invoice <id>'], ['send', 'Send an invoice <id>'], ['delete', 'Delete a draft invoice <id>']],
  tokens: [['list', 'List checkout tokens']],
  business: [['create', 'Create a new business'], ['get', 'Get business details <id>'], ['list', 'List businesses'], ['update', 'Update business <id>'], ['payout-wallet', 'Payout wallet <id> [--create]']],
  vault: [['status', 'Secrets vault status'], ['init', 'Create + unlock the vault'], ['unlock', 'Unlock [--ttl hours]'], ['lock', 'Lock now']],
  rates: [['get', 'Get exchange rate <crypto>'], ['list', 'Get all exchange rates']],
  wallet: [['create', 'Create a new wallet'], ['import', 'Import wallet <mnemonic>'], ['unlock', 'Decrypt wallet and show info'], ['info', 'Show wallet info'], ['addresses', 'List all addresses'], ['derive', 'Derive new address <chain>'], ['derive-missing', 'Derive missing chains'], ['balance', 'Get balance(s) [chain]'], ['send', 'Send a transaction'], ['history', 'Transaction history'], ['backup', 'Export encrypted backup'], ['delete', 'Delete local wallet file']],
  swap: [['coins', 'List supported coins'], ['quote', 'Get swap quote'], ['create', 'Create swap transaction'], ['status', 'Check swap status <swap-id>'], ['history', 'Swap history']],
  escrow: [['create', 'Create a new escrow'], ['get', 'Get escrow status <id>'], ['list', 'List escrows'], ['release', 'Release funds <id>'], ['refund', 'Refund funds <id>'], ['dispute', 'Open a dispute <id>'], ['events', 'Get escrow audit log <id>'], ['auth', 'Authenticate with escrow token <id>'], ['series', 'Series operations']],
  ln: [['enable', 'Enable Lightning wallet'], ['address', 'Lightning address'], ['invoice', 'Create an invoice'], ['send', 'Send a payment'], ['balance', 'Lightning balance'], ['payments', 'List payments']],
  webhook: [['logs', 'Get webhook logs <business-id>'], ['test', 'Send test webhook <business-id>']],
  payout: [['create', 'Create a payout'], ['list', 'List payouts'], ['get', 'Get payout details <id>']],
  card: [['create', 'Create a card payment'], ['get', 'Get card payment status <id>'], ['list', 'List card payments'], ['connect', 'Stripe onboarding / status'], ['escrow', 'Release / refund card escrow']],
  reputation: [['submit', 'Submit a task receipt'], ['query', 'Query agent reputation <did>'], ['credential', 'Get credential details <id>'], ['credentials', 'List credentials [did]'], ['receipts', 'List task receipts [did]'], ['badge', 'Reputation badge URL [did]'], ['verify', 'Verify a credential <id>'], ['revocations', 'List revoked credentials'], ['did', 'DID claim / me'], ['issuer', 'Issuer register / list / rotate']],
  x402: [
    ['status', 'x402 status'],
    ['test', 'x402 test'],
    ['pay', 'pay for a URL, approving in your browser'],
  ],
  oauth: [['list', 'List OAuth clients'], ['create', 'Create an OAuth client'], ['get', 'Get client details <id>'], ['delete', 'Delete a client <id>']],
};

function askLine(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => { rl.close(); resolve(answer); });
  });
}

// Re-invoke this CLI as a child so the real parser/handlers run unchanged.
function runChild(argv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [process.argv[1], ...argv], { stdio: 'inherit' });
    child.on('exit', () => resolve());
    child.on('error', () => resolve());
  });
}

// An authenticated client (session token or API key) for the guided menu flows
// that need to fetch your data. Returns null if not authenticated.
function authedClientOrNull() {
  const apiKey = getApiKey() || loadConfig().jwtToken;
  return apiKey ? new CoinPayClient({ apiKey, baseUrl: getBaseUrl() }) : null;
}

function unwrapList(res) {
  const list = res?.data ?? res?.businesses ?? res?.payments ?? res;
  return Array.isArray(list) ? list : [];
}

// Fetch the merchant's businesses and let them pick one; returns a business id.
async function pickBusiness(io) {
  const client = authedClientOrNull();
  if (!client) { print.error('Not signed in — run `coinpay login` first.'); return null; }
  let list;
  try { list = unwrapList(await client.listBusinesses()); }
  catch (e) { print.error('Could not fetch businesses: ' + e.message); return null; }
  if (!list.length) { print.info('No businesses yet — create one first (business → create).'); return null; }
  if (list.length === 1) return list[0].id; // only one — no need to ask
  return io.select({
    message: 'Which business?',
    choices: list.map((b) => ({ name: `${b.name || b.id}  ${colors.reset}(${b.id})`, value: b.id })),
    pageSize: 15,
  });
}

// Fetch payments for a business and let them pick one; returns a payment id.
async function pickPayment(io, businessId) {
  const client = authedClientOrNull();
  if (!client) return null;
  let list;
  try { list = unwrapList(await client.listPayments({ businessId })); }
  catch (e) { print.error('Could not fetch payments: ' + e.message); return null; }
  if (!list.length) { print.info('No payments for that business yet.'); return null; }
  return io.select({
    message: 'Which payment?',
    choices: list.map((p) => ({
      name: `${p.id}  ${[p.amount, p.currency, p.status].filter(Boolean).join(' ')}`.trim(),
      value: p.id,
    })),
    pageSize: 15,
  });
}

// Guided interactive flows keyed by "command subcommand": fetch your data + ask
// for inputs, then return the argv to run (or null to abort). Used by the menu.
const GUIDED = {
  'business get': async (io) => {
    const id = await pickBusiness(io);
    return id ? ['business', 'get', id] : null;
  },
  'business update': async (io) => {
    const id = await pickBusiness(io);
    if (!id) return null;
    const name = (await io.input({ message: 'New name (blank to keep):' })).trim();
    const url = (await io.input({ message: 'New webhook URL (blank to keep):' })).trim();
    const argv = ['business', 'update', id];
    if (name) argv.push('--name', name);
    if (url) argv.push('--webhook-url', url);
    if (argv.length === 3) { print.info('Nothing to update.'); return null; }
    return argv;
  },
  'business create': async (io) => {
    const name = (await io.input({ message: 'Business name:' })).trim();
    if (!name) { print.error('Name is required.'); return null; }
    const url = (await io.input({ message: 'Webhook URL (optional):' })).trim();
    const argv = ['business', 'create', '--name', name];
    if (url) argv.push('--webhook-url', url);
    return argv;
  },
  'payment create': async (io) => {
    const businessId = await pickBusiness(io);
    if (!businessId) return null;
    const amount = (await io.input({ message: 'Amount:' })).trim();
    if (!amount) { print.error('Amount is required.'); return null; }
    const currency = (await io.input({ message: 'Currency:', default: 'USD' })).trim() || 'USD';
    const blockchain = await io.select({
      message: 'Blockchain:',
      choices: ['BTC', 'ETH', 'SOL', 'POL', 'BCH', 'NANO'].map((c) => ({ name: c, value: c })),
    });
    const description = (await io.input({ message: 'Description (optional):' })).trim();
    const argv = ['payment', 'create', '--business-id', businessId, '--amount', amount, '--currency', currency, '--blockchain', blockchain];
    if (description) argv.push('--description', description);
    return argv;
  },
  'payment get': async (io) => {
    const b = await pickBusiness(io);
    if (!b) return null;
    const p = await pickPayment(io, b);
    return p ? ['payment', 'get', p] : null;
  },
  'payment qr': async (io) => {
    const b = await pickBusiness(io);
    if (!b) return null;
    const p = await pickPayment(io, b);
    return p ? ['payment', 'qr', p] : null;
  },
  'payment list': async (io) => {
    const b = await pickBusiness(io);
    return b ? ['payment', 'list', '--business-id', b] : null;
  },
};

// Fallback menu (used only if @inquirer/prompts can't be loaded): a numbered
// list, then a prompt for the subcommand + args.
async function numberedMenu() {
  console.log('');
  console.log(`  ${colors.bright}${colors.cyan}coinpay${colors.reset}  ·  interactive menu (v${VERSION})`);
  for (;;) {
    console.log('');
    MENU_COMMANDS.forEach(([name, desc], i) => {
      const num = colors.yellow + String(i + 1).padStart(2) + colors.reset;
      console.log(`  ${num}  ${colors.bright}${name.padEnd(11)}${colors.reset}${desc}`);
    });
    console.log('');
    const answer = (await askLine('  pick a number, type a command (with args), or q to quit: ')).trim();
    if (!answer || answer === 'q' || answer === 'quit' || answer === 'exit') break;

    let argv;
    if (/^\d+$/.test(answer)) {
      const idx = parseInt(answer, 10) - 1;
      if (idx < 0 || idx >= MENU_COMMANDS.length) { print.error('  invalid choice'); continue; }
      const name = MENU_COMMANDS[idx][0];
      const hint = (SUBCOMMANDS[name] || []).map((s) => s[0]).join(', ');
      const rest = (await askLine(
        `  coinpay ${colors.bright}${name}${colors.reset} ▸ subcommand + args${hint ? ` (${hint})` : ''} — Enter to list: `
      )).trim();
      argv = [name, ...(rest ? rest.split(/\s+/) : [])];
    } else {
      argv = answer.split(/\s+/);
    }
    console.log('');
    await runChild(argv);
  }
}

// Arrow-key drill-down menu (parity with the ugig CLI): pick a command, pick a
// subcommand, fill in args, run — looping until you quit. Falls back to the
// numbered menu if @inquirer/prompts isn't installed.
async function runInteractiveMenu() {
  let select, input;
  try { ({ select, input } = await import('@inquirer/prompts')); }
  catch { return numberedMenu(); }

  const BACK = '\x00back';
  const TYPE = '\x00type';
  const splitArgs = (s) => (s ? s.trim().split(/\s+/).filter(Boolean) : []);

  // Who's signed in (refreshed after login/logout). Shown in the menu header.
  let me = await fetchMe();

  for (;;) {
    let cmd;
    try {
      cmd = await select({
        message: `coinpay — ${me ? `signed in as ${me.email}` : 'not signed in (pick login)'} — pick a command:`,
        choices: MENU_COMMANDS.map(([name, desc]) => ({ name: `${name.padEnd(11)} ${desc}`, value: name })),
        pageSize: 20,
      });
    } catch { break; } // Ctrl-C / ESC quits

    const subs = SUBCOMMANDS[cmd] || [];
    let argv;
    if (subs.length) {
      let sub;
      try {
        sub = await select({
          message: `coinpay ${cmd} — pick a subcommand:`,
          choices: [
            ...subs.map(([n, d]) => ({ name: `${n.padEnd(14)} ${d || ''}`.trimEnd(), value: n })),
            { name: '✎ type subcommand + args…', value: TYPE },
            { name: '↩ back', value: BACK },
          ],
          pageSize: 20,
        });
      } catch { continue; }
      if (sub === BACK) continue;
      if (sub === TYPE) {
        let line; try { line = await input({ message: `coinpay ${cmd}` }); } catch { continue; }
        argv = [cmd, ...splitArgs(line)];
      } else if (GUIDED[`${cmd} ${sub}`]) {
        // Guided flow: fetch your data + ask for the inputs, then run.
        let g; try { g = await GUIDED[`${cmd} ${sub}`]({ select, input }); } catch { continue; }
        if (!g) continue;
        argv = g;
      } else {
        let extra; try { extra = await input({ message: `args/flags for 'coinpay ${cmd} ${sub}' (optional):` }); } catch { continue; }
        argv = [cmd, sub, ...splitArgs(extra)];
      }
    } else {
      let line; try { line = await input({ message: `coinpay ${cmd}` }); } catch { continue; }
      argv = [cmd, ...splitArgs(line)];
    }
    console.log('');
    await runChild(argv);
    console.log('');
    // login/logout change who's signed in — refresh the header.
    if (argv[0] === 'login' || argv[0] === 'logout') me = await fetchMe();
  }
}

// `coinpay login`: OAuth 2.1 as the public client `coinpay-cli`. With a local
// browser it uses authorization code + PKCE on a loopback redirect; over SSH
// or with no display (or --device) it uses the device flow (RFC 8628): it
// prints a code to type at coinpayportal.com/oauth/device on any device.
// Either way it stores a rotating refresh token in ~/.coinpay.json.
async function handleLogin(flags = {}) {
  const cfg = loadConfig();
  const { loopbackLogin, deviceLogin, hasLocalBrowser, toStoredSession } = await import('../src/oauth-login.js');
  const useDevice = Boolean(flags.device) || (!flags.browser && !hasLocalBrowser());

  const save = async (tokens, how) => {
    cfg.oauth = toStoredSession(tokens);
    cfg.jwtToken = cfg.oauth.accessToken;
    saveConfig(cfg);
    const me = await fetchMe();
    print.success(me ? `Logged in as ${meLabel(me)} (${how})` : 'Logged in! Session saved to ' + CONFIG_FILE);
  };

  if (!useDevice) {
    try {
      const tokens = await loopbackLogin({ apiBase: cfg.baseUrl, log: (line) => console.log(line) });
      await save(tokens, 'OAuth 2.1');
      return;
    } catch (err) {
      print.error(`Browser sign-in failed: ${err.message}`);
      print.info('On a machine without a local browser, use: coinpay login --device');
      process.exit(1);
    }
  }

  try {
    const tokens = await deviceLogin({
      apiBase: cfg.baseUrl,
      prompt: ({ userCode, verificationUri }) => {
        // No pre-filled link (verification_uri_complete): typing the code is
        // what ties the approval to this terminal.
        console.log('');
        console.log('  To sign in, open this page on any device where you are signed in to CoinPay:');
        console.log('');
        console.log('    ' + colors.cyan + verificationUri + colors.reset);
        console.log('');
        console.log('  and enter this code: ' + colors.bright + userCode + colors.reset);
        console.log('');
        console.log(colors.yellow + '  Only enter a code your own terminal printed.' + colors.reset);
        console.log('');
        print.info('Waiting for approval… (Ctrl-C to cancel)');
      },
    });
    await save(tokens, 'OAuth 2.1 device flow');
  } catch (err) {
    if (err.code === 'access_denied') print.error('Request denied.');
    else if (err.code === 'expired_token') print.error('The code expired. Run `coinpay login --device` again.');
    else print.error(`Couldn't sign in: ${err.message}`);
    process.exit(1);
  }
}

// `coinpay logout`: revoke the grant at CoinPay (RFC 7009; revoking the
// refresh token revokes its access tokens too), then forget it locally.
async function handleLogout() {
  const cfg = loadConfig();
  if (cfg.oauth) {
    const { revokeToken, CLI_CLIENT_ID } = await import('../src/oauth-login.js');
    const clientId = cfg.oauth.clientId || CLI_CLIENT_ID;
    let ok = false;
    if (cfg.oauth.refreshToken) {
      ok = await revokeToken({ apiBase: cfg.baseUrl, token: cfg.oauth.refreshToken, tokenTypeHint: 'refresh_token', clientId });
    }
    if (cfg.oauth.accessToken) {
      ok = (await revokeToken({ apiBase: cfg.baseUrl, token: cfg.oauth.accessToken, tokenTypeHint: 'access_token', clientId })) || ok;
    }
    if (!ok) print.warn('Could not reach CoinPay to revoke the session; it is removed locally and expires on its own.');
  }
  delete cfg.jwtToken;
  delete cfg.oauth;
  saveConfig(cfg);
  print.success('Logged out — session revoked and removed from ' + CONFIG_FILE);
}

// Fetch the signed-in merchant (via the stored session token), or null if not
// logged in / the token is stale. Used to greet after login, for `whoami`, and
// to show who you are in the interactive menu.
async function fetchMe() {
  const cfg = loadConfig();
  if (!cfg.jwtToken) return null;
  try {
    const client = new CoinPayClient({ apiKey: cfg.jwtToken, baseUrl: getBaseUrl() });
    const { getMe } = await import('../src/auth.js');
    const result = await getMe(client);
    return result?.merchant || result || null;
  } catch {
    return null;
  }
}

function meLabel(me) {
  if (!me) return null;
  return me.name ? `${me.name} <${me.email}>` : me.email;
}

async function handleWhoami(flags) {
  const me = await fetchMe();
  if (!me) {
    print.error('Not signed in. Run: coinpay login');
    process.exitCode = 1;
    return;
  }
  print.success(`Signed in as ${meLabel(me)}`);
  if (me.id) print.info(`Merchant ID: ${me.id}`);
  if (flags?.json) print.json(me);
}


/**
 * Finances — the merchant's money in one place (bank feeds via SimpleFIN or
 * Plaid, crypto and card earnings, commission paid, refunds, invoices, escrow).
 *
 * Needs the merchant session from `coinpay login`; the bank-data routes
 * refuse business API keys on purpose.
 */
function financesClient() {
  const cfg = loadConfig();
  const token = process.env.COINPAY_SESSION_TOKEN || cfg.jwtToken;
  if (!token) {
    print.error('Finances need your merchant session, not an API key. Run: coinpay login');
    process.exit(1);
  }
  return { client: new CoinPayClient({ apiKey: token, baseUrl: getBaseUrl(), timeout: 120000 }), token, baseUrl: getBaseUrl() };
}

function pad(value, width, align = 'left') {
  const s = String(value ?? '');
  if (s.length >= width) return s;
  return align === 'right' ? s.padStart(width) : s.padEnd(width);
}

function printTable(rows, columns) {
  if (!rows.length) return;
  const widths = columns.map((c) => Math.max(c.title.length, ...rows.map((r) => String(c.render(r) ?? '').length)));
  console.log(colors.bright + columns.map((c, i) => pad(c.title, widths[i], c.align)).join('  ') + colors.reset);
  for (const r of rows) {
    console.log(columns.map((c, i) => pad(c.render(r) ?? '', widths[i], c.align)).join('  '));
  }
}

function printFinanceSummary(snapshot, fmt) {
  const { money, ago } = fmt;
  const e = snapshot.earnings;
  const b = snapshot.bank;
  const cur = b.currency || 'USD';
  const win = `${snapshot.windowDays}d`;
  const line = (label, value, color = '') => console.log(`  ${pad(label, 26)} ${color}${value}${colors.reset}`);

  console.log(`\n${colors.bright}Earnings · ${win}${colors.reset}${snapshot.plan ? colors.cyan + '  (' + snapshot.plan.commission_percent + ' plan)' + colors.reset : ''}`);
  line('Gross volume', money(e.grossVolumeUsd), colors.bright);
  line('  crypto', money(e.cryptoVolumeUsd));
  line('  cards', money(e.cardVolumeUsd));
  line('Commission paid', `-${money(e.commissionUsd)}`, colors.yellow);
  line('Card processor fees', `-${money(e.stripeFeesUsd)}`, colors.yellow);
  line('Refunds', `-${money(e.refundsUsd)}`, e.refundsUsd > 0 ? colors.red : '');
  line('Net earnings', money(e.netUsd), e.netUsd >= 0 ? colors.green : colors.red);
  line('Paid transactions', `${e.transactions} (${e.failed} failed, ${e.failureRate}%)`);

  console.log(`\n${colors.bright}Bank & cards${colors.reset}`);
  if (!b.connections.length) {
    console.log('  Nothing linked. Connect a bank at ' + new URL('/finances', getBaseUrl()).toString());
  } else {
    line('Cash & assets', money(b.assets, cur), colors.green);
    line('Cards & loans owed', money(b.liabilities, cur), colors.red);
    line('Net position', money(b.net, cur), b.net >= 0 ? colors.green : colors.red);
    line(`Cash in · ${win}`, money(b.cashflow.moneyIn, cur), colors.green);
    line(`Cash out · ${win}`, money(b.cashflow.moneyOut, cur), colors.red);
    line('Cashflow net', money(b.cashflow.net, cur), b.cashflow.net >= 0 ? colors.green : colors.red);
    line('Accounts', `${b.accountCount} (${b.creditCards.length} credit cards)`);
    line('Last bank sync', `${ago(b.connections[0]?.last_synced_at)} · ${b.connections[0]?.last_sync_status || '—'}`);
  }

  console.log(`\n${colors.bright}Pipeline${colors.reset}`);
  const inv = snapshot.invoices;
  const esc = snapshot.escrow;
  line('Invoices outstanding', `${money(inv.totals.outstanding)} (${inv.counts.outstanding})`, colors.yellow);
  line('Invoices overdue', `${money(inv.totals.overdue)} (${inv.counts.overdue})`, inv.counts.overdue ? colors.red : '');
  line(`Invoices paid · ${win}`, `${money(inv.totals.paid)} (${inv.counts.paid})`, colors.green);
  line('Escrow held', `${money(esc.heldUsd)} (${esc.held})`, colors.cyan);
  line(`Escrow released · ${win}`, `${money(esc.releasedUsd)} (${esc.released})`);
  line(`Escrow refunded · ${win}`, `${money(esc.refundedUsd)} (${esc.refunded})`, esc.refunded ? colors.red : '');
  line('Card payouts pending', money(snapshot.payout.pendingUsd));
  line(`Card payouts paid · ${win}`, money(snapshot.payout.paidUsd), colors.green);

  if (snapshot.position) printPosition(snapshot.position, fmt, { heading: true });

  const failed = Object.keys(snapshot.errors);
  if (failed.length) {
    console.log('');
    print.warn(`Unavailable: ${failed.map((k) => `${k} (${snapshot.errors[k]})`).join('; ')}`);
  }
  console.log('');
}

/**
 * Debt against income as text.
 *
 * Shared by `finances summary` (as one more section) and `finances position`
 * (on its own, with the account and recurring detail the summary omits).
 */
function printPosition(position, fmt, { heading = false, detail = false } = {}) {
  const { money, pct } = fmt;
  const cur = position.currency || 'USD';
  const look = `${Math.round(position.observedDays ?? position.lookbackDays)}d`;
  const line = (label, value, color = '') => console.log(`  ${pad(label, 26)} ${color}${value}${colors.reset}`);

  if (heading) console.log(`\n${colors.bright}Debt & income · ${look}${colors.reset}${colors.cyan}  (${position.monthsObserved} months)${colors.reset}`);

  const inc = position.income;
  const spend = position.spending;
  const debt = position.debt;
  const r = position.ratios;

  line('Income', `${money(inc.total, cur)}  (${money(inc.perMonth, cur)}/mo)`, colors.green);
  line('Spending', `${money(spend.total, cur)}  (${money(spend.perMonth, cur)}/mo)`, colors.red);
  line('Net', `${money(position.net.total, cur)}  (${money(position.net.perMonth, cur)}/mo)`, position.net.total >= 0 ? colors.green : colors.red);
  line('Kept of income', pct(position.net.savingsRate, 1));
  line('Gross credits / debits', `${money(inc.grossCredits, cur)} / ${money(spend.grossDebits, cur)}`);
  line('Total owed', money(debt.total, cur), colors.red);
  line('  revolving / instalment', `${money(debt.revolving, cur)} / ${money(debt.instalment, cur)}`);
  line('Debt paid per month', money(debt.servicePerMonth, cur), colors.green);
  line('Fixed bills per month', money(position.recurring.monthlyTotal, cur), colors.yellow);
  line('Clear in', debt.payoffMonths === null ? 'never at this rate' : `${debt.payoffMonths} months (${debt.payoffDate ? debt.payoffDate.slice(0, 10) : '—'})`, debt.payoffMonths === null ? colors.red : '');
  line('Debt to income', r.debtToIncome === null ? '—' : `${r.debtToIncome.toFixed(2)}x`, (r.debtToIncome ?? 0) > 1 ? colors.red : colors.green);
  line('Debt service ratio', pct(r.debtServiceRatio, 1), (r.debtServiceRatio ?? 0) > 0.36 ? colors.red : colors.green);
  line('Months of cover', r.monthsOfCover === null ? '—' : r.monthsOfCover.toFixed(1));
  line('Card utilisation', pct(r.creditUtilisation, 0));

  for (const sc of position.scopes) {
    line(`${sc.scope} (${sc.accounts} acct)`, `${money(sc.income, cur)} in · ${money(sc.spending, cur)} out · owes ${money(sc.debt, cur)}`);
  }

  if (position.confidence.noLiabilityAccounts) {
    console.log('');
    print.warn('No card or loan account is linked, so the debt figures are blind.');
  }
  if (position.confidence.uncategorisedShare > 0.25) {
    console.log('');
    print.warn(`${pct(position.confidence.uncategorisedShare, 0)} of transactions are uncategorised — the income/spending split is rough.`);
  }

  if (!detail) return;

  if (position.months.length) {
    console.log(`\n${colors.bright}Month by month${colors.reset}`);
    printTable(position.months, [
      { title: 'Month', align: 'left', render: (m) => (m.partial ? `${m.month} *` : m.month) },
      { title: 'Income', align: 'right', render: (m) => money(m.income, cur) },
      { title: 'Spending', align: 'right', render: (m) => money(m.spending, cur) },
      { title: 'Net', align: 'right', render: (m) => money(m.net, cur) },
      { title: 'Debt paid', align: 'right', render: (m) => money(m.debtService, cur) },
      { title: 'Rows', align: 'right', render: (m) => String(m.transactions) },
    ]);
    console.log(`  ${colors.cyan}* partial month${colors.reset}`);
  }

  if (debt.accounts.length) {
    console.log(`\n${colors.bright}Owed by account${colors.reset}`);
    printTable(debt.accounts, [
      { title: 'Institution', align: 'left', render: (d) => d.org || '—' },
      { title: 'Account', align: 'left', render: (d) => d.name },
      { title: 'Kind', align: 'left', render: (d) => d.kind },
      { title: 'Side', align: 'left', render: (d) => d.scope },
      { title: 'Owed', align: 'right', render: (d) => money(d.owed, cur) },
      { title: 'Share', align: 'right', render: (d) => pct(d.share, 0) },
      { title: `Paid ${look}`, align: 'right', render: (d) => money(d.paid, cur) },
      { title: 'Clear in', align: 'right', render: (d) => (d.payoffMonths === null ? 'never' : `${d.payoffMonths} mo`) },
    ]);
  }

  if (position.recurring.charges.length) {
    console.log(`\n${colors.bright}Recurring${colors.reset}  ${colors.cyan}${money(position.recurring.monthlyTotal, cur)}/mo, of which ${money(position.recurring.monthlyDebtService, cur)} is debt${colors.reset}`);
    printTable(position.recurring.charges, [
      { title: 'Payee', align: 'left', render: (c) => c.payee },
      { title: 'Amount', align: 'right', render: (c) => money(c.amount, cur) },
      { title: 'Every', align: 'left', render: (c) => c.cadence },
      { title: 'Seen', align: 'right', render: (c) => String(c.occurrences) },
      { title: 'Last', align: 'left', render: (c) => (c.origin === 'declared' ? '-' : c.lastSeen.slice(0, 10)) },
      { title: 'Next', align: 'left', render: (c) => (c.nextExpected || '-').slice(0, 10) },
      { title: 'Per month', align: 'right', render: (c) => money(c.monthlyEquivalent, cur) },
      { title: 'Kind', align: 'left', render: (c) => (c.isDebtService ? 'debt' : c.origin === 'declared' ? 'declared' : c.origin === 'matched' ? 'bill (declared)' : 'bill') },
    ]);
  }
  console.log('');
}

async function handleFinances(subcommand, args, flags) {
  const parsedDays = Number.parseInt(String(flags.days ?? flags.window ?? ''), 10);
  const days = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 30;
  const fin = await import('../src/finances.js');

  switch (subcommand || 'tui') {
    case 'tui':
    case 'dashboard':
    case 'watch': {
      const { client, token, baseUrl } = financesClient();

      // A document for somebody who bills by the hour. Every question it
      // answers up front is a question nobody pays to have asked, so it
      // defaults to the whole transaction list and a year of history.
      if (flags.pdf || flags.report) {
        const reportDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 365;
        const limit = Number.parseInt(String(flags.limit ?? ''), 10);
        const snapshot = await fin.collectFinanceSnapshot(client, {
          days: reportDays,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 5000,
          businessId: flags['business-id'],
          // Page the whole window. Asking for 5000 returns 500, and a report
          // built on one page understates the period without saying so.
          allTransactions: true,
        });
        const { buildFinanceReportHtml } = await import('../src/finances-report.js');
        const html = buildFinanceReportHtml(snapshot, {
          preparedFor: typeof flags.for === 'string' ? flags.for : '',
          preparedBy: typeof flags.by === 'string' ? flags.by : '',
          entity: typeof flags.entity === 'string' ? flags.entity : '',
          includeTransactions: !flags['no-transactions'],
          transactionLimit: 0,
          title: typeof flags.title === 'string' ? flags.title : 'Financial summary',
        });

        const stamp = new Date().toISOString().slice(0, 10);
        const base = typeof flags.pdf === 'string' && flags.pdf
          ? String(flags.pdf).replace(/\.pdf$/i, '')
          : `finances-${stamp}`;
        const pdfPath = `${base}.pdf`;
        const htmlOut = `${base}.html`;

        const { writeFileSync } = await import('node:fs');
        writeFileSync(htmlOut, html, 'utf8');

        const { htmlToPdf, installHint } = await import('../src/pdf.js');
        const result = await htmlToPdf(html, pdfPath);
        if (result.ok) {
          console.log(`Wrote ${pdfPath}`);
          console.log(`       ${htmlOut}`);
        } else {
          // The HTML is the report. Losing the PDF is a downgrade, not a failure.
          console.log(`Wrote ${htmlOut}`);
          console.log('');
          console.log('Could not render a PDF on this machine.');
          console.log(installHint(result.tried));
          console.log('');
          console.log('Or open the HTML in a browser and print it to PDF.');
        }
        return;
      }

      const wantsText = flags.plain || flags.json || !process.stdout.isTTY || !process.stdin.isTTY;
      if (wantsText) {
        const snapshot = await fin.collectFinanceSnapshot(client, { days, businessId: flags['business-id'] });
        if (flags.json) { print.json(snapshot); return; }
        const fmt = await import('../src/finances-tui.js');
        printFinanceSummary(snapshot, fmt);
        return;
      }
      const parsedInterval = Number.parseInt(String(flags.interval ?? ''), 10);
      const { runFinancesTui } = await import('../src/finances-tui.js');
      await runFinancesTui({
        client,
        baseUrl,
        token: flags['no-stream'] ? null : token,
        days,
        interval: Number.isFinite(parsedInterval) ? parsedInterval : 30,
        businessId: flags['business-id'],
        theme: flags.theme,
      });
      return;
    }

    case 'summary': {
      const { client } = financesClient();
      const snapshot = await fin.collectFinanceSnapshot(client, { days, businessId: flags['business-id'] });
      if (flags.json) { print.json(snapshot); return; }
      const fmt = await import('../src/finances-tui.js');
      printFinanceSummary(snapshot, fmt);
      return;
    }

    case 'position':
    case 'debt':
    case 'income': {
      // Reads the summary route alone: everything on this screen comes from
      // there, so there is no reason to fan out to eleven sources for it.
      const { client } = financesClient();
      const summary = await fin.getFinanceSummary(client, { days, includeHidden: Boolean(flags.hidden) });
      const position = summary?.position;
      if (!position) {
        print.error('This CoinPay server does not report a debt-and-income position yet.');
        process.exit(1);
      }
      if (flags.json) { print.json(position); return; }
      const fmt = await import('../src/finances-tui.js');
      console.log('');
      printPosition(position, fmt, { heading: true, detail: true });
      return;
    }

    case 'scope': {
      // Which set of books an account belongs to. The name-derived guess is
      // right about "Business Checking" and blind to a personal card carrying
      // company spend, so the correction is stored and always wins.
      const { client } = financesClient();
      const accountId = args[0];
      const value = (args[1] || '').toLowerCase();
      if (!accountId) {
        print.error('Usage: coinpay finances scope <account-id> <business|personal|clear>  (ids: coinpay finances accounts)');
        process.exit(1);
      }
      const scope = value === 'clear' || value === 'auto' || value === '' ? null : value;
      if (scope !== null && scope !== 'business' && scope !== 'personal') {
        print.error(`Unknown scope '${value}'. Use business, personal, or clear.`);
        process.exit(1);
      }
      const account = await fin.updateFinanceAccount(client, accountId, { scope });
      if (flags.json) { print.json({ account }); return; }
      print.success(
        `${account.name} → ${account.effective_scope}${scope === null ? ' (derived from the name again)' : ''}`,
      );
      return;
    }

    case 'accounts': {
      const { client } = financesClient();
      const accounts = await fin.listFinanceAccounts(client, { includeHidden: Boolean(flags.hidden) });
      if (flags.json) { print.json({ accounts }); return; }
      if (!accounts.length) { print.info('No linked accounts. Connect a bank at ' + new URL('/finances', getBaseUrl()).toString()); return; }
      const { money, shortDate } = await import('../src/finances-tui.js');
      console.log('');
      printTable(accounts, [
        { title: 'Institution', render: (a) => a.org_name || '—' },
        { title: 'Account', render: (a) => a.name },
        { title: 'Kind', render: (a) => a.effective_kind || a.kind },
        { title: 'Side', render: (a) => `${a.effective_scope || '—'}${a.scope_override ? '*' : ''}` },
        { title: 'Balance', align: 'right', render: (a) => money(a.display_balance ?? a.balance ?? 0, a.currency || 'USD') },
        { title: 'Available', align: 'right', render: (a) => (a.available_balance == null ? '—' : money(a.available_balance, a.currency || 'USD')) },
        { title: 'As of', render: (a) => shortDate(a.balance_date) },
        { title: 'Id', render: (a) => a.id },
      ]);
      console.log('');
      return;
    }

    case 'ledger':
    case 'transactions': {
      const { client } = financesClient();
      const parsedLimit = Number.parseInt(String(flags.limit ?? ''), 10);
      const page = await fin.listFinanceTransactions(client, {
        limit: Number.isFinite(parsedLimit) ? parsedLimit : 50,
        offset: Number.parseInt(String(flags.offset ?? '0'), 10) || 0,
        search: flags.search,
        category: flags.category,
        accountId: flags.account,
        startDate: flags.start || flags.since,
        endDate: flags.end || flags.until,
        includePending: !flags['no-pending'],
      });
      if (flags.json) { print.json(page); return; }
      if (!page.rows?.length) { print.info('No transactions match.'); return; }
      const { money, shortDate } = await import('../src/finances-tui.js');
      console.log('');
      printTable(page.rows, [
        { title: 'Date', render: (r) => shortDate(r.transacted_at || r.posted) },
        { title: 'Account', render: (r) => `${r.org_name ? r.org_name.split(' ')[0] + ' ' : ''}${r.account_name}` },
        { title: 'Payee / description', render: (r) => (r.payee || r.description || r.memo || '—').slice(0, 40) },
        { title: 'Category', render: (r) => r.category || '—' },
        { title: 'Amount', align: 'right', render: (r) => money(r.amount, r.currency || 'USD') },
        { title: '', render: (r) => (r.pending ? 'pending' : '') },
      ]);
      console.log(`\n${page.rows.length} of ${page.total}` + (page.total > page.offset + page.rows.length ? `  (--offset ${page.offset + page.rows.length} for more)` : ''));
      console.log('');
      return;
    }

    case 'connections': {
      const { client } = financesClient();
      const data = await fin.listFinanceConnections(client);
      if (flags.json) { print.json(data); return; }
      const list = data.connections || [];
      if (!list.length) {
        print.info('No bank connections. Link one at ' + new URL('/finances', getBaseUrl()).toString() + (data.plaidEnabled ? ' (Plaid or SimpleFIN)' : ' (SimpleFIN)'));
        return;
      }
      const { ago } = await import('../src/finances-tui.js');
      console.log('');
      for (const c of list) {
        console.log(`${colors.bright}${c.label || c.id}${colors.reset}  ${colors.cyan}${c.provider}${colors.reset}  ${c.is_active ? colors.green + 'active' : colors.yellow + 'inactive'}${colors.reset}`);
        console.log(`  id          ${c.id}`);
        console.log(`  last sync   ${ago(c.last_synced_at)} · ${c.last_sync_status || '—'} · ${c.last_sync_accounts ?? 0} accounts / ${c.last_sync_transactions ?? 0} transactions`);
        if (c.last_sync_error) console.log(`  ${colors.yellow}note${colors.reset}        ${c.last_sync_error}`);
      }
      console.log('');
      return;
    }

    case 'sync': {
      const { client } = financesClient();
      print.info('Pulling fresh balances and transactions from the bank bridge…');
      const parsedSyncDays = Number.parseInt(String(flags.days ?? ''), 10);
      const result = await fin.syncFinances(client, {
        days: Number.isFinite(parsedSyncDays) ? parsedSyncDays : undefined,
        connectionId: flags.connection || flags['connection-id'],
      });
      if (flags.json) { print.json(result); return; }
      const t = result.totals || {};
      print.success(`Synced ${t.accounts ?? 0} accounts: ${t.transactionsNew ?? 0} new of ${t.transactionsSeen ?? 0} transactions (${result.status}).`);
      for (const r of result.results || []) {
        if (r.status === 'partial' || r.error) print.warn(`${r.connectionId || r.id || 'connection'}: ${r.error || r.status}`);
      }
      return;
    }

    case 'connect':
    case 'disconnect':
    case 'consent':
    case 'ofx':
    case 'backfill':
    case 'jobs':
    case 'coverage':
    case 'report':
    case 'reports':
    case 'statements':
    case 'books':
    case 'pnl':
    case 'profit-loss':
    case 'payloads':
    case 'digest':
    case 'due':
    case 'due-soon':
    case 'recurring':
    case 'due-day':
    case 'daily':
    case 'costs':
    case 'goals':
    case 'goal': {
      const { client } = financesClient();
      const { runFinancesCommand } = await import('../src/finances-commands.js');
      const code = await runFinancesCommand(subcommand, args, flags, {
        client,
        out: (line) => console.log(line),
        err: (line) => console.error(line),
      });
      if (code !== 0) process.exit(code);
      return;
    }

    default:
      print.error(`Unknown finances command: ${subcommand}`);
      console.log('Usage: coinpay finances [tui|summary|accounts|ledger|connections|sync|connect|disconnect|backfill|jobs|coverage|report|reports|statements|books|pnl|payloads|digest|due|recurring|due-day|daily|costs|goals|ofx]');
      process.exit(1);
  }
}

async function main() {
  const { command, subcommand, args, flags } = parseArgs(process.argv.slice(2));
  validateBooleanFlags(flags);
  
  if (flags.version || flags.v) {
    console.log(VERSION);
    return;
  }
  
  if (flags.help || flags.h) {
    showHelp();
    return;
  }

  if (!command) {
    // No command in an interactive terminal → browse-and-run menu instead of a
    // bare help dump. Piped/non-TTY invocations keep printing help.
    if (process.stdin.isTTY && process.stdout.isTTY) {
      await runInteractiveMenu();
      return;
    }
    showHelp();
    return;
  }
  
  try {
    
async function handleLightning(subcommand, args, flags) {
  const client = createClient();

  switch (subcommand) {
    case 'enable': {
      const walletId = flags['wallet-id'] || flags['wallet'];
      if (!walletId) {
        console.error(colors.red + 'Error: --wallet-id required' + colors.reset);
        process.exit(1);
      }
      // NEW-20: this used to decrypt the stored seed — prompting for the
      // passphrase — purely to post it to the server, which validated it and
      // threw it away. Provisioning is a custodial LNbits wallet, so nothing
      // is derived or signed here. The seed never leaves the machine now.
      const result = await client.lightning.enableWallet({
        wallet_id: walletId,
        business_id: flags['business-id'],
      });
      console.log(colors.green + '⚡ Lightning wallet enabled!' + colors.reset);
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'address': {
      const walletId = flags['wallet-id'] || flags['wallet'];
      const username = flags['username'] || args[0];
      if (!walletId) {
        console.error(colors.red + 'Error: --wallet-id required' + colors.reset);
        process.exit(1);
      }
      if (!username) {
        // GET current address
        const result = await client.lightning.getAddress(walletId);
        if (result.lightning_address) {
          console.log(colors.green + '⚡ ' + result.lightning_address + colors.reset);
        } else {
          console.log('No Lightning Address registered. Use: coinpay ln address --username <name>');
        }
      } else {
        // POST register address
        const result = await client.lightning.registerAddress({ wallet_id: walletId, username });
        console.log(colors.green + '⚡ Registered: ' + result.lightning_address + colors.reset);
      }
      break;
    }

    case 'address-check': {
      const username = flags['username'] || args[0];
      if (!username) {
        console.error(colors.red + 'Error: --username required' + colors.reset);
        process.exit(1);
      }
      const result = await client.lightning.checkAddressAvailable(username);
      console.log(result.available
        ? colors.green + '✓ ' + username + ' is available' + colors.reset
        : colors.red + '✗ ' + username + ' is taken' + colors.reset);
      break;
    }

    case 'invoice': {
      const walletId = flags['wallet-id'] || flags['wallet'];
      const amount = parseInt(flags['amount'] || args[0]);
      if (!walletId || !amount) {
        console.error(colors.red + 'Error: --wallet-id and --amount required' + colors.reset);
        process.exit(1);
      }
      const result = await client.lightning.createInvoice({
        wallet_id: walletId,
        amount_sats: amount,
        description: flags['description'] || flags['desc'] || '',
      });
      console.log(colors.green + '⚡ Invoice created' + colors.reset);
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'send': {
      const walletId = flags['wallet-id'] || flags['wallet'];
      const destination = flags['to'] || args[0];
      const amount = flags['amount'] ? parseInt(flags['amount']) : undefined;
      if (!walletId || !destination) {
        console.error(colors.red + 'Error: --wallet-id and --to required' + colors.reset);
        process.exit(1);
      }
      const result = await client.lightning.sendPayment({
        wallet_id: walletId,
        destination,
        amount_sats: amount,
      });
      console.log(colors.green + '⚡ Payment sent!' + colors.reset);
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'payments': {
      const walletId = flags['wallet-id'] || flags['wallet'];
      if (!walletId) {
        console.error(colors.red + 'Error: --wallet-id required' + colors.reset);
        process.exit(1);
      }
      const result = await client.lightning.listPayments({
        wallet_id: walletId,
        direction: flags['direction'],
        limit: flags['limit'] ? parseInt(flags['limit']) : undefined,
      });
      const payments = result.data?.payments || result.payments || [];
      if (payments.length === 0) {
        console.log('No Lightning payments found.');
      } else {
        for (const p of payments) {
          const dir = p.direction === 'outgoing' ? colors.red + '↑ SENT' : colors.green + '↓ RECV';
          const sats = Math.floor((p.amount_msat || 0) / 1000);
          console.log(`${dir}${colors.reset}  ${sats} sats  ${p.status}  ${p.created_at}`);
        }
      }
      break;
    }

    case 'balance': {
      const walletId = flags['wallet-id'] || flags['wallet'];
      if (!walletId) {
        console.error(colors.red + 'Error: --wallet-id required' + colors.reset);
        process.exit(1);
      }
      // Use the web-wallet balance endpoint filtered by LN
      const result = await client.request(`/web-wallet/balance?wallet_id=${walletId}`);
      const balances = result.data?.balances || result.balances || [];
      const ln = balances.find(b => b.chain === 'LN' || b.currency === 'LN');
      if (ln) {
        console.log(colors.green + '⚡ ' + ln.balance + ' BTC (' + Math.floor(parseFloat(ln.balance) * 100_000_000) + ' sats)' + colors.reset);
      } else {
        console.log('No Lightning balance. Enable Lightning first: coinpay ln enable');
      }
      break;
    }

    default:
      console.log(`Unknown lightning command: ${subcommand}`);
      showHelp();
  }
}

    // An OAuth 2.1 session's access token lasts an hour: rotate it before any
    // command that might use it, keeping the new single-use refresh token.
    if (!['login', 'logout', 'help', 'version', '--version', '-v'].includes(command)) {
      const sessionCfg = loadConfig();
      if (sessionCfg.oauth) {
        const { ensureFreshSession } = await import('../src/oauth-login.js');
        if (!(await ensureFreshSession(sessionCfg, saveConfig))) {
          print.warn('Your CoinPay sign-in expired. Run: coinpay login');
        }
      }
    }

    switch (command) {
      case 'login':
        await handleLogin(flags);
        break;

      case 'logout':
        await handleLogout();
        break;

      case 'whoami':
        await handleWhoami(flags);
        break;

      case 'config':
        await handleConfig(subcommand, args);
        break;
        
      case 'payment':
        await handlePayment(subcommand, args, flags);
        break;

      case 'invoice':
        await handleInvoice(subcommand, args, flags);
        break;

      case 'client':
        await handleClientCommand(subcommand, args, flags);
        break;

      case 'project':
        await handleProject(subcommand, args, flags);
        break;

      case 'fund':
      case 'fundraiser':
      case 'fundraisers':
        await handleFund(subcommand, args, flags);
        break;

      case 'document':
      case 'documents':
        await handleDocument(subcommand, args, flags);
        break;

      case 'contractor':
      case 'contractors':
        await handleContractor(subcommand, args, flags);
        break;

      case 'payrun':
      case 'payruns':
        await handlePayRun(subcommand, args, flags);
        break;

      case 'time':
        await handleTime(subcommand, args, flags);
        break;

      case 'item':
      case 'tax-rate':
        await handleCatalog(command, subcommand, args, flags);
        break;

      case 'tokens':
        await handleTokens(subcommand, args, flags);
        break;
        
      case 'business':
        await handleBusiness(subcommand, args, flags);
        break;

      case 'vault':
        await handleVault(subcommand, args, flags);
        break;
        
      case 'rates':
        await handleRates(subcommand, args, flags);
        break;
        
      case 'wallet':
        await handleWallet(subcommand, args, flags);
        break;
        
      case 'swap':
        await handleSwap(subcommand, args, flags);
        break;
        
      case 'escrow':
        await handleEscrow(subcommand, args, flags);
        break;

      case 'ln':
      case 'lightning':
        await handleLightning(subcommand, args, flags);
        break;

      case 'webhook':
        await handleWebhook(subcommand, args, flags);
        break;

      case 'payout':
        await handlePayout(subcommand, args, flags);
        break;

      case 'card':
        await handleCard(subcommand, args, flags);
        break;

      case 'auth':
        await handleAuth(subcommand, args, flags);
        break;
        
      case 'reputation':
        await handleReputation(subcommand, args, flags);
        break;

      case 'x402':
        await handleX402(subcommand, args, flags);
        break;

      case 'oauth':
        await handleOAuth(subcommand, args, flags);
        break;

      case 'finances':
      case 'finance':
      case 'money':
        await handleFinances(subcommand, args, flags);
        break;

      case 'mcp': {
        // stdout is the protocol channel: nothing else may print to it.
        const { serveStdio } = await import('../src/mcp.js');
        await serveStdio({
          version: VERSION,
          getClient: async () => {
            const cfg = loadConfig();
            if (cfg.oauth) {
              const { ensureFreshSession } = await import('../src/oauth-login.js');
              await ensureFreshSession(cfg, saveConfig);
            }
            const token = process.env.COINPAY_SESSION_TOKEN || cfg.jwtToken;
            if (!token) throw new Error('Not logged in: run `coinpay login` (finance tools need the merchant session)');
            return new CoinPayClient({ apiKey: token, baseUrl: getBaseUrl(), timeout: 120000 });
          },
        });
        break;
      }

      case 'tui':
      case 'dashboard':
        await handleFinances('tui', [subcommand, ...args].filter(Boolean), flags);
        break;

      case 'update':
      case 'upgrade':
      case 'self-update':
        handleSelfManage('update');
        break;

      case 'self': {
        const action = selfAction(subcommand);
        if (!action) {
          print.error(`Unknown self command: ${subcommand || '(none)'}`);
          print.info('Available: coinpay self update|upgrade|remove|uninstall');
          process.exit(1);
        }
        handleSelfManage(action);
        break;
      }

      case 'remove':
      case 'uninstall':
        handleSelfManage('remove');
        break;

      default:
        print.error(`Unknown command: ${command}`);
        showHelp();
        process.exit(1);
    }
  } catch (error) {
    const code = error?.response?.code;
    print.error(error.message + (code ? ' (' + code + ')' : ''));
    if (flags.debug) {
      console.error(error);
    }
    process.exit(1);
  }
}

/**
 * OAuth commands
 */
async function handleOAuth(subcommand, args, flags) {
  const client = createClient();

  switch (subcommand) {
    case 'list': {
      const result = await client.listOAuthClients();
      const clients = result.clients || [];

      if (clients.length === 0) {
        print.info('No OAuth clients found.');
      } else {
        console.log(`\n${colors.bright}OAuth Clients${colors.reset} (${clients.length})\n`);
        for (const c of clients) {
          console.log(`  ${colors.bright}${c.name}${colors.reset}`);
          console.log(`    Client ID: ${c.client_id}`);
          if (c.description) console.log(`    Description: ${c.description}`);
          if (c.redirect_uris) console.log(`    Redirect URIs: ${c.redirect_uris.join(', ')}`);
          if (c.scopes) console.log(`    Scopes: ${Array.isArray(c.scopes) ? c.scopes.join(', ') : c.scopes}`);
          console.log();
        }
      }

      if (flags.json) print.json(result);
      break;
    }

    case 'create': {
      const name = flags.name;
      const redirectUri = flags['redirect-uri'];
      const scope = flags.scope;
      const description = flags.description;

      if (!name || !redirectUri) {
        print.error('Required: --name, --redirect-uri');
        print.info('Example: coinpay oauth create --name "My App" --redirect-uri https://myapp.com/callback --scope openid,profile');
        return;
      }

      const redirectUris = redirectUri.split(',').map(u => u.trim());
      const scopes = scope ? scope.split(',').map(s => s.trim()) : undefined;

      const result = await client.createOAuthClient({
        name,
        redirectUris,
        scopes,
        description,
      });

      // The API wraps the record: { success, client: { ..., client_secret }, warning }.
      // Accept a bare record too so either shape prints.
      const created = result.client ?? result;

      print.success('OAuth client created');
      if (created.client_id) {
        console.log(`\n  ${colors.bright}Client ID:${colors.reset}     ${created.client_id}`);
      }
      if (created.client_secret) {
        console.log(`  ${colors.bright}Client Secret:${colors.reset} ${colors.yellow}${created.client_secret}${colors.reset}`);
        console.log();
        print.warn('Save the client secret — it is only shown once!');
      }

      if (flags.json) print.json(result);
      break;
    }

    case 'get': {
      const id = args[0];
      if (!id) {
        print.error('OAuth client ID required');
        print.info('Usage: coinpay oauth get <client-id>');
        return;
      }

      const result = await client.getOAuthClient(id);
      // GET /oauth/clients/:id also wraps the record as { success, client }.
      const found = result.client ?? result;

      print.success(`OAuth Client: ${found.name || id}`);
      if (found.client_id) print.info(`  Client ID: ${found.client_id}`);
      if (found.description) print.info(`  Description: ${found.description}`);
      if (found.redirect_uris) print.info(`  Redirect URIs: ${found.redirect_uris.join(', ')}`);
      if (found.scopes) print.info(`  Scopes: ${Array.isArray(found.scopes) ? found.scopes.join(', ') : found.scopes}`);
      if (found.created_at) print.info(`  Created: ${found.created_at}`);

      if (flags.json) print.json(result);
      break;
    }

    case 'delete': {
      const id = args[0];
      if (!id) {
        print.error('OAuth client ID required');
        print.info('Usage: coinpay oauth delete <client-id>');
        return;
      }

      await client.deleteOAuthClient(id);
      print.success(`OAuth client ${id} deleted`);
      break;
    }

    default:
      print.error(`Unknown oauth command: ${subcommand}`);
      print.info('Available: list, create, get, delete');
      process.exit(1);
  }
}

/**
 * Open the platform's browser at a URL.
 *
 * Failure is not fatal: the URL is printed either way, so a headless box or an
 * unusual desktop just means the user opens it themselves.
 */
async function openInBrowser(url) {
  const { spawn } = await import('node:child_process');
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  try {
    spawn(command, [url], { stdio: 'ignore', detached: true, shell: process.platform === 'win32' })
      .on('error', () => {})
      .unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * `coinpay x402 pay <url>` — fetch a paid resource, approving in the browser.
 *
 * The terminal cannot sign: browser wallets expose themselves to pages, not to
 * processes. So this serves a one-shot approval page on loopback, opens it,
 * and waits for the signed `X-PAYMENT` header to come back before retrying the
 * original request.
 */
async function handleX402Pay(args, flags) {
  const target = args[0] || flags.url;
  if (!target) {
    print.error('Usage: coinpay x402 pay <url>');
    process.exit(1);
  }

  const { startPaymentServer } = await import('../src/x402-pay-server.js');

  print.info(`Fetching ${target}`);
  const first = await fetch(target);

  if (first.status !== 402) {
    // Nothing to pay for. Still the useful answer, so print it rather than
    // treating "free" as an error.
    print.success(`No payment required (HTTP ${first.status})`);
    const body = await first.text();
    if (flags.output) {
      await (await import('node:fs/promises')).writeFile(flags.output, body);
      print.info(`Wrote ${flags.output}`);
    } else {
      console.log(body);
    }
    return;
  }

  let paymentRequired;
  try {
    paymentRequired = await first.clone().json();
  } catch {
    print.error('Resource returned 402 but its body was not valid x402 JSON');
    process.exit(1);
  }

  const server = await startPaymentServer({
    paymentRequired,
    resourceUrl: target,
    port: flags.port ? Number(flags.port) : 0,
  });

  try {
    if (flags['no-open']) {
      print.info(`Open this to approve:\n  ${server.url}`);
    } else {
      await openInBrowser(server.url);
      print.info(`Approve in your browser:\n  ${server.url}`);
    }
    print.info('Waiting for approval…');

    const header = await server.waitForPayment();
    print.success('Payment approved');

    const paid = await fetch(target, { headers: { 'X-PAYMENT': header } });
    if (paid.status === 402) {
      // Never sign again automatically — a second 402 means the payment was
      // refused rather than missing, and retrying spends the user's money on a
      // resource that just said no.
      print.error('Payment was rejected by the resource. Not retrying.');
      process.exit(1);
    }

    const body = await paid.text();
    if (flags.output) {
      await (await import('node:fs/promises')).writeFile(flags.output, body);
      print.success(`HTTP ${paid.status} — wrote ${flags.output}`);
    } else {
      print.success(`HTTP ${paid.status}`);
      console.log(body);
    }
  } finally {
    await server.close();
  }
}

/**
 * Handle x402 commands
 */
async function handleX402(subcommand, args, flags) {
  const config = loadConfig();

  if (!subcommand) {
    console.log(`
${colors.bright}x402 Payment Protocol${colors.reset}

Usage: coinpay x402 <command> [options]

Commands:
  status          Check x402 facilitator status
  test            Test x402 flow against an endpoint
  pay <url>       Fetch a paid URL, approving payment in your browser

Options:
  --url <url>     Endpoint URL for testing
  --network <net> Network: base, ethereum, polygon (default: base)
  --amount <amt>  Amount in USDC smallest unit (default: 1000000 = 1 USDC)
  --output <file> (pay) Write the paid response body to a file
  --port <n>      (pay) Port for the local approval page (default: random)
  --no-open       (pay) Print the URL instead of opening a browser
`);
    return;
  }

  switch (subcommand) {
    case 'pay':
      return handleX402Pay(args, flags);

    case 'status': {
      const apiKey = flags['api-key'] || config.apiKey;
      const baseUrl = flags['base-url'] || config.baseUrl || 'https://coinpayportal.com';

      print.info('Checking x402 facilitator status...');

      try {
        const response = await fetch(`${baseUrl}/api/x402/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'X-API-Key': apiKey } : {}),
          },
          body: JSON.stringify({ payment: { test: true } }),
        });

        if (response.status === 401) {
          print.error('API key required or invalid. Set with: coinpay config set apiKey <key>');
        } else if (response.status === 400) {
          print.success('x402 facilitator is reachable and responding');
          print.info(`Facilitator URL: ${baseUrl}/api/x402`);
          print.info('Networks: Base, Ethereum, Polygon (Solana coming soon)');
        } else {
          print.warn(`Unexpected response: HTTP ${response.status}`);
        }
      } catch (err) {
        print.error(`Cannot reach facilitator at ${baseUrl}: ${err.message}`);
      }
      break;
    }

    case 'test': {
      const url = flags.url || args[0];
      if (!url) {
        print.error('URL required: coinpay x402 test --url http://localhost:3000/api/premium');
        return;
      }

      const network = flags.network || 'base';
      const amount = flags.amount || '1000000';

      print.info(`Testing x402 flow against ${url}`);

      // Step 1: Request without payment
      try {
        print.info('Step 1: Requesting resource without payment...');
        const response = await fetch(url);

        if (response.status === 402) {
          const body = await response.json();
          print.success('Received HTTP 402 Payment Required');

          if (body.x402Version) {
            print.success(`x402 version: ${body.x402Version}`);
          }

          if (body.accepts && body.accepts.length > 0) {
            print.success(`${body.accepts.length} payment method(s) offered:`);
            for (const accept of body.accepts) {
              const label = accept.extra?.label || `${accept.asset} on ${accept.network}`;
              const symbol = accept.extra?.assetSymbol || accept.asset || '';
              print.info(`  • ${label}`);
              print.info(`    Amount: ${accept.maxAmountRequired} ${symbol}`);
              print.info(`    Pay to: ${accept.payTo || 'not specified'}`);
            }
            const facilitator = body.accepts[0]?.extra?.facilitator;
            if (facilitator) {
              print.info(`  Facilitator: ${facilitator}`);
            }
          }

          print.success('x402 endpoint is correctly configured!');
          print.warn('Note: Full payment test requires a funded wallet. Use the dashboard for end-to-end testing.');
        } else if (response.status === 200) {
          print.warn('Endpoint returned 200 OK — no payment required (is x402 middleware active?)');
        } else {
          print.warn(`Unexpected status: HTTP ${response.status}`);
        }
      } catch (err) {
        print.error(`Failed to reach ${url}: ${err.message}`);
      }
      break;
    }

    default:
      print.error(`Unknown x402 command: ${subcommand}`);
      print.info('Available: status, test');
  }
}

main().then(() => process.exit(0));
