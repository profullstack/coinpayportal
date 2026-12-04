-- A separate, revocable consent for original issuer documents. Transaction sync is independent.
create table public.finance_plaid_statement_feeds (
  connection_id uuid primary key references public.finance_connections(id) on delete cascade,
  merchant_id uuid not null references public.merchants(id) on delete cascade,
  consent_at timestamptz not null default now(),
  next_check timestamptz not null default now(),
  refreshed_through date not null,
  refresh_uncertain boolean not null default false,
  status text not null default 'queued'
);
create index finance_plaid_statement_feeds_due on public.finance_plaid_statement_feeds(next_check);
create table public.finance_plaid_statement_receipts (
  connection_id uuid not null references public.finance_connections(id) on delete cascade,
  provider_id text not null,
  statement_id uuid references public.finance_statements(id) on delete set null,
  outcome text not null check (outcome in ('filed','rejected')),
  primary key(connection_id, provider_id)
);
alter table public.finance_plaid_statement_feeds enable row level security;
alter table public.finance_plaid_statement_receipts enable row level security;
revoke all on public.finance_plaid_statement_feeds, public.finance_plaid_statement_receipts from public, anon, authenticated;
grant all on public.finance_plaid_statement_feeds, public.finance_plaid_statement_receipts to service_role;

-- A repeated click or transport retry cannot spend twice under the same approval.
create table public.finance_statement_analysis_requests (
  merchant_id uuid not null references public.merchants(id) on delete cascade,
  approval_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (merchant_id, approval_id)
);
alter table public.finance_statement_analysis_requests enable row level security;
revoke all on public.finance_statement_analysis_requests from public, anon, authenticated;
grant all on public.finance_statement_analysis_requests to service_role;
