import type { RiskLevel } from '@/lib/business/taxonomy';

export interface Business {
  id: string;
  name: string;
  description: string | null;
  webhook_url: string | null;
  webhook_secret: string | null;
  api_key: string | null;
  category: string | null;
  tags: string[] | null;
  risk_level: RiskLevel | null;
  review_status: string | null;
  created_at: string;
}

export interface Wallet {
  id: string;
  business_id: string;
  cryptocurrency: string;
  wallet_address: string;
  is_active: boolean;
  created_at: string;
}

export type PaymentMode = 'crypto' | 'card' | 'paypal' | 'third_party' | 'webhooks';

export type TabType =
  | 'general'
  | 'wallets'
  | 'webhooks'
  | 'api-keys'
  | 'stripe'
  | 'stripe-connect'
  | 'stripe-transactions'
  | 'stripe-disputes'
  | 'stripe-payouts'
  | 'stripe-escrows'
  | 'stripe-webhooks'
  | 'stripe-api-keys'
  | 'paypal-connect'
  | 'paypal-transactions'
  | 'paypal-disputes'
  | 'third-party'
  | 'crypto-transactions'
  | 'crypto-escrows'
  | 'crypto-payouts'
  | 'calendar'
  | 'members';

export const SUPPORTED_CRYPTOS = [
  { value: 'BTC', label: 'Bitcoin (BTC)' },
  { value: 'BCH', label: 'Bitcoin Cash (BCH)' },
  { value: 'ETH', label: 'Ethereum (ETH)' },
  { value: 'POL', label: 'Polygon (POL)' },
  { value: 'SOL', label: 'Solana (SOL)' },
  { value: 'DOGE', label: 'Dogecoin (DOGE)' },
  { value: 'XRP', label: 'Ripple (XRP)' },
  { value: 'ADA', label: 'Cardano (ADA)' },
  { value: 'BNB', label: 'BNB Chain (BNB)' },
  { value: 'NANO', label: 'Nano (XNO) — Feeless' },
  { value: 'USDT', label: 'Tether (USDT)' },
  { value: 'USDT_ETH', label: 'USDT (Ethereum)' },
  { value: 'USDT_POL', label: 'USDT (Polygon) — Low Fees' },
  { value: 'USDT_SOL', label: 'USDT (Solana) — Low Fees' },
  { value: 'USDC', label: 'USD Coin (USDC)' },
  { value: 'USDC_ETH', label: 'USDC (Ethereum)' },
  { value: 'USDC_POL', label: 'USDC (Polygon) — Low Fees' },
  { value: 'USDC_SOL', label: 'USDC (Solana) — Low Fees' },
];
