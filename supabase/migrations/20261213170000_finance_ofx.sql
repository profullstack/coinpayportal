alter table public.finance_connections drop constraint finance_connections_provider_check;
alter table public.finance_connections add constraint finance_connections_provider_check
  check (provider in ('simplefin', 'plaid', 'ofx'));
alter table public.finance_source_connections drop constraint finance_source_connections_namespace_check;
alter table public.finance_source_connections add constraint finance_source_connections_namespace_check
  check (namespace in ('legacy', 'simplefin_v2', 'plaid', 'ofx'));

alter table public.finance_transactions
  add column ofx_type text,
  add column ofx_reversal_id text;

create table public.finance_ofx_owners (
  owner_id uuid primary key references public.merchants(id) on delete cascade,
  identity_key text not null default (gen_random_uuid()::text || gen_random_uuid()::text),
  had_successful_import boolean not null default false
);

create table public.finance_ofx_accounts (
  owner_id uuid not null references public.merchants(id) on delete cascade,
  source_key text not null,
  account_id uuid not null references public.finance_accounts(id) on delete cascade,
  primary key (owner_id, source_key)
);

create table public.finance_ofx_batches (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.merchants(id) on delete cascade,
  actor_id uuid not null references public.merchants(id) on delete cascade,
  created_at timestamptz not null default now(),
  committed_at timestamptz,
  undone_at timestamptz,
  document jsonb,
  mapping jsonb,
  review jsonb,
  review_token uuid not null default gen_random_uuid(),
  result jsonb,
  undo_result jsonb
);

create index finance_ofx_batches_owner_idx on public.finance_ofx_batches (owner_id, created_at desc);

create table public.finance_ofx_actions (
  batch_id uuid not null references public.finance_ofx_batches(id) on delete cascade,
  account_id uuid not null references public.finance_accounts(id) on delete cascade,
  row_number integer not null,
  event_id text not null,
  content_hash text not null,
  corrected_id text,
  before_row jsonb,
  after_row jsonb,
  active boolean not null default true,
  primary key (batch_id, row_number)
);

create unique index finance_ofx_event_idx
  on public.finance_ofx_actions (account_id, event_id) where active;
create index finance_ofx_corrected_idx
  on public.finance_ofx_actions (account_id, corrected_id) where active and corrected_id is not null;

create table public.finance_ofx_balances (
  batch_id uuid not null references public.finance_ofx_batches(id) on delete cascade,
  account_id uuid not null references public.finance_accounts(id) on delete cascade,
  balance numeric(20,4) not null,
  balance_date date not null,
  primary key (batch_id, account_id)
);

create table public.finance_ofx_metrics (
  day date not null,
  event text not null check (event in ('sample_opened_finances', 'first_statement_saved')),
  total bigint not null default 1,
  primary key (day, event)
);

alter table public.finance_ofx_metrics enable row level security;
revoke all on public.finance_ofx_metrics from public, anon, authenticated;
grant select, insert, update on public.finance_ofx_metrics to service_role;

create function public.finance_ofx_count(p_event text)
returns void language sql set search_path = '' as $$
  insert into public.finance_ofx_metrics (day, event)
    values ((statement_timestamp() at time zone 'UTC')::date, p_event)
  on conflict (day, event) do update set total = public.finance_ofx_metrics.total + 1;
$$;

revoke all on function public.finance_ofx_count(text) from public, anon, authenticated;
grant execute on function public.finance_ofx_count(text) to service_role;

alter table public.finance_ofx_owners enable row level security;
alter table public.finance_ofx_accounts enable row level security;
alter table public.finance_ofx_batches enable row level security;
alter table public.finance_ofx_actions enable row level security;
alter table public.finance_ofx_balances enable row level security;

revoke all on public.finance_ofx_owners, public.finance_ofx_accounts, public.finance_ofx_batches,
  public.finance_ofx_actions, public.finance_ofx_balances from public, anon, authenticated;
