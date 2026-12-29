/**
 * The server half of /pricing: what is in the HTML before any JavaScript runs.
 *
 * Runs in the node environment on purpose (no window, no document), which is
 * what the server has. The page component is rendered to a string the way the
 * server renders it, with only the Supabase client replaced, so everything from
 * the `subscription_plans` row to the markup is the real code.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { createClient } from '@supabase/supabase-js';
import PricingPage, { dynamic } from './page';

const db = vi.hoisted(() => {
  const state = {
    /** What the plans query resolves to. */
    run: (): Promise<{ data: unknown; error: unknown }> => Promise.resolve({ data: [], error: null }),
  };
  const order = vi.fn(() => state.run());
  const eq = vi.fn(() => ({ order }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  return { state, from, select, eq, order };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({ from: db.from })),
}));

/** `subscription_plans` rows, as the table holds them. */
const ROWS = [
  {
    id: 'starter',
    name: 'Starter',
    description: 'Perfect for testing and small projects',
    price_monthly: 0,
    price_yearly: 0,
    monthly_transaction_limit: null,
    all_chains_supported: true,
    basic_api_access: true,
    advanced_analytics: false,
    custom_webhooks: false,
    white_label: false,
    priority_support: false,
    is_active: true,
    sort_order: 1,
  },
  {
    id: 'professional',
    name: 'Professional',
    description: 'For growing businesses',
    price_monthly: 49,
    price_yearly: 490,
    monthly_transaction_limit: null,
    all_chains_supported: true,
    basic_api_access: true,
    advanced_analytics: true,
    custom_webhooks: true,
    white_label: false,
    priority_support: true,
    is_active: true,
    sort_order: 2,
  },
];

/** The server HTML for /pricing. */
async function serverHtml(): Promise<string> {
  return renderToString(await PricingPage());
}

/** What a reader without JavaScript sees: the HTML with comments and tags removed. */
function visibleText(html: string): string {
  return html
    .replace(/<!--.*?-->/gs, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('/pricing server HTML', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db.state.run = () => Promise.resolve({ data: ROWS, error: null });
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('is rendered per request, so a build without the database still passes', () => {
    expect(dynamic).toBe('force-dynamic');
  });

  it('contains every plan name, its monthly price in dollars and its button text', async () => {
    const html = await serverHtml();

    // Raw HTML: each name in its heading, each price as one unbroken "$N".
    expect(html).toMatch(/<h3[^>]*>Starter<\/h3>/);
    expect(html).toMatch(/<h3[^>]*>Professional<\/h3>/);
    expect(html).toMatch(/<span[^>]*>\$0<\/span>/);
    expect(html).toMatch(/<span[^>]*>\$49<\/span>/);
    expect(html).toMatch(/<a[^>]*href="\/signup"[^>]*>Get Started Free<\/a>/);
    expect(html).toMatch(
      /<a[^>]*href="\/upgrade\?plan=monthly&amp;source=pricing"[^>]*>Upgrade to Professional<\/a>/
    );

    // And as text, in reading order, plan by plan.
    const text = visibleText(html);
    expect(text).toContain(
      'Starter Perfect for testing and small projects $0 /month Free forever Get Started Free'
    );
    expect(text).toContain('Professional For growing businesses $49 /month Upgrade to Professional');
    expect(text.indexOf('Starter Perfect for testing')).toBeLessThan(text.indexOf('Professional For growing'));

    expect(consoleError).not.toHaveBeenCalled();
  });

  it('has no loading state', async () => {
    const html = await serverHtml();

    expect(html).not.toContain('Loading plans...');
    expect(html).not.toContain('animate-spin');
  });

  it('keeps the rest of the page: heading, billing toggle, features and FAQ', async () => {
    const text = visibleText(await serverHtml());

    expect(text).toContain('Simple, Transparent Pricing');
    expect(text).toContain('Monthly');
    expect(text).toContain('Yearly Save 17%');
    expect(text).toContain('0.5% platform fee (50% less!)');
    expect(text).toContain('Unlimited transactions');
    expect(text).toContain('Frequently Asked Questions');
    // Signed-in state is the browser's business: none of it is in the HTML.
    expect(text).not.toContain('Current Plan');
    expect(text).not.toContain('Payment received.');
  });

  it('reads the plans with the same query as GET /api/subscription-plans', async () => {
    await serverHtml();

    expect(createClient).toHaveBeenCalledTimes(1);
    expect(db.from).toHaveBeenCalledWith('subscription_plans');
    expect(db.select).toHaveBeenCalledWith('*');
    expect(db.eq).toHaveBeenCalledWith('is_active', true);
    expect(db.order).toHaveBeenCalledWith('sort_order', { ascending: true });
    expect(db.order).toHaveBeenCalledTimes(1);
  });

  it('renders what the table holds, not a hand-written copy', async () => {
    db.state.run = () =>
      Promise.resolve({
        data: [
          { ...ROWS[0], name: 'Hobby', price_monthly: 7, monthly_transaction_limit: 250 },
          { ...ROWS[1], price_monthly: 129, price_yearly: 1290 },
        ],
        error: null,
      });

    const html = await serverHtml();
    const text = visibleText(html);

    expect(html).toMatch(/<h3[^>]*>Hobby<\/h3>/);
    expect(html).toMatch(/<span[^>]*>\$7<\/span>/);
    expect(html).toMatch(/<span[^>]*>\$129<\/span>/);
    expect(html).not.toMatch(/\$49\b/);
    expect(text).toContain('Up to 250 transactions/month');
    // Only a $0 plan is "free forever".
    expect(text).not.toContain('Free forever');
  });

  describe('when the plans cannot be loaded on the server', () => {
    /** The page as it was before: the loading state, for the browser to fill in. */
    function expectClientFallback(html: string) {
      expect(html).toContain('Loading plans...');
      expect(html).not.toMatch(/\$\d/);
      expect(html).not.toContain('Upgrade to Professional');
    }

    it('falls back to the client fetch on a query error, without throwing', async () => {
      db.state.run = () => Promise.resolve({ data: null, error: { message: 'connection refused' } });

      expectClientFallback(await serverHtml());
      expect(consoleError).toHaveBeenCalled();
    });

    it('falls back when the query rejects', async () => {
      db.state.run = () => Promise.reject(new Error('fetch failed'));

      expectClientFallback(await serverHtml());
    });

    it('falls back when there is no active plan', async () => {
      db.state.run = () => Promise.resolve({ data: [], error: null });

      expectClientFallback(await serverHtml());
    });

    it('falls back, without a query, when the service-role key is missing', async () => {
      vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');

      expectClientFallback(await serverHtml());
      expect(createClient).not.toHaveBeenCalled();
      expect(db.from).not.toHaveBeenCalled();
    });

    it('stops waiting for a database that does not answer', async () => {
      vi.useFakeTimers();
      db.state.run = () => new Promise(() => {});

      const pending = serverHtml();
      await vi.advanceTimersByTimeAsync(3000);

      expectClientFallback(await pending);
    });
  });
});
