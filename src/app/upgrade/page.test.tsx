/**
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

/**
 * /upgrade wires the Back-button offer in: it asks for the offer for the
 * signed-in merchant and the page's query, and renders the dialog component
 * only when there is one. What the offer is, and who gets it, is covered in
 * lib/subscriptions/exit-offer.test.ts; the dialog in ExitOfferModal.test.tsx.
 */

vi.mock('@profullstack/checkout/checkout.css', () => ({}));
vi.mock('@profullstack/checkout/react', () => ({
  Checkout: ({ view }: { view: { code?: string } }) => <div data-testid="checkout-form">code:{view.code ?? ''}</div>,
}));
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ cookie: 'token=abc' })),
}));
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));
vi.mock('@/components/ExitOfferModal', () => ({
  default: ({ offer }: { offer: { href: string } }) => <div data-testid="exit-offer-mounted">{offer.href}</div>,
}));
vi.mock('@/lib/subscriptions/upgrade', () => ({
  upgradeAccountForPage: vi.fn(),
  upgradeCheckout: vi.fn(() => ({ view: ({ query }: { query: Record<string, string> }) => ({ code: query.code ?? '' }) })),
  upgradeSignInUrl: vi.fn(() => '/login?redirect=%2Fupgrade'),
}));
vi.mock('@/lib/subscriptions/exit-offer', () => ({
  exitOfferForUpgradePage: vi.fn(),
}));

import UpgradePage from './page';
import { exitOfferForUpgradePage } from '@/lib/subscriptions/exit-offer';
import { upgradeAccountForPage } from '@/lib/subscriptions/upgrade';

const merchant = { id: '11111111-1111-4111-8111-111111111111', email: 'buyer@example.com' };
const OFFER = {
  code: 'STAY50',
  percent: 50,
  href: '/upgrade?option=monthly&code=STAY50&source=exit-offer',
  terms: [],
};

beforeEach(() => {
  vi.mocked(upgradeAccountForPage).mockResolvedValue(merchant);
  vi.mocked(exitOfferForUpgradePage).mockResolvedValue(null);
});

describe('/upgrade', () => {
  it('mounts the Back-button offer for a merchant who can have it', async () => {
    vi.mocked(exitOfferForUpgradePage).mockResolvedValue(OFFER);
    const query = { plan: 'monthly', source: 'pricing' };

    render(await UpgradePage({ searchParams: Promise.resolve(query) }));

    expect(screen.getByTestId('checkout-form')).toBeInTheDocument();
    expect(screen.getByTestId('exit-offer-mounted')).toHaveTextContent(OFFER.href);
    expect(exitOfferForUpgradePage).toHaveBeenCalledWith(merchant.id, query);
  });

  it('mounts nothing extra when there is no offer', async () => {
    render(await UpgradePage({ searchParams: Promise.resolve({ code: 'STAY50' }) }));

    expect(screen.getByTestId('checkout-form')).toHaveTextContent('code:STAY50');
    expect(screen.queryByTestId('exit-offer-mounted')).not.toBeInTheDocument();
  });

  it('sends a signed-out visitor to sign in before asking about any offer', async () => {
    vi.mocked(upgradeAccountForPage).mockResolvedValue(null);

    await expect(UpgradePage({ searchParams: Promise.resolve({}) })).rejects.toThrow('redirect:/login?redirect=%2Fupgrade');
    expect(exitOfferForUpgradePage).not.toHaveBeenCalled();
  });
});