grant select, insert, update, delete on public.finance_ofx_owners, public.finance_ofx_accounts,
  public.finance_ofx_batches, public.finance_ofx_actions, public.finance_ofx_balances to service_role;

create function public.finance_ofx_identity(p_owner uuid)
returns text language sql set search_path = '' as $$
  insert into public.finance_ofx_owners (owner_id) values (p_owner)
  on conflict (owner_id) do update set owner_id = excluded.owner_id
  returning identity_key
$$;

-- Every selected account is checked against the finance owner, including on commit.
create function public.finance_ofx_account(p_owner uuid, p_key text, p_selected text, p_currency text)
returns uuid language plpgsql set search_path = '' as $$
declare
  mapped uuid;
  selected uuid;
begin
  select account_id into mapped from public.finance_ofx_accounts
    where owner_id = p_owner and source_key = p_key;
  if mapped is not null and p_selected is not null and p_selected <> mapped::text then
    raise exception 'ofx_existing_mapping' using errcode = 'P0001';
  end if;
  if p_selected is not null and p_selected <> 'new' then selected := p_selected::uuid; end if;
  selected := coalesce(mapped, selected);
  if selected is not null and not exists (
    select 1 from public.finance_accounts a join public.finance_connections c on c.id = a.connection_id
    where a.id = selected and c.merchant_id = p_owner and a.currency = p_currency
      and coalesce(a.kind_override, a.kind) <> 'investment'
  ) then
    raise exception 'ofx_account_unavailable' using errcode = 'P0001';
  end if;
  return selected;
end;
$$;

