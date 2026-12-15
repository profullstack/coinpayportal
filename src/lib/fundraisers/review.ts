/** Admin review decisions. Pure, so the rules are unit-tested. */

export type ReviewAction = 'approve' | 'reject' | 'remove' | 'restore';

export type ReviewTransition =
  | { ok: true; to: 'active' | 'rejected' | 'removed' | 'pending_review'; notify: 'approved' | 'rejected' | 'removed' | null }
  | { ok: false; status: number; error: string };

export function reviewTransition(from: string, action: ReviewAction, note: string | null): ReviewTransition {
  switch (action) {
    case 'approve':
      if (from !== 'pending_review') return { ok: false, status: 409, error: `Only a fundraiser in review can be approved (this one is ${from})` };
      return { ok: true, to: 'active', notify: 'approved' };
    case 'reject':
      if (from !== 'pending_review') return { ok: false, status: 409, error: `Only a fundraiser in review can be rejected (this one is ${from})` };
      if (!note) return { ok: false, status: 400, error: 'A note for the organizer is required when rejecting' };
      return { ok: true, to: 'rejected', notify: 'rejected' };
    case 'remove':
      if (from === 'removed') return { ok: false, status: 409, error: 'Already removed' };
      if (!note) return { ok: false, status: 400, error: 'A reason is required when removing' };
      return { ok: true, to: 'removed', notify: 'removed' };
    case 'restore':
      if (from !== 'removed') return { ok: false, status: 409, error: 'Only a removed fundraiser can be restored' };
      return { ok: true, to: 'pending_review', notify: null };
    default:
      return { ok: false, status: 400, error: 'action must be approve, reject, remove or restore' };
  }
}
