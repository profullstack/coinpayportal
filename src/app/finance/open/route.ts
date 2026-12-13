import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/server';

export async function GET(req: NextRequest) {
  if (req.headers.get('sec-fetch-user') === '?1') {
    try {
      await getSupabaseAdmin().rpc('finance_ofx_count', { p_event: 'sample_opened_finances' });
    } catch {
      // A metrics outage should never prevent navigation.
    }
  }
  return new NextResponse(null, {
    status: 303,
    headers: { Location: '/finances#statement-files', 'Cache-Control': 'no-store' },
  });
}