create function public.finance_ofx_review(p_owner uuid, p_document jsonb, p_mapping jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
  account jsonb;
  item jsonb;
  target uuid;
  targets uuid[] := '{}';
  seen jsonb;
  earlier text;
  event_hash text;
  issue text;
  state text;
  reason text;
  options jsonb;
  preview jsonb := '[]';
  rows jsonb;
  review_rows jsonb[];
  flow record;
  current_balance text;
  current_date date;
  ledger_day date;
begin
  for account in select value from jsonb_array_elements(p_document->'accounts') loop
    target := public.finance_ofx_account(p_owner, account->>'key', p_mapping->>(account->>'key'), account->>'currency');
    if target = any(targets) then raise exception 'ofx_duplicate_mapping' using errcode = 'P0001'; end if;
    if target is not null then targets := array_append(targets, target); end if;
    select a.balance::text, (a.balance_date at time zone 'UTC')::date
      into current_balance, current_date from public.finance_accounts a where a.id = target;
    review_rows := '{}';
    select coalesce(jsonb_object_agg(first_row.event_id, jsonb_build_array(first_row.row_number, first_row.content)), '{}')
      into seen from (
        select distinct on (r->>'id') r->>'id' as event_id, (r->>'number')::integer as row_number, r->>'content' as content
          from jsonb_array_elements(account->'rows') r order by r->>'id', (r->>'number')::integer
      ) first_row;
    -- The indexed account/date range limits candidate lookups, and each row
    -- returns at most five reasons to help a human decide.
    for item in select value from jsonb_array_elements(account->'rows') loop
      earlier := case when (seen->(item->>'id')->>0)::integer < (item->>'number')::integer
        then seen->(item->>'id')->>1 end;
      options := '[]';
      reason := 'No matching transaction was found.';
      state := 'new';
      issue := null;
      ledger_day := (item->>'date')::date;
      select content_hash into event_hash from public.finance_ofx_actions
        where account_id = target and active and event_id = item->>'id';
      if earlier is not null or event_hash is not null then
        if coalesce(earlier, event_hash) = item->>'content' then
          state := 'repeated';
          reason := 'This statement transaction was already seen.';
          if item->>'missingId' = 'true' then
            state := 'uncertain';
            reason := 'A row without a bank transaction ID has the same details and occurrence number.';
            issue := 'skip_only';
          end if;
        else
          state := 'uncertain';
          reason := 'The bank reused a transaction ID with different details and gave no applicable correction.';
          issue := 'skip_only';
        end if;
      elsif jsonb_typeof(item->'correction') = 'object' then
        state := 'uncertain';
        select coalesce(jsonb_agg(jsonb_build_object(
          'id', t.id, 'amount', t.amount::text, 'date', (t.posted at time zone 'UTC')::date,
          'payee', coalesce(t.payee, t.description, ''), 'reason', 'Original transaction referenced by the bank'
        )), '[]') into options from public.finance_transactions t
          where t.account_id = target and t.external_id = 'ofx:' || (item#>>'{correction,id}');
        if jsonb_array_length(options) > 0 or (seen->(item#>>'{correction,id}')->>0)::integer < (item->>'number')::integer then
          reason := case item#>>'{correction,action}'
            when 'DELETE' then 'The bank asks to remove an earlier file transaction.'
            else 'The bank asks to replace an earlier file transaction.' end;
        else
          reason := 'The bank references an earlier file transaction that is missing or was already corrected.';
          issue := 'skip_only';
        end if;
      else
        select coalesce(jsonb_agg(to_jsonb(c)), '[]') into options from (
          select t.id, t.amount::text as amount, (t.posted at time zone 'UTC')::date as date,
            coalesce(t.payee, t.description, '') as payee,
            case when (t.posted at time zone 'UTC')::date = ledger_day and m.same_payee then 'Same amount, date and payee'
                 when m.same_payee then 'Same amount and payee within two days'
                 else 'Same amount and date, different payee' end as reason
          from public.finance_transactions t
          cross join lateral (
            select nullif(regexp_replace(lower(btrim(item->>'payee')), '[^[:alnum:]]+', '', 'g'), '') =
              nullif(regexp_replace(lower(btrim(coalesce(t.payee, t.description, ''))), '[^[:alnum:]]+', '', 'g'), '') as same_payee
          ) m
          where t.account_id = target and t.amount = (item->>'amount')::numeric
            and t.posted >= (ledger_day - 2)::timestamp at time zone 'UTC'
            and t.posted < (ledger_day + 3)::timestamp at time zone 'UTC'
            and ((t.posted at time zone 'UTC')::date = ledger_day or m.same_payee)
            and (t.ofx_type is null or item->>'missingId' = 'true')
          order by m.same_payee desc nulls last, t.posted, t.id
          limit 5
        ) c;
        if jsonb_array_length(options) > 0 then
          state := 'uncertain';
          reason := 'A similar transaction is already in the ledger.';
        elsif item->>'missingId' = 'true' then
          state := 'uncertain';
          reason := 'The bank did not supply a transaction ID. Check this is a separate transaction.';
        elsif item->>'reversal' is not null then
          state := 'uncertain';
          reason := 'The bank marked this as a reversal. Its signed amount offsets the earlier transaction.';
        end if;
      end if;
      review_rows := array_append(review_rows, jsonb_build_object(
        'number', item->'number', 'date', item->'date', 'amount', item->'amount',
        'payee', item->'payee', 'state', state, 'reason', reason, 'candidates', options, 'skipOnly', issue is not null
      ));
    end loop;
    rows := to_jsonb(review_rows);
    select count(*) filter (where r->>'state' = 'new') as new_count,
      count(*) filter (where r->>'state' = 'repeated') as repeated_count,
      count(*) filter (where r->>'state' = 'uncertain') as uncertain_count
      into flow from jsonb_array_elements(rows) r;
    preview := preview || jsonb_build_array((account - 'rows') || jsonb_build_object(
      'accountId', target, 'matched', exists (select 1 from public.finance_ofx_accounts m
        where m.owner_id = p_owner and m.source_key = account->>'key'), 'rows', rows, 'newCount', flow.new_count,
      'repeatedCount', flow.repeated_count, 'uncertainCount', flow.uncertain_count,
      'balanceNote', case when current_date = (account->>'balanceDate')::date
        and current_balance::numeric <> (account->>'balance')::numeric
        then 'The ledger and statement have different closing balances for the same day. Check whether either balance includes pending transactions.'
        else null end
    ));
  end loop;
  return jsonb_build_object('accounts', preview, 'warnings', p_document->'warnings');
end;
$$;

create function public.finance_ofx_balance(p_account uuid)
returns void language sql set search_path = '' as $$
  update public.finance_accounts a
  set (balance, balance_date) = (
    select f.balance, f.balance_date::timestamp at time zone 'UTC' from public.finance_ofx_balances f
    join public.finance_ofx_batches b on b.id = f.batch_id
    where f.account_id = a.id and b.committed_at is not null and b.undone_at is null
    order by f.balance_date desc, b.committed_at desc, b.id desc limit 1
  )
  from public.finance_connections c
  where a.id = p_account and c.id = a.connection_id and c.provider = 'ofx'
$$;

create function public.finance_ofx_commit(p_owner uuid, p_actor uuid, p_batch uuid, p_review uuid, p_decisions jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
  batch public.finance_ofx_batches%rowtype;
  account jsonb;
  item jsonb;
  reviewed jsonb;
  row_review jsonb;
  prior_review_rows jsonb;
  fresh_review_rows jsonb;
  target uuid;
  affected uuid[] := '{}';
  connection uuid;
  source uuid;
  prior public.finance_transactions%rowtype;
  written public.finance_transactions%rowtype;
  reversal_category text;
  rule public.finance_category_rules%rowtype;
  choice text;
  added integer := 0;
  corrected integer := 0;
  skipped integer := 0;
  receipt jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner::text, 626));
  select * into batch from public.finance_ofx_batches
    where id = p_batch and owner_id = p_owner and actor_id = p_actor for update;
  if not found or batch.undone_at is not null then raise exception 'ofx_batch_unavailable' using errcode = 'P0001'; end if;
  if batch.committed_at is not null then
    if batch.review_token <> p_review then raise exception 'ofx_review_required' using errcode = 'P0001'; end if;
    return batch.result;
  end if;
  if batch.review_token <> p_review then raise exception 'ofx_review_required' using errcode = 'P0001'; end if;
  if batch.created_at < statement_timestamp() - interval '30 minutes' then
    raise exception 'ofx_batch_unavailable' using errcode = 'P0001';
  end if;
  if jsonb_array_length(batch.document->'warnings') > 0 then
    raise exception 'ofx_unsupported' using errcode = 'P0001';
  end if;
  -- Account row locks serialize FK inserts from other imports and provider
  -- sync. Lock existing candidate rows so updates cannot invalidate a decision.
  for target in select a.id from jsonb_array_elements(batch.review->'accounts') r
    join public.finance_accounts a on a.id = (r->>'accountId')::uuid order by a.id for update of a loop
    perform 1 from public.finance_transactions t
      where t.account_id = target and t.posted >=
        ((select min((r->>'start')::date) from jsonb_array_elements(batch.review->'accounts') r) - 2)::timestamp at time zone 'UTC'
        and t.posted <
        ((select max((r->>'end')::date) from jsonb_array_elements(batch.review->'accounts') r) + 3)::timestamp at time zone 'UTC'
      order by t.id for no key update;
  end loop;
  reviewed := public.finance_ofx_review(p_owner, batch.document, batch.mapping);
  -- An identical simultaneous import can turn new rows into repeats. Every
  -- other change requires the user to revisit the preview and its reasons.
  select jsonb_object_agg(r->>'number', jsonb_build_object('target', a->'accountId', 'row', r))
    into prior_review_rows from jsonb_array_elements(batch.review->'accounts') a, jsonb_array_elements(a->'rows') r;
  select jsonb_object_agg(r->>'number', jsonb_build_object('target', a->'accountId', 'row', r))
    into fresh_review_rows from jsonb_array_elements(reviewed->'accounts') a, jsonb_array_elements(a->'rows') r;
  if exists (
    select 1 from jsonb_each(fresh_review_rows) r
    where r.value#>>'{row,state}' <> 'repeated' and r.value is distinct from prior_review_rows->r.key
  ) then
    return jsonb_build_object('changed', true, 'review', reviewed);
  end if;
  for account in select value from jsonb_array_elements(batch.document->'accounts') loop
    target := public.finance_ofx_account(p_owner, account->>'key', batch.mapping->>(account->>'key'), account->>'currency');
    if target is null then
      insert into public.finance_connections (provider, label, access_url_encrypted, merchant_id, is_active, lifecycle_state)
        values ('ofx', account->>'label', '', p_owner, false, 'disconnected') returning id into connection;
      insert into public.finance_source_connections (connection_id, merchant_id, namespace, upstream_id, name)
        values (connection, p_owner, 'ofx', account->>'key', 'Statement file') returning id into source;
      insert into public.finance_accounts (connection_id, source_connection_id, external_id, name, kind, currency)
        values (connection, source, account->>'key', account->>'label', account->>'kind', account->>'currency') returning id into target;
    end if;
    insert into public.finance_ofx_accounts (owner_id, source_key, account_id)
      values (p_owner, account->>'key', target) on conflict do nothing;
    affected := array_append(affected, target);
    if account->>'balance' is not null then
      insert into public.finance_ofx_balances (batch_id, account_id, balance, balance_date)
        values (p_batch, target, (account->>'balance')::numeric, (account->>'balanceDate')::date);
    end if;
    for item in select i from jsonb_array_elements(account->'rows') i order by (i->>'number')::integer loop
      row_review := fresh_review_rows->(item->>'number')->'row';
      choice := p_decisions->>(item->>'number');
      if row_review->>'state' = 'repeated' or choice = 'skip' then skipped := skipped + 1; continue; end if;
      if row_review->>'state' = 'uncertain'
        and (choice is distinct from 'import' or row_review->>'skipOnly' = 'true') then
        raise exception 'ofx_review_required' using errcode = 'P0001';
      end if;
      prior := null;
      written := null;
      if jsonb_typeof(item->'correction') = 'object' then
        select * into prior from public.finance_transactions
          where account_id = target and external_id = 'ofx:' || (item#>>'{correction,id}') for update;
        if not found then raise exception 'ofx_review_required' using errcode = 'P0001'; end if;
      end if;
      if item#>>'{correction,action}' = 'DELETE' then
        if prior.category_source = 'user' or prior.reviewed_at is not null
          or exists (select 1 from public.finance_category_rules where created_from_transaction_id = prior.id)
          or exists (select 1 from public.finance_transaction_revisions where transaction_id = prior.id) then
          raise exception 'ofx_edited_correction' using errcode = 'P0001';
        end if;
        delete from public.finance_transactions where id = prior.id;
        corrected := corrected + 1;
      else
        select t.category into reversal_category from public.finance_transactions t
          where t.account_id = target and t.external_id = 'ofx:' || (item->>'reversal');
        select * into rule from public.finance_category_rules r
          where r.merchant_id = p_owner and r.active
            and (item->>'category') is distinct from 'transfer'
            and case r.match_type
              when 'exact' then regexp_replace(lower(btrim(item->>'payee')), '\s+', ' ', 'g') = r.pattern
              else strpos(regexp_replace(lower(btrim(item->>'payee')), '\s+', ' ', 'g'), r.pattern) > 0 end
          order by (r.match_field = 'payee') desc, (r.match_type = 'exact') desc, r.created_at, r.id limit 1;
        if prior.id is not null then
          update public.finance_transactions
            set external_id = 'ofx:' || (item->>'id'), posted = (item->>'date')::date::timestamp at time zone 'UTC',
              amount = (item->>'amount')::numeric, description = nullif(item->>'payee', ''),
              payee = nullif(item->>'payee', ''), memo = nullif(item->>'memo', ''),
              category = case when category_source = 'user' then category
                else coalesce(rule.category, reversal_category, item->>'category') end,
              ofx_type = item->>'type', ofx_reversal_id = item->>'reversal', updated_at = clock_timestamp()
            where id = prior.id returning * into written;
          corrected := corrected + 1;
        else
          insert into public.finance_transactions
            (account_id, external_id, posted, amount, description, payee, memo, category, category_source,
             tax_category, scope_override, ofx_type, ofx_reversal_id)
          values (target, 'ofx:' || (item->>'id'), (item->>'date')::date::timestamp at time zone 'UTC',
            (item->>'amount')::numeric, nullif(item->>'payee', ''), nullif(item->>'payee', ''), nullif(item->>'memo', ''),
            coalesce(rule.category, reversal_category, item->>'category'), case when rule.id is null then 'auto' else 'rule' end,
            rule.tax_category, rule.scope, item->>'type', item->>'reversal')
          returning * into written;
          added := added + 1;
        end if;
      end if;
      insert into public.finance_ofx_actions
        (batch_id, account_id, row_number, event_id, content_hash, corrected_id, before_row, after_row)
      values (p_batch, target, (item->>'number')::integer, item->>'id', item->>'content', item#>>'{correction,id}',
        case when prior.id is not null then to_jsonb(prior) end, case when written.id is not null then to_jsonb(written) end);
    end loop;
  end loop;
  receipt := jsonb_build_object('id', p_batch, 'added', added, 'corrected', corrected, 'skipped', skipped);
  update public.finance_ofx_batches set committed_at = clock_timestamp(), result = receipt,
    document = null, review = null, mapping = null where id = p_batch;
  foreach target in array affected loop perform public.finance_ofx_balance(target); end loop;
  if added > 0 or corrected > 0 then
    update public.finance_ofx_owners set had_successful_import = true
      where owner_id = p_owner and not had_successful_import;
    if found then perform public.finance_ofx_count('first_statement_saved'); end if;
  end if;
  return receipt;
end;
$$;

create function public.finance_ofx_undo(p_owner uuid, p_batch uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  batch public.finance_ofx_batches%rowtype;
  action public.finance_ofx_actions%rowtype;
  current_row jsonb;
  old public.finance_transactions%rowtype;
  affected integer := 0;
  retained integer := 0;
  response jsonb;
  target uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner::text, 626));
  select * into batch from public.finance_ofx_batches
    where id = p_batch and owner_id = p_owner and committed_at is not null for update;
  if not found then raise exception 'ofx_batch_unavailable' using errcode = 'P0001'; end if;
  if batch.undone_at is not null then return batch.undo_result; end if;
  for action in select * from public.finance_ofx_actions where batch_id = p_batch and active order by row_number desc loop
    old := jsonb_populate_record(null::public.finance_transactions, action.before_row);
    select to_jsonb(t) into current_row from public.finance_transactions t
      where t.id = (action.after_row->>'id')::uuid for update;
    if current_row is distinct from action.after_row
      or (current_row is not null and old.id is null and (
        exists (select 1 from public.finance_category_rules where created_from_transaction_id = (current_row->>'id')::uuid)
        or exists (select 1 from public.finance_transaction_revisions where transaction_id = (current_row->>'id')::uuid)
      ))
      or (old.id is not null and exists (select 1 from public.finance_transactions
        where account_id = old.account_id and external_id = old.external_id and id <> old.id))
      or exists (select 1 from public.finance_ofx_actions next_action
        where next_action.active and next_action.account_id = action.account_id and next_action.batch_id <> p_batch
          and next_action.corrected_id = action.event_id)
    then
      retained := retained + 1;
      continue;
    end if;
    if old.id is null then
      delete from public.finance_transactions where id = (action.after_row->>'id')::uuid;
    elsif action.after_row is null then
      insert into public.finance_transactions select old.*;
    else
      update public.finance_transactions set
        external_id = old.external_id, posted = old.posted, amount = old.amount,
        description = old.description, payee = old.payee, memo = old.memo, category = old.category,
        ofx_type = old.ofx_type, ofx_reversal_id = old.ofx_reversal_id, updated_at = old.updated_at
      where id = old.id;
    end if;
    update public.finance_ofx_actions set active = false, before_row = null, after_row = null
      where batch_id = p_batch and row_number = action.row_number;
    affected := affected + 1;
  end loop;
  response := jsonb_build_object('id', p_batch, 'undone', affected, 'retained', retained);
  update public.finance_ofx_batches set undone_at = clock_timestamp(), undo_result = response where id = p_batch;
  for target in select account_id from public.finance_ofx_balances where batch_id = p_batch loop
    perform public.finance_ofx_balance(target);
  end loop;
  return response;
end;
$$;

create function public.finance_ofx_export(p_owner uuid, p_account uuid, p_start date, p_end date)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id', a.id, 'kind', coalesce(a.kind_override, a.kind), 'currency', a.currency,
    'start', p_start, 'end', p_end,
    'balance', a.balance::text, 'balanceDate', (a.balance_date at time zone 'UTC')::date,
    'rows', (select coalesce(jsonb_agg(to_jsonb(r) order by r.date, r.id), '[]') from (
      select t.id, (t.posted at time zone 'UTC')::date as date, t.amount::text as amount,
        coalesce(t.payee, t.description) as payee, t.memo,
        coalesce(t.ofx_type, case when t.category in ('transfer', 'payment') then 'XFER' end) as type
      from public.finance_transactions t
      where t.account_id = a.id and not t.pending
        and t.posted >= p_start::timestamp at time zone 'UTC'
        and t.posted < (p_end + 1)::timestamp at time zone 'UTC'
      order by t.posted, t.id limit 5001
    ) r))
  from public.finance_accounts a join public.finance_connections c on c.id = a.connection_id
  where a.id = p_account and c.merchant_id = p_owner and coalesce(a.kind_override, a.kind) <> 'investment'
$$;

-- File rows use the calendar day assigned by the institution. The existing
-- signature stays callable by workers running the previous app image.
create or replace function public.finance_report_dataset(
  p_merchant        uuid,
  p_account_ids     uuid[],
  p_start           timestamptz,
  p_end             timestamptz,
  p_include_pending boolean,
  p_timezone        text
)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with owned as (
    select a.id, a.connection_id, a.source_connection_id, a.external_id,
           a.org_name, a.org_domain, a.name, a.currency,
           a.balance::text as balance, a.available_balance::text as available_balance,
           a.balance_date, a.kind, a.kind_override, a.scope_override, a.is_hidden,
           a.identity_state
      from public.finance_accounts a
      join public.finance_connections c on c.id = a.connection_id
     where c.merchant_id = p_merchant
       and a.id = any(p_account_ids)
  ),
  posted as (
    select t.id, t.account_id, t.external_id, t.posted, t.transacted_at,
           t.amount::text as amount, t.description, t.payee, t.memo, t.mcc,
           t.category, t.revision
      from public.finance_transactions t
      join owned a on a.id = t.account_id
     where t.pending = false
       and (
         (t.ofx_type is null and t.posted >= p_start and t.posted < p_end)
         or (t.ofx_type is not null
             and t.posted >= (p_start at time zone p_timezone)::date::timestamp at time zone 'UTC'
             and t.posted < (p_end at time zone p_timezone) at time zone 'UTC')
       )
  ),
  pend as (
    select t.id, t.account_id, t.external_id, t.posted, t.transacted_at,
           t.amount::text as amount, t.description, t.payee, t.memo, t.mcc,
           t.category, t.revision
      from public.finance_transactions t
      join owned a on a.id = t.account_id
     where p_include_pending
       and t.pending = true
       and (
         (t.posted is null and (t.transacted_at is null or (t.transacted_at >= p_start and t.transacted_at < p_end)))
         or (t.posted is not null and t.posted >= p_start and t.posted < p_end)
       )
  ),
  totals as (
    select a.currency,
           sum(case when t.amount > 0 then t.amount else 0 end)::text  as credits,
           sum(case when t.amount < 0 then -t.amount else 0 end)::text as debits,
           sum(t.amount)::text                                          as net,
           count(*)::integer                                            as rows
      from public.finance_transactions t
      join owned a on a.id = t.account_id
     where t.pending = false
       and (
         (t.ofx_type is null and t.posted >= p_start and t.posted < p_end)
         or (t.ofx_type is not null
             and t.posted >= (p_start at time zone p_timezone)::date::timestamp at time zone 'UTC'
             and t.posted < (p_end at time zone p_timezone) at time zone 'UTC')
       )
     group by a.currency
  ),
  account_totals as (
    select t.account_id,
           sum(case when t.amount > 0 then t.amount else 0 end)::text  as credits,
           sum(case when t.amount < 0 then -t.amount else 0 end)::text as debits,
           sum(t.amount)::text                                          as net,
           count(*)::integer                                            as rows
      from public.finance_transactions t
      join owned a on a.id = t.account_id
     where t.pending = false
       and (
         (t.ofx_type is null and t.posted >= p_start and t.posted < p_end)
         or (t.ofx_type is not null
             and t.posted >= (p_start at time zone p_timezone)::date::timestamp at time zone 'UTC'
             and t.posted < (p_end at time zone p_timezone) at time zone 'UTC')
       )
     group by t.account_id
  )
  select jsonb_build_object(
    'snapshot_at',   now(),
    'accounts',      (select coalesce(jsonb_agg(to_jsonb(o) order by o.org_name, o.name, o.id), '[]'::jsonb) from owned o),
    'posted',        (select coalesce(jsonb_agg(to_jsonb(p) order by p.posted, p.id), '[]'::jsonb) from posted p),
    'pending',       (select coalesce(jsonb_agg(to_jsonb(q) order by q.transacted_at, q.id), '[]'::jsonb) from pend q),
    'totals',        (select coalesce(jsonb_agg(to_jsonb(t) order by t.currency), '[]'::jsonb) from totals t),
    'account_totals',(select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from account_totals x),
    'posted_count',  (select count(*) from posted),
    'pending_count', (select count(*) from pend)
  );
$$;

revoke all on function public.finance_report_dataset(uuid, uuid[], timestamptz, timestamptz, boolean, text)
  from public, anon, authenticated;
grant execute on function public.finance_report_dataset(uuid, uuid[], timestamptz, timestamptz, boolean, text)
  to service_role;

revoke all on function public.finance_ofx_identity(uuid),
  public.finance_ofx_account(uuid, text, text, text), public.finance_ofx_review(uuid, jsonb, jsonb),
  public.finance_ofx_balance(uuid), public.finance_ofx_commit(uuid, uuid, uuid, uuid, jsonb),
  public.finance_ofx_undo(uuid, uuid), public.finance_ofx_export(uuid, uuid, date, date)
from public, anon, authenticated;
grant execute on function public.finance_ofx_identity(uuid),
  public.finance_ofx_account(uuid, text, text, text), public.finance_ofx_review(uuid, jsonb, jsonb),
  public.finance_ofx_balance(uuid), public.finance_ofx_commit(uuid, uuid, uuid, uuid, jsonb),
  public.finance_ofx_undo(uuid, uuid), public.finance_ofx_export(uuid, uuid, date, date)
to service_role;
