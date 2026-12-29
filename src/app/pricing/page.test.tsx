/**
 * @vitest-environment jsdom
 */

/**
 * The interactive half of /pricing (PricingClient). The server half, and the
 * HTML it sends, is covered in page.server.test.tsx.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import PricingClient from './PricingClient';
import { authFetch } from '@/lib/auth/client';

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('@/lib/auth/client', () => ({
  authFetch: vi.fn(),
}));

const plansResponse = {
  success: true,
  plans: [
    {
      id: 'starter',
      name: 'Starter',
      description: 'Start free',
      pricing: { monthly: 0, yearly: null },
      limits: { monthly_transactions: 100, is_unlimited: false },
      features: {
        all_chains_supported: true,
        basic_api_access: true,
        advanced_analytics: false,
        custom_webhooks: false,
        white_label: false,
        priority_support: false,
      },
    },
    {
      id: 'professional',
      name: 'Professional',
      description: 'For growing teams',
      pricing: { monthly: 49, yearly: 490 },
      limits: { monthly_transactions: null, is_unlimited: true },
      features: {
        all_chains_supported: true,
        basic_api_access: true,
        advanced_analytics: true,
        custom_webhooks: true,
        white_label: true,
        priority_support: true,
      },
    },
  ],
};

const entitlementsResult = {
  response: { ok: true } as Response,
  data: {
    success: true,
    entitlements: {
      plan: { id: 'starter', name: 'Starter' },
      usage: {
        transactions_this_month: 12,
        transaction_limit: 100,
        transactions_remaining: 88,
        is_unlimited: false,
      },
      status: 'active',
    },
  },
};

/** Calls the page made to the plans API. */
function plansFetches() {
  return vi.mocked(global.fetch).mock.calls.filter(([url]) => String(url).includes('/api/subscription-plans'));
}

