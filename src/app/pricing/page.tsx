import { loadPlansForPricingPage } from '@/lib/subscriptions/public-plans';
import PricingClient from './PricingClient';

// Rendered per request, like /blog and /fund: the plans come from the database,
// and the build has no service-role key to read it with, so a prerender could
// only ever bake in the loading state.
export const dynamic = 'force-dynamic';

/**
 * /pricing.
 *
 * The plans are loaded here, on the server, so every plan's name and price is
 * in the HTML this page sends: readable without JavaScript, by search engines
 * and by agents. PricingClient then adds what needs the browser: the
 * monthly/yearly toggle, the signed-in state and the upgrade links.
 *
 * If the load fails, `initialPlans` is null and PricingClient fetches the plans
 * from /api/subscription-plans itself, which is what this page always did
 * before.
 */
export default async function PricingPage() {
  const initialPlans = await loadPlansForPricingPage();

  return <PricingClient initialPlans={initialPlans} />;
}
