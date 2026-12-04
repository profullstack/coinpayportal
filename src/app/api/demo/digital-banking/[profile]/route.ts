import { getDemo } from '@/lib/digital-banking/examples';

// Deliberately fixture-only. Keep institution files and private connectors out of this route.
export async function GET(_request: Request, context: { params: Promise<{ profile: string }> }) {
  const { profile } = await context.params;
  const snapshot = getDemo(profile);
  return snapshot
    ? Response.json({ mode: 'synthetic-demo', snapshot })
    : Response.json({ error: 'Unknown demo profile' }, { status: 404 });
}
