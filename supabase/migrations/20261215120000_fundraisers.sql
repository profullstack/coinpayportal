-- Fundraisers: GoFundMe-style public campaigns.
--
-- A merchant creates a campaign on one of their businesses. Donors give through
-- a hosted checkout session on that business (any coin it can receive, or
-- PayPal), so the money lands in the creator's own wallets exactly like any
-- other CoinPay payment. When the session is paid, fundraiser_credit_donation()
-- marks the donation paid and adds it to the campaign total in one transaction.

create table if not exists public.fundraisers (
  id              uuid primary key default gen_random_uuid(),
  slug            text not null unique check (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$'),
  merchant_id     uuid not null references public.merchants(id) on delete cascade,
  business_id     uuid not null references public.businesses(id) on delete cascade,
  title           text not null check (char_length(title) between 3 and 120),
  summary         text check (summary is null or char_length(summary) <= 280),
  story           text not null default '' check (char_length(story) <= 20000),
  beneficiary     text check (beneficiary is null or char_length(beneficiary) <= 120),
  category        text not null default 'other' check (char_length(category) <= 40),
  image_url       text check (image_url is null or (image_url ~ '^https://' and char_length(image_url) <= 1000)),
  goal_usd        numeric(14,2) not null check (goal_usd >= 1 and goal_usd <= 100000000),
  raised_usd      numeric(14,2) not null default 0,
  donation_count  integer not null default 0,
  status          text not null default 'active' check (status in ('active', 'paused', 'closed', 'removed')),
  ends_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists fundraisers_merchant_idx on public.fundraisers (merchant_id, created_at desc);
create index if not exists fundraisers_public_idx on public.fundraisers (status, updated_at desc);

create table if not exists public.fundraiser_donations (
  id                   uuid primary key default gen_random_uuid(),
  fundraiser_id        uuid not null references public.fundraisers(id) on delete cascade,
  checkout_session_id  text not null unique,
  amount_usd           numeric(14,2) not null check (amount_usd > 0),
  donor_name           text check (donor_name is null or char_length(donor_name) <= 80),
  donor_email          text not null check (char_length(donor_email) <= 320),
  message              text check (message is null or char_length(message) <= 500),
  is_anonymous         boolean not null default false,
  status               text not null default 'pending' check (status in ('pending', 'paid')),
  paid_method          text,
  created_at           timestamptz not null default now(),
  paid_at              timestamptz
);

create index if not exists fundraiser_donations_wall_idx
  on public.fundraiser_donations (fundraiser_id, status, paid_at desc);

create table if not exists public.fundraiser_updates (
  id             uuid primary key default gen_random_uuid(),
  fundraiser_id  uuid not null references public.fundraisers(id) on delete cascade,
  body           text not null check (char_length(body) between 1 and 5000),
  created_at     timestamptz not null default now()
);

create index if not exists fundraiser_updates_idx on public.fundraiser_updates (fundraiser_id, created_at desc);

-- Service role only: every read and write goes through the API.
alter table public.fundraisers enable row level security;
alter table public.fundraiser_donations enable row level security;
alter table public.fundraiser_updates enable row level security;
revoke all on public.fundraisers, public.fundraiser_donations, public.fundraiser_updates from public, anon, authenticated;
grant select, insert, update, delete on public.fundraisers, public.fundraiser_donations, public.fundraiser_updates to service_role;

-- Credit a paid checkout session to its fundraiser. Idempotent: the donation
-- flips pending -> paid at most once, and only that flip adds to the total.
-- The session must be paid and belong to the fundraiser's own business, so a
-- payment on some other business cannot inflate a campaign.
create or replace function public.fundraiser_credit_donation(p_session_id text)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_donation record;
  v_session  record;
begin
  select d.id, d.fundraiser_id, f.business_id
    into v_donation
    from public.fundraiser_donations d
    join public.fundraisers f on f.id = d.fundraiser_id
   where d.checkout_session_id = p_session_id
     and d.status = 'pending'
   for update of d;
  if not found then
    return false;
  end if;

  select id, business_id, status, amount, currency, paid_method
    into v_session
    from public.checkout_sessions
   where id = p_session_id;
  if not found or v_session.status <> 'paid' or v_session.business_id <> v_donation.business_id
     or v_session.currency <> 'USD' then
    return false;
  end if;

  update public.fundraiser_donations
     set status = 'paid',
         amount_usd = v_session.amount,
         paid_method = v_session.paid_method,
         paid_at = now()
   where id = v_donation.id;

  update public.fundraisers
     set raised_usd = raised_usd + v_session.amount,
         donation_count = donation_count + 1,
         updated_at = now()
   where id = v_donation.fundraiser_id;

  return true;
end;
$$;

revoke all on function public.fundraiser_credit_donation(text) from public, anon, authenticated;
grant execute on function public.fundraiser_credit_donation(text) to service_role;
