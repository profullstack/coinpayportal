'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Plaid Link, loaded on demand.
 *
 * Link is a script plus an iframe served from cdn.plaid.com, so both are
 * allowlisted in the CSP (`script-src` and `frame-src` in next.config.mjs).
 * Without the `frame-src` entry the script loads, `open()` resolves, and
 * nothing appears — the iframe is blocked by `default-src` with no error the
 * user can act on.
 *
 * Loaded lazily rather than in the page shell: most visits to /finances never
 * link anything, and this is a third-party script on an authenticated money
 * page. It arrives when someone actually asks to connect a bank.
 */

const PLAID_SCRIPT_SRC = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';

interface PlaidHandler {
  open: (statementConnection?: string) => void;
  destroy: () => void;
}

interface PlaidGlobal {
  create: (config: {
    token: string;
    /** Set when an OAuth bank has sent the browser back to finish Link. */
    receivedRedirectUri?: string;
    onSuccess: (publicToken: string, metadata: { institution?: { name?: string } | null }) => void;
    onExit: (error: { display_message?: string; error_message?: string } | null) => void;
  }) => PlaidHandler;
}

declare global {
  interface Window {
    Plaid?: PlaidGlobal;
  }
}

/**
 * An OAuth bank (Chase, Bank of America…) leaves the page for its own site and
 * comes back to PLAID_REDIRECT_URI with `oauth_state_id`; Link must then be
 * reopened with the same token. The token waits in sessionStorage meanwhile.
 */
const PENDING_STATEMENTS = 'coinpay.plaid.statementConnection';
const PENDING_TOKEN_KEY = 'coinpay.plaid.linkToken';

/** Resolves once the Link script has defined `window.Plaid`. */
let scriptPromise: Promise<PlaidGlobal> | null = null;

function loadPlaidScript(): Promise<PlaidGlobal> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Plaid Link is browser-only'));
  }
  if (window.Plaid) return Promise.resolve(window.Plaid);

  // Memoised so two buttons on the same page cannot inject two copies.
  if (!scriptPromise) {
    scriptPromise = new Promise<PlaidGlobal>((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>(`script[src="${PLAID_SCRIPT_SRC}"]`);
      const script = existing ?? document.createElement('script');

      const onLoad = () => {
        if (window.Plaid) resolve(window.Plaid);
        // The usual cause is a CSP that allows the script but not the frame,
        // or an extension blocking it. Say so rather than "undefined".
        else reject(new Error('Plaid Link loaded but did not initialise'));
      };

      script.addEventListener('load', onLoad, { once: true });
      script.addEventListener(
        'error',
        () => {
          scriptPromise = null; // let a later attempt retry
          reject(new Error('Could not load Plaid Link'));
        },
        { once: true },
      );

      if (!existing) {
        script.src = PLAID_SCRIPT_SRC;
        script.async = true;
        document.head.appendChild(script);
      }
    });
  }

  return scriptPromise;
}

export interface UsePlaidLinkOptions {
  /**
   * The page's own header builder, passed in rather than rebuilt here so the
   * two cannot drift apart — a hook that quietly guessed the wrong storage key
   * would 401 on every link with no clue why.
   */
  authHeaders: (extra?: HeadersInit) => HeadersInit;
  /** Called after the connection has been stored server-side. */
  onLinked: (institutionName: string | null, statementConsent?: boolean) => void | Promise<void>;
  onError: (message: string) => void;
}

export interface UsePlaidLink {
  open: (statementConnection?: string) => void;
  /** True from the moment the button is pressed until Link is on screen. */
  starting: boolean;
}

/**
 * Drive the whole link: mint a token, open Link, exchange the result.
 *
 * The public token Link hands back is short-lived and useless on its own; the
 * durable credential is created server-side by the exchange route and never
 * reaches this component.
 */
