-- x402 v2 settlement binding, agent-wallet scoping, and atomic spend reservations.
--
-- Additive and safe to apply ahead of the code that uses it: every new column
-- is nullable or defaulted, the new function and table are unused by older
-- code, and the per-business unique index is strictly weaker than the global
-- one it replaces, so no existing row can violate it.

-- ─── 1. Bind settlement to the verified authorization ─────────────────────────
--
-- /verify stores a canonical digest of exactly what it verified (chain, asset,
-- from, to, value, validAfter, validBefore, nonce, signature). /settle refuses
-- any authorization whose digest differs, so the transfer the relayer
-- broadcasts is the one that was verified and priced, never a substitute that
-- merely shares its nonce.
alter table public.x402_payments
  add column if not exists authorization_digest text;

comment on column public.x402_payments.authorization_digest is
  'x402 v2 only: sha256 over the canonical verified EIP-3009 authorization + '
  'signature. Settlement must present an authorization with this exact digest.';


-- ─── 2. Agent wallets belong to one business ──────────────────────────────────
--
-- The address used to be unique across every business and settlement looked an
-- agent up by address alone, so one merchant could register (and pause or
-- revoke) any payer address and affect that payer's settlements with every
-- other merchant. Limits are a per-merchant policy: unique per business, and
-- settlement looks up only the settling business's agents.
drop index if exists public.agent_wallets_address_key;

create unique index if not exists agent_wallets_business_address_key
  on public.agent_wallets (business_id, address);

comment on column public.agent_wallets.address is
  'Payer address. Unique per business; settlement looks an agent up by '
  '(settling business, payer address).';

-- When the registrant proved control of the address by signing a challenge.
-- Null on rows created before proofs were required; those stay valid because
-- they can only ever affect settlements to their own business.
alter table public.agent_wallets
  add column if not exists ownership_verified_at timestamptz;


-- ─── 3. Ownership challenges ──────────────────────────────────────────────────
--
-- Registering an EVM or Solana address requires a signature by that address
-- over a server-issued message naming the address, the business, a random
-- nonce and an expiry. Each challenge is single-use and short-lived.
create table if not exists public.agent_wallet_challenges (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses(id) on delete cascade,
  address      text not null check (length(address) between 1 and 512),
  nonce        text not null unique,
  message      text not null,
  expires_at   timestamptz not null,
  used_at      timestamptz,
  created_at   timestamptz not null default now()
);

create index if not exists agent_wallet_challenges_expires_idx
  on public.agent_wallet_challenges (expires_at);

alter table public.agent_wallet_challenges enable row level security;
revoke all on public.agent_wallet_challenges from public, anon, authenticated;
grant select, insert, update, delete on public.agent_wallet_challenges to service_role;


-- ─── 4. Reserve agent spend before broadcasting ───────────────────────────────
--
-- The spend used to be written only after the transfer was mined, and the
-- limit check read the ledger without a lock, so concurrent settles could all
-- pass the same check and together overspend every cap. Now a spend is
-- RESERVED (inserted as status 'reserved') under a row lock on the agent before
-- anything is broadcast, confirmed to 'settled' afterwards, and deleted only
-- when we know nothing was broadcast. Reserved rows count against every limit.
alter table public.agent_spends
  add column if not exists status text not null default 'settled';

alter table public.agent_spends drop constraint if exists agent_spends_status_check;
alter table public.agent_spends add constraint agent_spends_status_check
  check (status in ('reserved', 'settled'));

comment on column public.agent_spends.status is
  'reserved = held before broadcast (counts against limits); settled = broadcast confirmed.';

