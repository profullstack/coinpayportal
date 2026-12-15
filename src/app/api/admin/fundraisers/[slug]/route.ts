import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireAdmin } from '@/lib/auth/admin-guard';
import { FUNDRAISER_COLUMNS, loadFundraiserBySlug, managerFundraiser, organizerName, type FundraiserRow } from '@/lib/fundraisers/service';
import { notifyOrganizerOfDecision } from '@/lib/fundraisers/notify';
import { reviewTransition, type ReviewAction } from '@/lib/fundraisers/review';

type Ctx = { params: Promise<{ slug: string }> };

/**
 * POST /api/admin/fundraisers/:slug { action: approve | reject | remove | restore, note? }
 * approve: pending_review -> active (public, takes donations)
 * reject:  pending_review -> rejected (organizer may edit and resubmit; note required)
 * remove:  any -> removed (takedown; note required)
 * restore: removed -> pending_review
 * The organizer is emailed on approve, reject and remove.
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  const admin = await requireAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
  const supabase = createClient(url, key);

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Request body must be JSON' }, { status: 400 });
  }
  const action = String(body?.action ?? '') as ReviewAction;
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 1000) || null : null;

  const { slug } = await params;
  const row = await loadFundraiserBySlug(supabase, slug);
  if (!row) return NextResponse.json({ success: false, error: 'Fundraiser not found' }, { status: 404 });

  const t = reviewTransition(row.status, action, note);
  if (!t.ok) return NextResponse.json({ success: false, error: t.error }, { status: t.status });

  const now = new Date().toISOString();
  const update: Record<string, unknown> = {
    status: t.to,
    review_note: note,
    reviewed_at: now,
    reviewed_by: admin.id,
    updated_at: now,
  };
  if (t.to === 'pending_review') update.submitted_at = now;
  const { data, error } = await supabase
    .from('fundraisers')
    .update(update)
    .eq('id', row.id)
    .eq('status', row.status)
    .select(FUNDRAISER_COLUMNS)
    .maybeSingle();
  if (error) {
    console.error('[Fundraisers] review update failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to update fundraiser' }, { status: 500 });
  }
  if (!data) return NextResponse.json({ success: false, error: 'The fundraiser changed meanwhile. Reload.' }, { status: 409 });

  const saved = data as FundraiserRow;
  if (t.notify) await notifyOrganizerOfDecision(supabase, saved, t.notify, note);
  return NextResponse.json({ success: true, fundraiser: managerFundraiser(saved, await organizerName(supabase, saved.business_id)) });
}
