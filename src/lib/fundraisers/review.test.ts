import { describe, expect, it } from 'vitest';
import { reviewTransition } from './review';
import { editNeedsReview, ownerMayChangeStatus } from './validate';

describe('reviewTransition (admin)', () => {
  it('approves only what is in review', () => {
    expect(reviewTransition('pending_review', 'approve', null)).toEqual({ ok: true, to: 'active', notify: 'approved' });
    expect(reviewTransition('rejected', 'approve', null)).toMatchObject({ ok: false, status: 409 });
    expect(reviewTransition('active', 'approve', null)).toMatchObject({ ok: false, status: 409 });
  });
  it('needs a note to reject or remove', () => {
    expect(reviewTransition('pending_review', 'reject', null)).toMatchObject({ ok: false, status: 400 });
    expect(reviewTransition('pending_review', 'reject', 'Add proof of the medical bill')).toEqual({ ok: true, to: 'rejected', notify: 'rejected' });
    expect(reviewTransition('active', 'remove', null)).toMatchObject({ ok: false, status: 400 });
    expect(reviewTransition('active', 'remove', 'Scam report confirmed')).toEqual({ ok: true, to: 'removed', notify: 'removed' });
  });
  it('restores a removed campaign into review, not straight to live', () => {
    expect(reviewTransition('removed', 'restore', null)).toEqual({ ok: true, to: 'pending_review', notify: null });
    expect(reviewTransition('active', 'restore', null)).toMatchObject({ ok: false });
  });
  it('rejects unknown actions', () => {
    expect(reviewTransition('pending_review', 'publish' as never, null)).toMatchObject({ ok: false, status: 400 });
  });
});

describe('ownerMayChangeStatus (organizer)', () => {
  it('cannot make its own campaign public', () => {
    expect(ownerMayChangeStatus('pending_review', 'active')).toBe(false);
    expect(ownerMayChangeStatus('rejected', 'active')).toBe(false);
    expect(ownerMayChangeStatus('removed', 'active')).toBe(false);
    expect(ownerMayChangeStatus('removed', 'pending_review')).toBe(false);
  });
  it('can resubmit, withdraw, and pause/resume/close after approval', () => {
    expect(ownerMayChangeStatus('rejected', 'pending_review')).toBe(true);
    expect(ownerMayChangeStatus('pending_review', 'closed')).toBe(true);
    expect(ownerMayChangeStatus('active', 'paused')).toBe(true);
    expect(ownerMayChangeStatus('paused', 'active')).toBe(true);
    expect(ownerMayChangeStatus('closed', 'active')).toBe(true);
    expect(ownerMayChangeStatus('active', 'removed')).toBe(false);
  });
});

describe('editNeedsReview', () => {
  const current = { title: 'Fix the roof', story: 'Old story', summary: null, goal_usd: 100, image_url: null };
  it('flags donor-facing content changes', () => {
    expect(editNeedsReview(current, { story: 'Send BTC to my other address' })).toBe(true);
    expect(editNeedsReview(current, { image_url: 'https://x.test/b.png' })).toBe(true);
  });
  it('ignores unchanged content and goal/end-date edits', () => {
    expect(editNeedsReview(current, { title: 'Fix the roof', story: 'Old story', summary: null })).toBe(false);
    expect(editNeedsReview(current, { goal_usd: 500, ends_at: null })).toBe(false);
  });
});
