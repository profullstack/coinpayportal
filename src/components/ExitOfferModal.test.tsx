/**
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ExitOfferModal, { EXIT_OFFER_SHOWN_KEY } from './ExitOfferModal';

const OFFER = {
  code: 'STAY50',
  percent: 50,
  href: '/upgrade?option=monthly&code=STAY50&source=exit-offer',
  terms: [
    { period: 'monthly' as const, name: 'Monthly', was: '$49', now: '$24.50' },
    { period: 'yearly' as const, name: 'Yearly', was: '$490', now: '$245' },
  ],
};

/** The browser's Back button: jsdom delivers popstate on a later task. */
async function pressBack() {
  await act(async () => {
    const landed = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
    window.history.back();
    await landed;
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState({ page: 'upgrade' }, '', '/upgrade?plan=monthly');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ExitOfferModal', () => {
  it('shows nothing until Back is pressed', () => {
    render(<ExitOfferModal offer={OFFER} />);
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
  });

  it('adds one history entry for the page, and only after the visitor has interacted', () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    render(<ExitOfferModal offer={OFFER} />);
    expect(pushState).not.toHaveBeenCalled();

    fireEvent.pointerDown(document.body);
    expect(pushState).toHaveBeenCalledTimes(1);
    // The same page, and the state the page already had is kept.
    const [state, , url] = pushState.mock.calls[0];
    expect(state).toEqual({ page: 'upgrade', coinpayExitOffer: true });
    expect(String(url)).toContain('/upgrade?plan=monthly');

    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document.body, { key: 'a' });
    expect(pushState).toHaveBeenCalledTimes(1);
  });

  it('opens on Back, with both prices and the link that applies the code', async () => {
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    await pressBack();

    const dialog = screen.getByRole('dialog', { name: 'Before you go: 50% off Professional' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent('Monthly$24.50 instead of $49');
    expect(dialog).toHaveTextContent('Yearly$245 instead of $490');
    expect(dialog).toHaveTextContent('One use per account.');
    const accept = screen.getByRole('link', { name: 'Get 50% off' });
    expect(accept).toHaveAttribute('href', '/upgrade?option=monthly&code=STAY50&source=exit-offer');
    expect(accept).toHaveFocus();
    // Still on the page they were on.
    expect(window.location.pathname).toBe('/upgrade');
    expect(window.sessionStorage.getItem(EXIT_OFFER_SHOWN_KEY)).toBe('1');
  });

  it('arms on a key press too', async () => {
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.keyDown(document.body, { key: 'Tab' });
    await pressBack();
    expect(screen.getByTestId('exit-offer')).toBeInTheDocument();
  });

  it('"No thanks" closes it and completes the step back', async () => {
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    await pressBack();

    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'No thanks' }));
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('Escape and a click outside close it without leaving the page', async () => {
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    await pressBack();
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
    expect(back).not.toHaveBeenCalled();
  });

  it('closes on a click on the backdrop, but not on a click inside the dialog', async () => {
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    await pressBack();

    fireEvent.click(screen.getByRole('dialog'));
    expect(screen.getByTestId('exit-offer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('exit-offer'));
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
  });

  it('asks once per tab: after it has been shown, Back is never caught again', async () => {
    const first = render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    await pressBack();
    expect(screen.getByTestId('exit-offer')).toBeInTheDocument();
    first.unmount();

    const pushState = vi.spyOn(window.history, 'pushState');
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    expect(pushState).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
  });

  it('ignores a step back that has already left for another page', () => {
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    // The router has moved the URL to the previous page before popstate fires.
    window.history.replaceState({}, '', '/pricing');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.queryByTestId('exit-offer')).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(EXIT_OFFER_SHOWN_KEY)).toBeNull();
  });

  it('does not add a second entry when the page reloads on the one it added', () => {
    window.history.replaceState({ coinpayExitOffer: true }, '', '/upgrade?plan=monthly');
    const pushState = vi.spyOn(window.history, 'pushState');
    render(<ExitOfferModal offer={OFFER} />);
    fireEvent.pointerDown(document.body);
    expect(pushState).not.toHaveBeenCalled();
  });

  it('removes its listeners when the page goes away', () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    const { unmount } = render(<ExitOfferModal offer={OFFER} />);
    unmount();
    fireEvent.pointerDown(document.body);
    expect(pushState).not.toHaveBeenCalled();
  });
});
