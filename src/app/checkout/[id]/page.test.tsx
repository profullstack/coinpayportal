/**
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Suspense } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import HostedCheckoutPage from './page';

/**
 * The hosted payment page and the Back-button offer: only a session whose
 * public view carries an offer (an open CoinPay plan checkout) gets the dialog.
 */

const ID = 'cs_abcdefghijklmnopqrstuvwx';

const OFFER = {
  code: 'STAY50',
  percent: 50,
  href: '/upgrade?option=monthly&code=STAY50&source=exit-offer',
  terms: [
    { period: 'monthly', name: 'Monthly', was: '$49', now: '$24.50' },
    { period: 'yearly', name: 'Yearly', was: '$490', now: '$245' },
  ],
};

const session = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  status: 'open',
  amount: 49,
  currency: 'USD',
  description: 'Professional Plan - Monthly Subscription',
  property: 'coinpayportal.com',
  merchant_name: 'CoinPay',
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  methods: [{ code: 'USDC_POL', group: 'stablecoin', ticker: 'USDC', chain: 'Polygon', label: 'USDC on Polygon' }],
  current: null,
  success_url: null,
  cancel_url: 'https://coinpayportal.com/pricing',
  paid_method: null,
  ...overrides,
});

function serve(view: Record<string, unknown>) {
  vi.spyOn(global, 'fetch').mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, session: view }),
  } as Response);
}

async function renderPage() {
  const params = Promise.resolve({ id: ID });
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <HostedCheckoutPage params={params} />
      </Suspense>
    );
    await params;
  });
  await screen.findByTestId('checkout-amount');
}

async function pressBack() {
  await act(async () => {
    const landed = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
    window.history.back();
    await landed;
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `/checkout/${ID}`);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hosted checkout: the Back-button offer', () => {
  it('offers the discount when the buyer presses Back on an open plan checkout', async () => {
    serve(session({ offer: OFFER }));
    await renderPage();
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    await pressBack();

    expect(screen.getByRole('dialog', { name: 'Before you go: 50% off Professional' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Get 50% off' })).toHaveAttribute(
      'href',
      '/upgrade?option=monthly&code=STAY50&source=exit-offer'
    );
    // The checkout itself is untouched underneath.
    expect(screen.getByTestId('checkout-amount')).toHaveTextContent('$49.00');
    expect(screen.getByTestId('checkout-method-USDC_POL')).toBeInTheDocument();
  });

  it('adds no history entry and shows nothing for a checkout without an offer', async () => {
    serve(session());
    const pushState = vi.spyOn(window.history, 'pushState');
    await renderPage();

    fireEvent.pointerDown(document.body);
    expect(pushState).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
  });

  it('shows nothing on a paid checkout, even if an offer came with it', async () => {
    serve(session({ status: 'paid', methods: [], offer: OFFER }));
    const pushState = vi.spyOn(window.history, 'pushState');
    await renderPage();

    fireEvent.pointerDown(document.body);
    expect(pushState).not.toHaveBeenCalled();
    expect(screen.getByTestId('checkout-paid')).toBeInTheDocument();
  });
});
