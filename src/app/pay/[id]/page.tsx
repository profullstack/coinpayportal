'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams } from 'next/navigation';
import { NearCheckout } from '@/components/NearCheckout';
import Link from 'next/link';
import { STRIPE_ENABLED } from '@/lib/stripe/enabled';
import AchPayForm, { useAchAvailability } from '@/components/AchPayForm';
import { resolveReturnUrl, safeReturnUrl } from '@/lib/payments/return-url';

const PAYMENT_EXPIRY_MINUTES = 15;
const POLL_INTERVAL_MS = 5000; // Poll every 5 seconds
const REDIRECT_DELAY_MS = 3000; // Success message, then back to the merchant
const BALANCE_CHECK_INTERVAL_MS = 15000; // Check blockchain balance every 15 seconds

interface Payment {
  id: string;
  business_id: string;
  payment_address: string;
  amount: string;
  crypto_amount: string;
  currency?: string;
  crypto_currency?: string;
  blockchain: string;
  status: string;
  description?: string;
  created_at: string;
  expires_at?: string;
  tx_hash?: string;
  forward_tx_hash?: string;
  metadata?: {
    network_fee_usd?: number;
    total_amount_usd?: number;
    description?: string;
    redirect_url?: string;
    cancel_url?: string;
    checkout_url?: string;
    stripe_checkout_url?: string;
    stripe_session_id?: string;
    payment_method?: string;
  };
  merchant_name?: string | null;
}

interface Business {
  id: string;
  name: string;
}

type PaymentTab = 'crypto' | 'card' | 'bank';

// Get blockchain explorer URL for a transaction
const getExplorerUrl = (blockchain: string, txHash: string): string => {
  const explorers: Record<string, string> = {
    BTC: `https://blockstream.info/tx/${txHash}`,
    BCH: `https://blockchair.com/bitcoin-cash/transaction/${txHash}`,
    ETH: `https://etherscan.io/tx/${txHash}`,
    POL: `https://polygonscan.com/tx/${txHash}`,
    SOL: `https://solscan.io/tx/${txHash}`,
    USDT_ETH: `https://etherscan.io/tx/${txHash}`,
    USDT_POL: `https://polygonscan.com/tx/${txHash}`,
    USDT_SOL: `https://solscan.io/tx/${txHash}`,
    USDT_TRON: `https://tronscan.org/#/transaction/${txHash}`,
    USDC_ETH: `https://etherscan.io/tx/${txHash}`,
    USDC_POL: `https://polygonscan.com/tx/${txHash}`,
    USDC_SOL: `https://solscan.io/tx/${txHash}`,
    NANO: `https://blocklattice.io/block/${txHash}`,
  };
  return explorers[blockchain] || `https://blockchair.com/search?q=${txHash}`;
};

// Get currency display name
const getCurrencyName = (blockchain: string): string => {
  const names: Record<string, string> = {
    BTC: 'Bitcoin',
    BCH: 'Bitcoin Cash',
    ETH: 'Ethereum',
    POL: 'Polygon',
    SOL: 'Solana',
    USDT_ETH: 'USDT (Ethereum)',
    USDT_POL: 'USDT (Polygon)',
    USDT_SOL: 'USDT (Solana)',
    USDT_TRON: 'USDT (TRON, TRC-20)',
    USDC_ETH: 'USDC (Ethereum)',
    USDC_POL: 'USDC (Polygon)',
    USDC_SOL: 'USDC (Solana)',
    NANO: 'Nano (XNO)',
  };
  return names[blockchain] || blockchain;
};

// Get currency icon/color
const getCurrencyColor = (blockchain: string): string => {
  const colors: Record<string, string> = {
    BTC: 'bg-orange-500',
    BCH: 'bg-green-500',
    ETH: 'bg-blue-500',
    POL: 'bg-purple-500',
    SOL: 'bg-gradient-to-r from-purple-500 to-teal-400',
    USDT_ETH: 'bg-emerald-400',
    USDT_POL: 'bg-emerald-500',
    USDT_SOL: 'bg-green-400',
    USDT_TRON: 'bg-red-500',
    USDC_ETH: 'bg-blue-400',
    USDC_POL: 'bg-purple-400',
    USDC_SOL: 'bg-teal-400',
    NANO: 'bg-[#209CE9]',
  };
  return colors[blockchain] || 'bg-gray-500';
};