create or replace function public.reserve_agent_spend(
  p_agent_wallet_id uuid,
  p_business_id     uuid,
  p_amount_usd      numeric,
  p_network         text,
  p_nonce           text
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  w            public.agent_wallets%rowtype;
  s_hour       numeric;
  s_day        numeric;
  s_week       numeric;
  s_month      numeric;
  s_quarter    numeric;
  s_year       numeric;
  s_life       numeric;
  v_reason     text := null;
  v_spend_id   uuid := null;
begin
  -- The lock is the point: every concurrent reservation for this agent queues
  -- here, so each one sees the reservations committed before it.
  select * into w
    from public.agent_wallets
   where id = p_agent_wallet_id and business_id = p_business_id
   for update;

  if not found then
    return jsonb_build_object('found', false, 'reserved', false);
  end if;

  select coalesce(sum(amount_usd) filter (where created_at >= now() - interval '1 hour'), 0),
         coalesce(sum(amount_usd) filter (where created_at >= now() - interval '24 hours'), 0),
         coalesce(sum(amount_usd) filter (where created_at >= now() - interval '7 days'), 0),
         coalesce(sum(amount_usd) filter (where created_at >= now() - interval '30 days'), 0),
         coalesce(sum(amount_usd) filter (where created_at >= now() - interval '90 days'), 0),
         coalesce(sum(amount_usd) filter (where created_at >= now() - interval '365 days'), 0),
         coalesce(sum(amount_usd), 0)
    into s_hour, s_day, s_week, s_month, s_quarter, s_year, s_life
    from public.agent_spends
   where agent_wallet_id = w.id;

  -- Same order as checkAgentLimits in src/lib/agents/limits.ts.
  if w.status = 'revoked' then
    v_reason := 'agent_revoked';
  elsif w.status = 'paused' then
    v_reason := 'agent_paused';
  elsif p_amount_usd is null or p_amount_usd < 0 then
    v_reason := 'per_payment_limit';
  elsif w.per_payment_limit_usd is not null and p_amount_usd > w.per_payment_limit_usd then
    v_reason := 'per_payment_limit';
  elsif w.hourly_limit_usd is not null and p_amount_usd > greatest(0, w.hourly_limit_usd - s_hour) then
    v_reason := 'hourly_limit';
  elsif w.daily_limit_usd is not null and p_amount_usd > greatest(0, w.daily_limit_usd - s_day) then
    v_reason := 'daily_limit';
  elsif w.weekly_limit_usd is not null and p_amount_usd > greatest(0, w.weekly_limit_usd - s_week) then
    v_reason := 'weekly_limit';
  elsif w.monthly_limit_usd is not null and p_amount_usd > greatest(0, w.monthly_limit_usd - s_month) then
    v_reason := 'monthly_limit';
  elsif w.quarterly_limit_usd is not null and p_amount_usd > greatest(0, w.quarterly_limit_usd - s_quarter) then
    v_reason := 'quarterly_limit';
  elsif w.yearly_limit_usd is not null and p_amount_usd > greatest(0, w.yearly_limit_usd - s_year) then
    v_reason := 'yearly_limit';
  elsif w.total_limit_usd is not null and p_amount_usd > greatest(0, w.total_limit_usd - s_life) then
    v_reason := 'total_limit';
  elsif p_nonce is not null and exists (
    select 1 from public.agent_spends where agent_wallet_id = w.id and nonce = p_nonce
  ) then
    -- The EIP-3009 nonce is single-use; a second spend under it is never legitimate.
    v_reason := 'duplicate_nonce';
  end if;

  if v_reason is null then
    insert into public.agent_spends (agent_wallet_id, amount_usd, network, nonce, status)
    values (w.id, p_amount_usd, p_network, p_nonce, 'reserved')
    returning id into v_spend_id;
  end if;

  return jsonb_build_object(
    'found', true,
    'reserved', v_spend_id is not null,
    'spend_id', v_spend_id,
    'reason', v_reason,
    'status', w.status,
    'limits', jsonb_build_object(
      'per_payment', w.per_payment_limit_usd,
      'hourly', w.hourly_limit_usd,
      'daily', w.daily_limit_usd,
      'weekly', w.weekly_limit_usd,
      'monthly', w.monthly_limit_usd,
      'quarterly', w.quarterly_limit_usd,
      'yearly', w.yearly_limit_usd,
      'total', w.total_limit_usd
    ),
    'spending', jsonb_build_object(
      'hour', s_hour, 'day', s_day, 'week', s_week, 'month', s_month,
      'quarter', s_quarter, 'year', s_year, 'lifetime', s_life
    )
  );
end;
$$;

revoke all on function public.reserve_agent_spend(uuid, uuid, numeric, text, text) from public, anon, authenticated;
grant execute on function public.reserve_agent_spend(uuid, uuid, numeric, text, text) to service_role;

notify pgrst, 'reload schema';
