'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExitOffer } from '@/lib/subscriptions/exit-offer';

/**
 * The exit offer dialog: shown once when a merchant presses Back on /upgrade
 * or on the payment page of a plan checkout.
 *
 * How Back is caught: after the visitor's first tap or key press, the page
 * adds a second history entry for itself. Back then lands on the first entry,
 * still on this page, and the dialog opens. "No thanks" completes the step
 * back they asked for. The entry is only added after a real interaction
 * because browsers skip history entries a page adds on its own.
 *
 * It asks once per browser tab: after it has been shown, Back is never caught
 * again, so nobody is held on the page.
 *
 * The dialog only links to /upgrade with the code filled in. Whether the
 * discount applies, and what it costs, is decided on the server there.
 */

export const EXIT_OFFER_SHOWN_KEY = 'coinpay_exit_offer_shown';
const HISTORY_FLAG = 'coinpayExitOffer';

function alreadyShown(): boolean {
  try {
    return window.sessionStorage.getItem(EXIT_OFFER_SHOWN_KEY) === '1';
  } catch {
    // Storage blocked: fall through and ask, at most once per page load.
    return false;
  }
}

function rememberShown(): void {
  try {
    window.sessionStorage.setItem(EXIT_OFFER_SHOWN_KEY, '1');
  } catch {
    // Nothing to do: the listener is removed for this page load either way.
  }
}

export default function ExitOfferModal({ offer }: { offer: ExitOffer }) {
  const [open, setOpen] = useState(false);
  const accept = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    if (alreadyShown()) return;

    const path = window.location.pathname;
    let added = false;

    // The second history entry, added on the first real interaction.
    function arm() {
      if (added) return;
      added = true;
      try {
        const state = (window.history.state ?? {}) as Record<string, unknown>;
        // Back here after a reload: this entry is already the second one.
        if (state[HISTORY_FLAG]) return;
        window.history.pushState({ ...state, [HISTORY_FLAG]: true }, '', window.location.href);
      } catch {
        // No history access: the page simply behaves as it did before.
      }
    }

    function stop() {
      window.removeEventListener('pointerdown', arm, true);
      window.removeEventListener('keydown', arm, true);
      window.removeEventListener('popstate', onPopState);
    }

    function onPopState() {
      // A step back to another page (the router is already on its way there).
      if (window.location.pathname !== path) return;
      stop();
      rememberShown();
      setOpen(true);
    }

    window.addEventListener('pointerdown', arm, true);
    window.addEventListener('keydown', arm, true);
    window.addEventListener('popstate', onPopState);
    return stop;
  }, []);

  const close = useCallback(() => setOpen(false), []);

  const decline = useCallback(() => {
    setOpen(false);
    // They pressed Back and said no: take them where they were going.
    window.history.back();
  }, []);

  useEffect(() => {
    if (!open) return;
    accept.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4"
      data-testid="exit-offer"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="exit-offer-title"
        aria-describedby="exit-offer-body"
        className="w-full max-w-md rounded-2xl border border-purple-500/40 bg-slate-900 p-6 shadow-2xl"
      >
        <h2 id="exit-offer-title" className="text-xl font-bold text-white">
          Before you go: {offer.percent}% off Professional
        </h2>
        <div id="exit-offer-body">
          <p className="mt-2 text-sm text-gray-300">
            Upgrade now and your next Professional payment is {offer.percent}% off.
          </p>
          <ul className="mt-4 space-y-2">
            {offer.terms.map((term) => (
              <li
                key={term.period}
                className="flex items-baseline justify-between rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm"
              >
                <span className="text-gray-300">{term.name}</span>
                <span>
                  <span className="font-semibold text-white">{term.now}</span>{' '}
                  <span className="text-gray-500">
                    instead of <s>{term.was}</s>
                  </span>
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-gray-500">One use per account. Code {offer.code}, already filled in for you.</p>
        </div>
        <div className="mt-6 flex flex-col gap-2">
          <a
            ref={accept}
            href={offer.href}
            data-testid="exit-offer-accept"
            className="block w-full rounded-lg bg-gradient-to-r from-purple-500 to-pink-500 px-4 py-3 text-center font-semibold text-white hover:from-purple-400 hover:to-pink-400 focus:outline-none focus:ring-2 focus:ring-purple-400"
          >
            Get {offer.percent}% off
          </a>
          <button
            type="button"
            onClick={decline}
            data-testid="exit-offer-decline"
            className="w-full rounded-lg px-4 py-2 text-sm text-gray-400 hover:text-gray-200 focus:outline-none focus:ring-2 focus:ring-purple-400"
          >
            No thanks
          </button>
        </div>
      </div>
    </div>
  );
}