// Length of this payment's window in seconds. Merchants may choose 15 to 120
// minutes, so the progress bar cannot assume 15.
const windowSeconds = (payment: Payment): number => {
  const start = Date.parse(payment.created_at);
  const end = payment.expires_at ? Date.parse(payment.expires_at) : NaN;
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    return Math.round((end - start) / 1000);
  }
  return PAYMENT_EXPIRY_MINUTES * 60;
};

export default function PublicPaymentPage() {
  const params = useParams();
  const paymentId = params.id as string;

  const [payment, setPayment] = useState<Payment | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [timeRemaining, setTimeRemaining] = useState<number>(0);
  const [paymentStatus, setPaymentStatus] = useState<string>('pending');
  // Whether this payment may be paid from a US bank account (server-decided).
  // Asked only once a pending payment is on screen, after the page's own loads.
  const ach = useAchAvailability(`/api/payments/${paymentId}/ach`, !loading && paymentStatus === 'pending');
  const [qrLoaded, setQrLoaded] = useState(false);
  const [qrError, setQrError] = useState(false);
  const [activeTab, setActiveTab] = useState<PaymentTab>('crypto');
  const pollIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const timerIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const balanceCheckIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const lastBalanceCheckRef = useRef<number>(0);

  // Stripe is archived: an old checkout link on a pending payment is never offered.
  const hasCardOption = STRIPE_ENABLED && !!(payment?.metadata?.stripe_checkout_url);
  const hasCryptoOption = !!(payment?.payment_address);
  const hasBankOption = !!ach.status?.available;

  const copyToClipboard = async (text: string, field: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  };

  // Calculate time remaining based on expires_at or created_at
  const calculateTimeRemaining = useCallback((payment: Payment) => {
    let expiresAt: Date;
    if (payment.expires_at) {
      expiresAt = new Date(payment.expires_at);
    } else {
      const created = new Date(payment.created_at);
      expiresAt = new Date(created.getTime() + PAYMENT_EXPIRY_MINUTES * 60 * 1000);
    }
    const now = new Date();
    const remaining = Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
    return remaining;
  }, []);

  // Check blockchain balance directly (no auth required)
  const checkBlockchainBalance = useCallback(async () => {
    try {
      console.log(`Checking blockchain balance for payment ${paymentId}...`);
      
      const response = await fetch(`/api/payments/${paymentId}/check-balance`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (response.ok) {
        const data = await response.json();
        console.log('Balance check result:', data);
        
        if (data.status && data.status !== 'pending') {
          // Payment status changed, update UI
          setPaymentStatus(data.status);
          
          // Fetch full payment details
          const paymentResponse = await fetch(`/api/payments/${paymentId}`);
          if (paymentResponse.ok) {
            const paymentData = await paymentResponse.json();
            if (paymentData.success && paymentData.payment) {
              setPayment(paymentData.payment);
            }
          }
          
          // Stop checking if payment is no longer pending
          if (['confirmed', 'forwarded', 'expired', 'failed'].includes(data.status)) {
            if (balanceCheckIntervalRef.current) {
              clearInterval(balanceCheckIntervalRef.current);
              balanceCheckIntervalRef.current = null;
            }
            if (pollIntervalRef.current) {
              clearInterval(pollIntervalRef.current);
              pollIntervalRef.current = null;
            }
            if (timerIntervalRef.current) {
              clearInterval(timerIntervalRef.current);
              timerIntervalRef.current = null;
            }
          }
        }
      }
    } catch (err) {
      console.error('Failed to check blockchain balance:', err);
    }
  }, [paymentId]);

  // Poll for payment status (no auth required)
  const pollPaymentStatus = useCallback(async () => {
    try {
      const response = await fetch(`/api/payments/${paymentId}`);

      if (response.ok) {
        const data = await response.json();
        if (data.success && data.payment) {
          setPayment(data.payment);
          setPaymentStatus(data.payment.status);

          // Stop polling if payment is complete or failed
          const isTerminalStatus = ['expired', 'failed'].includes(data.payment.status);
          const isCompleteWithTxHash = ['confirmed', 'forwarded'].includes(data.payment.status) &&
            (data.payment.tx_hash || data.payment.forward_tx_hash);
          
          if (isTerminalStatus || isCompleteWithTxHash) {
            if (pollIntervalRef.current) {
              clearInterval(pollIntervalRef.current);
              pollIntervalRef.current = null;
            }
            if (timerIntervalRef.current) {
              clearInterval(timerIntervalRef.current);
              timerIntervalRef.current = null;
            }
            if (balanceCheckIntervalRef.current) {
              clearInterval(balanceCheckIntervalRef.current);
              balanceCheckIntervalRef.current = null;
            }
          }
        }
      }
      
      // Also check blockchain balance periodically during polling
      const now = Date.now();
      if (now - lastBalanceCheckRef.current >= BALANCE_CHECK_INTERVAL_MS) {
        lastBalanceCheckRef.current = now;
        checkBlockchainBalance();
      }
    } catch (err) {
      console.error('Failed to poll payment status:', err);
    }
  }, [paymentId, checkBlockchainBalance]);

  // Fetch payment on mount (no auth required)
  useEffect(() => {
    const fetchPayment = async () => {
      try {
        const response = await fetch(`/api/payments/${paymentId}`);
        const data = await response.json();

        if (!response.ok || !data.success) {
          setError(data.error || 'Payment not found');
          setLoading(false);
          return;
        }

        setPayment(data.payment);
        setPaymentStatus(data.payment.status);
        
        // Auto-select tab based on available payment methods
        const hasStripe = STRIPE_ENABLED && !!data.payment.metadata?.stripe_checkout_url;
        const hasCrypto = !!data.payment.payment_address;
        if (!hasCrypto && hasStripe) {
          setActiveTab('card');
        } else if (!hasCrypto && !hasStripe) {
          setActiveTab('bank');
        }
        
        // Calculate initial time remaining
        if (data.payment.created_at) {
          const remaining = calculateTimeRemaining(data.payment);
          setTimeRemaining(remaining);
        }
        
        // Fetch business info
        if (data.payment.business_id) {
          try {
            const businessResponse = await fetch(`/api/businesses/${data.payment.business_id}`);
            if (businessResponse.ok) {
              const businessData = await businessResponse.json();
              if (businessData.success && businessData.business) {
                setBusiness(businessData.business);
              }
            }
          } catch (err) {
            // Business info is optional, don't fail if we can't get it
            console.error('Failed to fetch business info:', err);
          }
        }
        
        setLoading(false);
      } catch (err) {
        setError('Failed to load payment');
        setLoading(false);
      }
    };

    if (paymentId) {
      fetchPayment();
    }
  }, [paymentId, calculateTimeRemaining]);

  // Start polling and timer when payment is loaded and pending/forwarding
  useEffect(() => {
    const needsPolling = paymentStatus === 'pending' ||
      paymentStatus === 'detected' ||
      paymentStatus === 'forwarding' ||
      ((paymentStatus === 'confirmed' || paymentStatus === 'forwarded') &&
       !payment?.tx_hash && !payment?.forward_tx_hash);
    
    if (payment?.id && needsPolling) {
      // Start polling for payment status
      pollIntervalRef.current = setInterval(() => {
        pollPaymentStatus();
      }, POLL_INTERVAL_MS);

      // Start blockchain balance checking (only if crypto is an option)
      if (hasCryptoOption) {
        checkBlockchainBalance();
        lastBalanceCheckRef.current = Date.now();
        
        balanceCheckIntervalRef.current = setInterval(() => {
          checkBlockchainBalance();
        }, BALANCE_CHECK_INTERVAL_MS);
      }

      // Start countdown timer
      timerIntervalRef.current = setInterval(() => {
        if (payment.created_at) {
          const remaining = calculateTimeRemaining(payment);
          setTimeRemaining(remaining);

          if (remaining === 0 && paymentStatus === 'pending') {
            if (timerIntervalRef.current) {
              clearInterval(timerIntervalRef.current);
              timerIntervalRef.current = null;
            }
          }
        }
      }, 1000);

      // Cleanup on unmount
      return () => {
        if (pollIntervalRef.current) {
          clearInterval(pollIntervalRef.current);
        }
        if (timerIntervalRef.current) {
          clearInterval(timerIntervalRef.current);
        }
        if (balanceCheckIntervalRef.current) {
          clearInterval(balanceCheckIntervalRef.current);
        }
      };
    }
  }, [payment?.id, payment?.created_at, paymentStatus, pollPaymentStatus, calculateTimeRemaining, checkBlockchainBalance, hasCryptoOption]);

  // Auto-redirect when payment is complete and redirect_url is configured
  // Include 'forwarding' status since customer has already paid - they don't need to wait for internal forwarding
  useEffect(() => {
    const isComplete = paymentStatus === 'confirmed' || paymentStatus === 'forwarding' || paymentStatus === 'forwarded';
    const redirectUrl = payment?.metadata?.redirect_url;

    // The API already sanitised it; check again so only an absolute http(s)
    // URL is ever navigated to from here.
    const destination = isComplete && redirectUrl && payment?.id
      ? safeReturnUrl(resolveReturnUrl(redirectUrl, payment.id))
      : null;

    if (destination) {
      // A short beat on the success message, then back to the merchant, the
      // way Stripe Checkout returns to success_url.
      const redirectTimeout = setTimeout(() => {
        window.location.assign(destination);
      }, REDIRECT_DELAY_MS);

      return () => clearTimeout(redirectTimeout);
    }
  }, [paymentStatus, payment?.id, payment?.metadata?.redirect_url]);

  // Format time remaining as MM:SS
  const formatTimeRemaining = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-purple-400 mx-auto"></div>
          <p className="mt-4 text-gray-300">Loading payment...</p>
        </div>
      </div>
    );
  }

  if (error || !payment) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 flex items-center justify-center px-4">
        <div className="max-w-md w-full">
          <div className="bg-gray-800/50 backdrop-blur-sm rounded-2xl shadow-xl p-8 text-center border border-gray-700">
            <svg
              className="mx-auto h-16 w-16 text-red-400"
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path>
            </svg>
            <h3 className="mt-4 text-xl font-semibold text-white">
              Payment Not Found
            </h3>
            <p className="mt-2 text-gray-400">
              {error || 'This payment link is invalid or has expired.'}
            </p>
            <div className="mt-6">
              <Link
                href="/"
                className="inline-flex items-center px-6 py-3 border border-transparent shadow-sm text-sm font-medium rounded-lg text-white bg-purple-600 hover:bg-purple-500 transition-colors"
              >
                Go to Homepage
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Customer's payment is complete once confirmed - forwarding is internal and shouldn't affect their experience
  const isPaymentComplete = paymentStatus === 'confirmed' || paymentStatus === 'forwarding' || paymentStatus === 'forwarded';
  const isPaymentFailed = paymentStatus === 'expired' || paymentStatus === 'failed';
  const isPaymentPending = paymentStatus === 'pending' || paymentStatus === 'detected';

  // The public payment carries the merchant's name; the business lookup is a
  // fallback for a signed-in merchant viewing their own payment.
  const merchantName = payment.merchant_name || business?.name || null;
  // "Back to <merchant>" from a dead checkout: the merchant's cancel_url, else
  // the URL they send completed payments to. Both are sanitised server-side.
  const merchantReturnRaw = payment.metadata?.cancel_url || payment.metadata?.redirect_url || null;
  const merchantReturnUrl = merchantReturnRaw ? resolveReturnUrl(merchantReturnRaw, payment.id) : null;

  // Determine current step for progress indicator
  const getCurrentStep = (): number => {
    if (isPaymentComplete) return 4;
    if (paymentStatus === 'detected') return 3;
    if (copiedField === 'address' || copiedField === 'amount') return 2;
    return 1;
  };
  const currentStep = getCurrentStep();

  // Timer urgency
  const isTimerUrgent = timeRemaining > 0 && timeRemaining < 300; // < 5 minutes

  // Whether to show tabs
  const showTabs = isPaymentPending && [hasCryptoOption, hasCardOption, hasBankOption].filter(Boolean).length > 1;

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900 py-8 px-4">
      <div className="max-w-lg mx-auto">
        {/* Header */}
        <div className="text-center mb-6">
          <Link href="/" className="inline-flex items-center gap-2 text-purple-400 hover:text-purple-300 transition-colors mb-4">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
            <span className="font-semibold">CoinPay</span>
          </Link>
          {merchantName && (
            <p className="text-gray-400 text-sm">Payment to {merchantName}</p>
          )}
          {/* Came from a hosted checkout: let the buyer go back and pick another coin or PayPal. */}
          {(paymentStatus === 'pending' || paymentStatus === 'expired') &&
            /^\/checkout\/cs_[A-Za-z0-9]{16,64}$/.test(payment.metadata?.checkout_url || '') && (
            <Link
              href={payment.metadata!.checkout_url!}
              className="mt-2 inline-block text-sm text-purple-300 hover:text-purple-200 underline"
              data-testid="switch-payment-method"
            >
              Choose a different payment method
            </Link>
          )}
        </div>

        {/* Main Payment Card */}
        <div className="bg-gray-800/50 backdrop-blur-sm rounded-2xl shadow-xl overflow-hidden border border-gray-700">
          {/* Status Header */}
          <div className={`px-6 py-4 ${
            isPaymentComplete ? 'bg-green-500/20 border-b border-green-500/30' :
            isPaymentFailed ? 'bg-red-500/20 border-b border-red-500/30' :
            'bg-purple-500/20 border-b border-purple-500/30'
          }`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                {isPaymentPending && (
                  <div className="animate-spin rounded-full h-6 w-6 border-2 border-purple-400 border-t-transparent"></div>
                )}
                {isPaymentComplete && (
                  <div className="h-6 w-6 rounded-full bg-green-500 flex items-center justify-center">
                    <svg className="h-4 w-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                  </div>
                )}
                {isPaymentFailed && (
                  <div className="h-6 w-6 rounded-full bg-red-500 flex items-center justify-center">
                    <svg className="h-4 w-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </div>
                )}
                <div>
                  <h2 className="text-lg font-semibold text-white">
                    {isPaymentComplete ? 'Payment Complete!' :
                     isPaymentFailed ? (paymentStatus === 'expired' ? 'Payment Expired' : 'Payment Failed') :
                     paymentStatus === 'detected' ? 'Payment Detected!' :
                     'Awaiting Payment'}
                  </h2>
                  {isPaymentPending && (
                    <p className="text-sm text-gray-300">
                      {paymentStatus === 'detected' ? 'Waiting for blockchain confirmation...' :
                       'Send the exact amount below'}
                    </p>
                  )}
                  {isPaymentComplete && (
                    <p className="text-sm text-gray-300">
                      Thank you! Your payment has been received.
                    </p>
                  )}
                </div>
              </div>
              {isPaymentPending && timeRemaining > 0 && (
                <div className="text-right">
                  <div className={`text-2xl font-mono font-bold ${isTimerUrgent ? 'text-red-400 animate-pulse' : 'text-white'}`} data-testid="countdown-timer">
                    {formatTimeRemaining(timeRemaining)}
                  </div>
                  <p className={`text-xs ${isTimerUrgent ? 'text-red-400 font-semibold' : 'text-gray-400'}`}>
                    {isTimerUrgent ? '⚠ expiring soon!' : 'remaining'}
                  </p>
                </div>
              )}
            </div>
            
            {/* Progress bar */}
            {isPaymentPending && timeRemaining > 0 && (
              <div className="mt-3 w-full bg-gray-700 rounded-full h-1.5">
                <div
                  className={`h-1.5 rounded-full transition-all duration-1000 ${
                    paymentStatus === 'detected' ? 'bg-blue-500' : 'bg-purple-500'
                  }`}
                  style={{ width: `${Math.min(100, (timeRemaining / windowSeconds(payment)) * 100)}%` }}
                ></div>
              </div>
            )}
          </div>

          {/* Payment Method Tabs */}
          {showTabs && (
            <div className="flex border-b border-gray-700" data-testid="payment-tabs">
              {hasCryptoOption && (
              <button
                onClick={() => setActiveTab('crypto')}
                className={`flex-1 py-3 px-4 text-sm font-medium transition-colors ${
                  activeTab === 'crypto'
                    ? 'text-purple-400 border-b-2 border-purple-400 bg-purple-500/10'
                    : 'text-gray-400 hover:text-gray-300 hover:bg-gray-700/50'
                }`}
                data-testid="tab-crypto"
              >
                <span className="flex items-center justify-center gap-2">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  Pay with Crypto
                </span>
              </button>
              )}
              {hasCardOption && (
              <button
                onClick={() => setActiveTab('card')}
                className={`flex-1 py-3 px-4 text-sm font-medium transition-colors ${
                  activeTab === 'card'
                    ? 'text-blue-400 border-b-2 border-blue-400 bg-blue-500/10'
                    : 'text-gray-400 hover:text-gray-300 hover:bg-gray-700/50'
                }`}
                data-testid="tab-card"
              >
                <span className="flex items-center justify-center gap-2">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" />
                  </svg>
                  Pay with Card
                </span>
              </button>
              )}
              {hasBankOption && (
                <button
                  onClick={() => setActiveTab('bank')}
                  className={`flex-1 py-3 px-4 text-sm font-medium transition-colors ${
                    activeTab === 'bank'
                      ? 'text-emerald-400 border-b-2 border-emerald-400 bg-emerald-500/10'
                      : 'text-gray-400 hover:text-gray-300 hover:bg-gray-700/50'
                  }`}
                  data-testid="tab-bank"
                >
                  <span className="flex items-center justify-center gap-2">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10l9-6 9 6M5 10v8m4-8v8m6-8v8m4-8v8M3 21h18" />
                    </svg>
                    Pay by Bank
                  </span>
                </button>
              )}
            </div>
          )}

          {/* Payment Progress Steps (crypto only) */}
          {!isPaymentFailed && activeTab === 'crypto' && hasCryptoOption && (
            <div className="px-6 pt-5 pb-0" data-testid="payment-steps">
              <div className="flex items-center justify-between">
                {[
                  { num: 1, label: 'Copy Details' },
                  { num: 2, label: 'Send Crypto' },
                  { num: 3, label: 'Confirming' },
                  { num: 4, label: 'Done' },
                ].map((step, i) => (
                  <div key={step.num} className="flex items-center flex-1">
                    <div className="flex flex-col items-center">
                      <div
                        className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold transition-colors ${
                          currentStep >= step.num
                            ? currentStep === step.num
                              ? 'bg-purple-500 text-white ring-2 ring-purple-400 ring-offset-2 ring-offset-gray-800'
                              : 'bg-green-500 text-white'
                            : 'bg-gray-700 text-gray-400'
                        }`}
                        data-testid={`step-${step.num}`}
                      >
                        {currentStep > step.num ? (
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                          </svg>
                        ) : (
                          step.num
                        )}
                      </div>
                      <span className={`text-xs mt-1 whitespace-nowrap ${
                        currentStep >= step.num ? 'text-purple-300' : 'text-gray-500'
                      }`}>
                        {step.label}
                      </span>
                    </div>
                    {i < 3 && (
                      <div className={`flex-1 h-0.5 mx-2 mt-[-16px] ${
                        currentStep > step.num ? 'bg-green-500' : 'bg-gray-700'
                      }`} />
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="p-6 space-y-6">
            {/* === EXPIRED / FAILED: what now === */}
            {isPaymentFailed && (
              <div className="bg-gray-900/50 rounded-xl p-4 space-y-3" data-testid="checkout-closed">
                <h3 className="text-base font-semibold text-white">This checkout has closed</h3>
                <p className="text-sm text-gray-300">
                  {paymentStatus === 'expired'
                    ? 'The payment window ended before a payment arrived. The price is only held for a limited time, so this checkout cannot be paid any more.'
                    : 'This payment could not be completed and cannot be paid any more.'}
                </p>
                {paymentStatus === 'expired' && hasCryptoOption && (
                  <p className="text-sm text-gray-300">
                    <span className="font-medium text-white">Already sent the exact amount?</span>{' '}
                    Do not send it again. A late payment to this address is still detected and credited,
                    usually within about an hour.
                  </p>
                )}
                <p className="text-sm text-gray-300">
                  To pay, start a new checkout{merchantName ? ` on ${merchantName}` : ' on the merchant\'s site'}.
                  You will get a fresh price and a new address.
                </p>
                {merchantReturnUrl && (
                  <a
                    href={merchantReturnUrl}
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-2 w-full px-6 py-3 bg-purple-600 hover:bg-purple-500 text-white font-medium rounded-xl transition-colors"
                    data-testid="back-to-merchant"
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
                    </svg>
                    {merchantName ? `Back to ${merchantName}` : 'Back to the merchant'}
                  </a>
                )}
              </div>
            )}

            {/* === BANK TAB === */}
            {activeTab === 'bank' && hasBankOption && isPaymentPending && (
              <div className="space-y-6" data-testid="bank-payment-section">
                <div className="text-center">
                  <p className="text-3xl font-bold text-white">
                    ${payment.amount ? parseFloat(payment.amount).toFixed(2) : 'N/A'}
                  </p>
                  <p className="text-sm text-gray-400 mt-1">USD via ACH bank transfer</p>
                </div>
                <AchPayForm
                  endpoint={`/api/payments/${paymentId}/ach`}
                  amountLabel={`$${payment.amount ? parseFloat(payment.amount).toFixed(2) : ''}`}
                />
                {payment.description && (
                  <div className="bg-gray-900/50 rounded-xl p-4">
                    <label className="block text-sm font-medium text-gray-400 mb-1">Description</label>
                    <p className="text-white">{payment.description}</p>
                  </div>
                )}
              </div>
            )}

            {/* === CARD TAB === */}
            {activeTab === 'card' && hasCardOption && isPaymentPending && (
              <div className="space-y-6" data-testid="card-payment-section">
                {/* Amount Display */}
                <div className="text-center">
                  <p className="text-3xl font-bold text-white">
                    ${payment.amount ? parseFloat(payment.amount).toFixed(2) : 'N/A'}
                  </p>
                  <p className="text-sm text-gray-400 mt-1">USD</p>
                </div>

                {/* Pay with Card Button */}
                <a
                  href={payment.metadata!.stripe_checkout_url!}
                  className="block w-full py-4 px-6 bg-blue-600 hover:bg-blue-500 text-white font-semibold rounded-xl text-center transition-colors text-lg"
                  data-testid="pay-with-card-btn"
                >
                  <span className="flex items-center justify-center gap-3">
                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" />
                    </svg>
                    Pay with Card
                  </span>
                </a>

                <div className="text-center">
                  <p className="text-xs text-gray-500">
                    Secure payment powered by Stripe
                  </p>
                </div>

                {/* Description */}
                {payment.description && (
                  <div className="bg-gray-900/50 rounded-xl p-4">
                    <label className="block text-sm font-medium text-gray-400 mb-1">
                      Description
                    </label>
                    <p className="text-white">{payment.description}</p>
                  </div>
                )}
              </div>
            )}

            {/* === CRYPTO TAB === */}
            {activeTab === 'crypto' && hasCryptoOption && (
              <>
                <NearCheckout payment={paymentStatus === 'pending' ? payment : {...payment, blockchain: ''}}>
                {/* Amount Display */}
                <div className="text-center">
                  <div className="flex items-center justify-center gap-3 mb-2">
                    <div className={`w-10 h-10 rounded-full ${getCurrencyColor(payment.blockchain)} flex items-center justify-center`}>
                      <span className="text-white font-bold text-sm">
                        {payment.blockchain.slice(0, 1)}
                      </span>
                    </div>
                    <div>
                      <p className="text-3xl font-bold text-white">
                        {payment.crypto_amount ? parseFloat(payment.crypto_amount).toFixed(8) : 'N/A'}
                      </p>
                      <p className="text-sm text-gray-400">
                        {getCurrencyName(payment.blockchain)}
                      </p>
                    </div>
                  </div>

                  {/* Fee Breakdown */}
                  {payment.metadata?.network_fee_usd ? (
                    <div className="bg-gray-900/50 rounded-lg p-3 mt-2 text-sm">
                      <div className="flex justify-between text-gray-400">
                        <span>Product price:</span>
                        <span>${parseFloat(payment.amount).toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-gray-400">
                        <span>Network fee:</span>
                        <span>${payment.metadata.network_fee_usd.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-white font-medium border-t border-gray-700 pt-2 mt-2">
                        <span>Total:</span>
                        <span>${payment.metadata.total_amount_usd?.toFixed(2) || (parseFloat(payment.amount) + payment.metadata.network_fee_usd).toFixed(2)}</span>
                      </div>
                    </div>
                  ) : (
                    <p className="text-gray-400">
                      ≈ ${payment.amount ? parseFloat(payment.amount).toFixed(2) : 'N/A'} USD
                    </p>
                  )}

                  {payment.crypto_amount && !isPaymentFailed && (
                    <button
                      onClick={() => copyToClipboard(parseFloat(payment.crypto_amount).toFixed(8), 'amount')}
                      className={`mt-3 w-full py-3 px-4 rounded-xl font-medium text-sm flex items-center justify-center gap-2 transition-all ${
                        copiedField === 'amount'
                          ? 'bg-green-500/20 text-green-400 border border-green-500/30'
                          : 'bg-purple-500/20 text-purple-300 border border-purple-500/30 hover:bg-purple-500/30'
                      }`}
                      data-testid="copy-amount-btn"
                    >
                      {copiedField === 'amount' ? (
                        <>
                          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                          </svg>
                          Amount Copied!
                        </>
                      ) : (
                        <>
                          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                          </svg>
                          Copy Amount
                        </>
                      )}
                    </button>
                  )}
                </div>

                {/* QR Code */}
                {payment.payment_address && !isPaymentFailed && (
                  <div className="flex justify-center">
                    <div className="bg-white p-4 rounded-xl">
                      {!qrError ? (
                        <>
                          {!qrLoaded && (
                            <div className="w-48 h-48 flex items-center justify-center">
                              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-purple-600"></div>
                            </div>
                          )}
                          <img
                            key={`qr-${payment.id}`}
                            src={`/api/payments/${payment.id}/qr`}
                            alt="Payment QR Code"
                            className={`w-48 h-48 ${qrLoaded ? '' : 'hidden'}`}
                            onLoad={() => setQrLoaded(true)}
                            onError={() => {
                              setQrError(true);
                              setQrLoaded(false);
                            }}
                          />
                        </>
                      ) : (
                        <div className="w-48 h-48 flex items-center justify-center text-gray-500 text-sm">
                          <div className="text-center">
                            <svg className="w-12 h-12 mx-auto text-gray-400 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                            </svg>
                            <p>QR unavailable</p>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Payment Address */}
                {payment.payment_address && !isPaymentFailed && (
                  <div>
                    <label className="block text-sm font-medium text-gray-400 mb-2">
                      Send to this address:
                    </label>
                    <div className="bg-gray-900/50 rounded-xl p-4">
                      <p className="font-mono text-sm text-white break-all mb-3">
                        {payment.payment_address}
                      </p>
                      <button
                        onClick={() => copyToClipboard(payment.payment_address, 'address')}
                        className={`w-full py-3 px-4 rounded-xl font-medium text-sm flex items-center justify-center gap-2 transition-all ${
                          copiedField === 'address'
                            ? 'bg-green-500/20 text-green-400 border border-green-500/30'
                            : 'bg-purple-600 text-white hover:bg-purple-500'
                        }`}
                        title="Copy address"
                        data-testid="copy-address-btn"
                      >
                        {copiedField === 'address' ? (
                          <>
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                            </svg>
                            Address Copied!
                          </>
                        ) : (
                          <>
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                            </svg>
                            Copy Address
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}

                </NearCheckout>
                {/* Description */}
                {payment.description && (
                  <div className="bg-gray-900/50 rounded-xl p-4">
                    <label className="block text-sm font-medium text-gray-400 mb-1">
                      Description
                    </label>
                    <p className="text-white">{payment.description}</p>
                  </div>
                )}
              </>
            )}

            {/* Transaction Links (for completed payments) */}
            {isPaymentComplete && (payment.tx_hash || payment.forward_tx_hash) && (
              <div className="bg-green-500/10 rounded-xl p-4 space-y-2">
                <h4 className="text-sm font-medium text-green-400 mb-2">Transaction Details</h4>
                {payment.tx_hash && (
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-gray-400">Payment TX:</span>
                    <a
                      href={getExplorerUrl(payment.blockchain, payment.tx_hash)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono text-sm text-purple-400 hover:text-purple-300 flex items-center gap-1"
                    >
                      {payment.tx_hash.slice(0, 8)}...{payment.tx_hash.slice(-6)}
                      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                      </svg>
                    </a>
                  </div>
                )}
                {payment.forward_tx_hash && payment.forward_tx_hash !== payment.tx_hash && (
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-gray-400">Forward TX:</span>
                    <a
                      href={getExplorerUrl(payment.blockchain, payment.forward_tx_hash)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono text-sm text-purple-400 hover:text-purple-300 flex items-center gap-1"
                    >
                      {payment.forward_tx_hash.slice(0, 8)}...{payment.forward_tx_hash.slice(-6)}
                      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                      </svg>
                    </a>
                  </div>
                )}
              </div>
            )}

            {/* Return to Merchant Button (for completed payments with redirect_url) */}
            {isPaymentComplete && payment.metadata?.redirect_url && (
              <div className="text-center">
                <a
                  href={resolveReturnUrl(payment.metadata.redirect_url, payment.id)}
                  className="inline-flex items-center justify-center gap-2 w-full px-6 py-3 bg-purple-600 hover:bg-purple-500 text-white font-medium rounded-xl transition-colors"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
                  </svg>
                  {merchantName ? `Return to ${merchantName}` : 'Return to Merchant'}
                </a>
                <p className="text-xs text-gray-500 mt-2">
                  You will be redirected automatically in a few seconds...
                </p>
              </div>
            )}

            {/* Payment Info */}
            <div className="text-center text-xs text-gray-500 space-y-1">
              <p>Payment ID: {payment.id}</p>
              <p>Created: {new Date(payment.created_at).toLocaleString()}</p>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="mt-6 text-center">
          <p className="text-gray-500 text-sm">
            Powered by{' '}
            <Link href="/" className="text-purple-400 hover:text-purple-300 transition-colors">
              CoinPay
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