describe('PricingPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => plansResponse,
    } as Response);

    vi.mocked(authFetch).mockImplementation(async (url) => {
      if (url === '/api/entitlements') {
        return entitlementsResult;
      }

      throw new Error(`Unexpected authFetch URL: ${url}`);
    });
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('links the upgrade button to the upgrade page with the chosen billing period', async () => {
    render(<PricingClient />);

    const upgrade = await screen.findByRole('link', { name: /upgrade to professional/i });
    expect(upgrade).toHaveAttribute('href', '/upgrade?plan=monthly&source=pricing');

    fireEvent.click(screen.getByRole('button', { name: /yearly/i }));
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /upgrade to professional/i })).toHaveAttribute(
        'href',
        '/upgrade?plan=yearly&source=pricing'
      );
    });

    // The page no longer opens the checkout itself: /upgrade does.
    expect(authFetch).not.toHaveBeenCalledWith('/api/subscriptions/checkout', expect.anything(), expect.anything());
    expect(mockPush).not.toHaveBeenCalled();
  });

  describe('with plans from the server (initialPlans)', () => {
    it('shows every plan name and price on the first render, with no loading state', () => {
      // A signed-out visitor: the entitlements check never resolves to a plan.
      vi.mocked(authFetch).mockResolvedValue(null);

      render(<PricingClient initialPlans={plansResponse.plans} />);

      // Synchronous assertions on purpose: nothing has been awaited, so this is
      // what the first render shows.
      expect(screen.queryByText('Loading plans...')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 3, name: 'Starter' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 3, name: 'Professional' })).toBeInTheDocument();
      expect(screen.getByText('$0')).toBeInTheDocument();
      expect(screen.getByText('$49')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Get Started Free' })).toHaveAttribute('href', '/signup');
      expect(screen.getByRole('link', { name: 'Upgrade to Professional' })).toHaveAttribute(
        'href',
        '/upgrade?plan=monthly&source=pricing'
      );
    });

    it('does not fetch the plans a second time', async () => {
      render(<PricingClient initialPlans={plansResponse.plans} />);

      // Let the mount effect and the entitlements check finish.
      await screen.findByText('Current Plan', { selector: 'p' });

      expect(plansFetches()).toHaveLength(0);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('still checks who is signed in and marks their current plan', async () => {
      render(<PricingClient initialPlans={plansResponse.plans} />);

      expect(authFetch).toHaveBeenCalledWith('/api/entitlements', {});

      // The usage banner and the disabled button on the plan they already have.
      expect(await screen.findByText('12 / 100 transactions')).toBeInTheDocument();
      expect(screen.getByText('88 transactions remaining this month')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Current Plan' })).toBeDisabled();
      expect(screen.queryByRole('link', { name: 'Get Started Free' })).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Upgrade to Professional' })).toBeInTheDocument();
    });

    it('switches to yearly prices with the toggle', () => {
      vi.mocked(authFetch).mockResolvedValue(null);

      render(<PricingClient initialPlans={plansResponse.plans} />);

      expect(screen.getByText('$49')).toBeInTheDocument();
      expect(screen.queryByText(/Billed annually/)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /yearly/i }));

      // 490 / 12, shown per month, plus the yearly total.
      expect(screen.getByText('$41')).toBeInTheDocument();
      expect(screen.queryByText('$49')).not.toBeInTheDocument();
      expect(screen.getByText('Billed annually ($490/year)')).toBeInTheDocument();
      // The free plan has no yearly price: it stays as it was.
      expect(screen.getByText('$0')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Upgrade to Professional' })).toHaveAttribute(
        'href',
        '/upgrade?plan=yearly&source=pricing'
      );

      fireEvent.click(screen.getByRole('button', { name: /monthly/i }));

      expect(screen.getByText('$49')).toBeInTheDocument();
      expect(screen.queryByText(/Billed annually/)).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Upgrade to Professional' })).toHaveAttribute(
        'href',
        '/upgrade?plan=monthly&source=pricing'
      );
    });

    it('shows the just-upgraded banner when back from checkout', async () => {
      window.history.replaceState({}, '', '/pricing?upgraded=1');

      render(<PricingClient initialPlans={plansResponse.plans} />);

      expect(await screen.findByTestId('upgrade-success')).toHaveTextContent(
        'Payment received. Your Professional plan is active.'
      );
    });

    it('shows no just-upgraded banner on a plain visit', async () => {
      render(<PricingClient initialPlans={plansResponse.plans} />);

      await screen.findByText('Current Plan', { selector: 'p' });
      expect(screen.queryByTestId('upgrade-success')).not.toBeInTheDocument();
    });

    it('hydrates the server HTML without a mismatch', async () => {
      vi.mocked(authFetch).mockResolvedValue(null);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const uncaught = vi.fn();
      window.addEventListener('error', uncaught);

      try {
        const container = document.createElement('div');
        document.body.appendChild(container);
        container.innerHTML = renderToString(<PricingClient initialPlans={plansResponse.plans} />);
        expect(container.textContent).toContain('$49');

        render(<PricingClient initialPlans={plansResponse.plans} />, { container, hydrate: true });

        // The toggle works on the hydrated markup, so React attached to it
        // rather than throwing it away.
        fireEvent.click(screen.getByRole('button', { name: /yearly/i }));
        expect(await screen.findByText('$41')).toBeInTheDocument();

        const hydrationErrors = errors.mock.calls
          .map((args) => args.map(String).join(' '))
          .filter((message) => /hydrat|did(?: not|n't) match/i.test(message));
        expect(hydrationErrors).toEqual([]);
        expect(uncaught).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('error', uncaught);
        errors.mockRestore();
      }
    });
  });

  describe('without plans from the server (fallback)', () => {
    it.each([
      ['no initialPlans prop', undefined],
      ['initialPlans null', null],
      ['initialPlans empty', []],
    ])('shows the loading state, then fetches the plans itself: %s', async (_label, initialPlans) => {
      render(<PricingClient initialPlans={initialPlans} />);

      expect(screen.getByText('Loading plans...')).toBeInTheDocument();
      expect(screen.queryByText('$49')).not.toBeInTheDocument();

      expect(await screen.findByRole('heading', { level: 3, name: 'Professional' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 3, name: 'Starter' })).toBeInTheDocument();
      expect(screen.getByText('$0')).toBeInTheDocument();
      expect(screen.getByText('$49')).toBeInTheDocument();
      expect(screen.queryByText('Loading plans...')).not.toBeInTheDocument();

      expect(plansFetches()).toHaveLength(1);
      expect(global.fetch).toHaveBeenCalledWith('/api/subscription-plans');
    });

    it('switches to yearly prices with the toggle', async () => {
      render(<PricingClient />);

      expect(await screen.findByText('$49')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /yearly/i }));

      expect(screen.getByText('$41')).toBeInTheDocument();
      expect(screen.getByText('Billed annually ($490/year)')).toBeInTheDocument();
    });
  });
});
