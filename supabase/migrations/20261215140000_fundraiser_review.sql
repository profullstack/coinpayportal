-- Fundraisers need an admin's approval before they are public or take money.
--
-- pending_review: new (or edited after approval); visible only to its organizer and admins.
-- rejected:       an admin turned it down with a note; the organizer may edit and resubmit.
-- removed:        taken down by an admin (unchanged).

alter table public.fundraisers drop constraint if exists fundraisers_status_check;
alter table public.fundraisers
  add constraint fundraisers_status_check
  check (status in ('pending_review', 'active', 'paused', 'closed', 'rejected', 'removed'));
alter table public.fundraisers alter column status set default 'pending_review';

alter table public.fundraisers
  add column if not exists review_note text check (review_note is null or char_length(review_note) <= 1000),
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by uuid references public.merchants(id) on delete set null,
  add column if not exists submitted_at timestamptz not null default now();

create index if not exists fundraisers_review_queue_idx on public.fundraisers (status, submitted_at);