export function usePlaidLink({ authHeaders, onLinked, onError }: UsePlaidLinkOptions): UsePlaidLink {
  const [starting, setStarting] = useState(false);
  const handlerRef = useRef<PlaidHandler | null>(null);

  // Link leaves an iframe and listeners behind; drop them if the page unmounts
  // while it is open.
  useEffect(() => {
    return () => {
      handlerRef.current?.destroy();
      handlerRef.current = null;
    };
  }, []);

  const start = useCallback(
    (plaid: PlaidGlobal, token: string, receivedRedirectUri?: string, statementConnection?: string) => {
      handlerRef.current?.destroy();
      handlerRef.current = plaid.create({
        token,
        ...(receivedRedirectUri ? { receivedRedirectUri } : {}),
        onSuccess: (publicToken, metadata) => {
          sessionStorage.removeItem(PENDING_TOKEN_KEY);
          sessionStorage.removeItem(PENDING_STATEMENTS);
          void (async () => {
            try {
              const res = await fetch(statementConnection ? '/api/finances/plaid/statements/'+encodeURIComponent(statementConnection) : '/api/finances/plaid/exchange', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(statementConnection ? {action:'enable'} : {
                  publicToken,
                  label: metadata?.institution?.name ?? undefined,
                }),
              });
              const data = await res.json();
              if (!res.ok) {
                onError(typeof data.error === 'string' ? data.error : data.error?.message || 'Could not finish the Plaid link.');
                return;
              }
              await onLinked(data.connection?.label ?? null, Boolean(statementConnection));
            } catch {
              onError('Network error finishing the Plaid link.');
            }
          })();
        },
        onExit: (error) => {
          sessionStorage.removeItem(PENDING_TOKEN_KEY);
          sessionStorage.removeItem(PENDING_STATEMENTS);
          // A plain cancel reports no error, and is not worth a message.
          if (error) onError(error.display_message || error.error_message || 'Plaid link cancelled.');
        },
      });
      handlerRef.current.open();
    },
    [authHeaders, onLinked, onError],
  );

  // Back from an OAuth bank: reopen Link with the token it started with.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('oauth_state_id')) return;
    const token = sessionStorage.getItem(PENDING_TOKEN_KEY);
    if (!token) {
      onError('The bank sent you back, but the Plaid link had expired. Connect the bank again.');
      return;
    }
    const received = window.location.href;
    // Drop the state id from the address bar so a reload does not resume twice.
    url.searchParams.delete('oauth_state_id');
    window.history.replaceState(null, '', url.toString());
    loadPlaidScript()
      .then((plaid) => start(plaid, token, received, sessionStorage.getItem(PENDING_STATEMENTS) ?? undefined))
      .catch((err) => onError(err instanceof Error ? err.message : 'Could not reopen Plaid Link.'));
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = useCallback((statementConnection?: string) => {
    let cancelled = false;
    setStarting(true);

    (async () => {
      try {
        const [plaid, tokenResponse] = await Promise.all([
          loadPlaidScript(),
          fetch(statementConnection ? '/api/finances/plaid/statements/'+encodeURIComponent(statementConnection) : '/api/finances/plaid/link-token', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            ...(statementConnection ? { body: JSON.stringify({action:'link'}) } : {}),
          }),
        ]);

        const tokenData = await tokenResponse.json();
        if (!tokenResponse.ok) {
          onError(typeof tokenData.error === 'string' ? tokenData.error : tokenData.error?.message || 'Could not start a Plaid link.');
          return;
        }
        if (cancelled) return;

        sessionStorage.setItem(PENDING_TOKEN_KEY, tokenData.linkToken);
        if(statementConnection) sessionStorage.setItem(PENDING_STATEMENTS,statementConnection);
        else sessionStorage.removeItem(PENDING_STATEMENTS);
        start(plaid, tokenData.linkToken,undefined,statementConnection);
      } catch (err) {
        onError(err instanceof Error ? err.message : 'Could not open Plaid Link.');
      } finally {
        if (!cancelled) setStarting(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authHeaders, onError, start]);

  return { open: (id?:string) => void open(id), starting };
}
