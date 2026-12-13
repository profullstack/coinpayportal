import Link from 'next/link';
import { NearCheckout } from '@/components/NearCheckout';

export const metadata = {
  title: 'Universal Checkout with NEAR Intents | CoinPay',
  description:
    'Estimate an ETH, SOL or USDC payment for a USDC checkout on Base, Ethereum, Polygon or Solana.',
};

export default function NearPage() {
  return (
    <main className="mx-auto grid min-h-screen max-w-6xl items-start gap-12 px-6 py-16 text-white lg:grid-cols-2 lg:py-24">
      <div className="space-y-7">
        <Link href="/" className="text-sm text-teal-300">
          ← CoinPay
        </Link>
        <p className="mt-10 text-xs font-semibold uppercase tracking-widest text-teal-300">
          Universal Checkout · Beta
        </p>
        <h1 className="text-4xl font-bold tracking-tight sm:text-6xl">
          Pay with ETH or SOL. <span className="text-teal-300">Settle in USDC.</span>
        </h1>
        <p className="text-lg leading-relaxed text-gray-300">
          Open an eligible USDC payment link and choose another network. NEAR Intents converts the funds and
          delivers USDC to the CoinPay payment address.
        </p>
        <p className="text-gray-400">
          Preview a route without connecting a wallet. The invoice sets the receiving network. Routes depend
          on liquidity, location and time left to pay.
        </p>
        <div className="flex flex-wrap gap-5 font-medium">
          <Link href="/dashboard" className="rounded-xl bg-purple-600 px-5 py-3">
            Merchant dashboard
          </Link>
          <Link href="/web-wallet" className="py-3 text-teal-200">
            Compare wallet swaps →
          </Link>
        </div>
        <p className="text-sm leading-relaxed text-gray-400">
          Already hold ETH on Aurora? Follow the{' '}
          <a className="text-teal-200 underline" href="https://doc.aurora.dev/bridge/to-ethereum/">
            Aurora bridge guide
          </a>{' '}
          to move it to your own Ethereum wallet before opening a payment. Never bridge directly to a timed
          deposit address.
        </p>
      </div>
      <div className="space-y-5 lg:pt-14">
        <NearCheckout />
        <p className="text-sm text-gray-400">
          This estimate creates no order. Start payment from a merchant link. Merchant processing fees follow
          the{' '}
          <Link className="underline" href="/pricing">
            CoinPay pricing plan
          </Link>
          .
        </p>
      </div>
    </main>
  );
}
