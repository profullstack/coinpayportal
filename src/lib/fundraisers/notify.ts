import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email';
import { escapeHtml, escapeUrl } from '@/lib/email/escape';
import { OPS_ALERT_FROM, sendOpsAlert } from '@/lib/ops/alerts';
import { appUrl, type FundraiserRow } from './service';

/**
 * Review notifications. Failures are logged, never thrown: a missed email must
 * not fail the request that created or decided the campaign (the admin queue
 * at /admin/fundraisers is the source of truth).
 */

export async function notifyAdminsOfSubmission(
  supabase: SupabaseClient,
  row: FundraiserRow,
  organizer: string | null
): Promise<void> {
  try {
    const queue = `${appUrl()}/admin/fundraisers`;
    await sendOpsAlert(supabase, {
      key: `fundraiser-review:${row.id}:${row.submitted_at}`,
      throttleMs: 60 * 60 * 1000,
      subject: `Fundraiser to review: ${row.title}`.slice(0, 200),
      html: `
        <p>A fundraiser is waiting for review.</p>
        <p><strong>${escapeHtml(row.title)}</strong><br/>
        Organizer: ${escapeHtml(organizer ?? 'unknown')}<br/>
        Goal: $${escapeHtml(Number(row.goal_usd).toLocaleString('en-US'))}<br/>
        Beneficiary: ${escapeHtml(row.beneficiary ?? '-')}</p>
        <p>${escapeHtml((row.summary || row.story || '').slice(0, 600))}</p>
        <p><a href="${escapeUrl(queue)}">Open the review queue</a></p>`,
    });
  } catch (e) {
    console.error('[Fundraisers] admin notification failed:', e);
  }
}

export async function notifyOrganizerOfDecision(
  supabase: SupabaseClient,
  row: FundraiserRow,
  decision: 'approved' | 'rejected' | 'removed',
  note: string | null
): Promise<void> {
  try {
    const { data: merchant } = await supabase.from('merchants').select('email').eq('id', row.merchant_id).maybeSingle();
    const to = typeof merchant?.email === 'string' ? merchant.email : null;
    if (!to) return;
    const page = `${appUrl()}/fund/${row.slug}`;
    const manage = `${page}/manage`;
    const subject =
      decision === 'approved'
        ? `Your fundraiser is live: ${row.title}`
        : decision === 'rejected'
          ? `Your fundraiser needs changes: ${row.title}`
          : `Your fundraiser was removed: ${row.title}`;
    const body =
      decision === 'approved'
        ? `<p>Good news: <strong>${escapeHtml(row.title)}</strong> was approved and is now public and taking donations.</p>
           <p>Share it: <a href="${escapeUrl(page)}">${escapeHtml(page)}</a></p>`
        : decision === 'rejected'
          ? `<p><strong>${escapeHtml(row.title)}</strong> was not approved yet.</p>
             ${note ? `<p>Reviewer note: ${escapeHtml(note)}</p>` : ''}
             <p>Edit it and resubmit from <a href="${escapeUrl(manage)}">your fundraiser page</a>.</p>`
          : `<p><strong>${escapeHtml(row.title)}</strong> was removed by CoinPay and is no longer public.</p>
             ${note ? `<p>Reason: ${escapeHtml(note)}</p>` : ''}
             <p>Reply to this email if you think this is a mistake.</p>`;
    const result = await sendEmail({ to, from: OPS_ALERT_FROM, replyTo: 'support@coinpayportal.com', subject: subject.slice(0, 200), html: body });
    if (!result.success) console.error('[Fundraisers] organizer email failed:', result.error);
  } catch (e) {
    console.error('[Fundraisers] organizer notification failed:', e);
  }
}
