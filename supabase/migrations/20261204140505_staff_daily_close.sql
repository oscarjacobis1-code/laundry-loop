create table private.daily_close_tracking (
  singleton boolean primary key default true check (singleton),
  started_at timestamptz not null default statement_timestamp()
);
insert into private.daily_close_tracking default values;

create table private.order_payment_events (
  id bigint generated always as identity primary key,
  order_id uuid not null,
  occurred_at timestamptz not null,
  recorded_at timestamptz not null default transaction_timestamp(),
  method text not null,
  amount numeric(14,2) not null
);
create index order_payment_events_time_idx on private.order_payment_events (occurred_at);
create index order_payment_events_order_idx on private.order_payment_events (order_id, recorded_at);

create table private.daily_drawer_closes (
  business_day date not null,
  revision integer not null,
  closed_at timestamptz not null default statement_timestamp(),
  closed_by uuid not null,
  closed_by_name text not null,
  opening_cash numeric(14,2) not null check (opening_cash >= 0),
  payouts numeric(14,2) not null check (payouts >= 0),
  counted_cash numeric(14,2) not null check (counted_cash >= 0),
  expected_cash numeric(14,2) not null,
  event_revision text not null,
  notes text not null default '',
  primary key (business_day, revision)
);
alter table private.daily_close_tracking enable row level security;
alter table private.order_payment_events enable row level security;
alter table private.daily_drawer_closes enable row level security;
revoke all on private.daily_close_tracking, private.order_payment_events, private.daily_drawer_closes from public, anon, authenticated;

create or replace function private.record_order_payment_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old_paid boolean := false;
  v_new_paid boolean := coalesce(new.payment->>'status' = 'Paid', false);
  v_old_method text;
  v_new_method text := coalesce(nullif(new.payment->>'method', ''), 'Other');
  v_new_amount numeric := coalesce(new.total, 0);
  v_at timestamptz := statement_timestamp();
begin
  if tg_op = 'UPDATE' then
    v_old_paid := coalesce(old.payment->>'status' = 'Paid', false);
    v_old_method := coalesce(nullif(old.payment->>'method', ''), 'Other');
    -- Offline sync and paper recovery attach the original time after the insert.
    if old.original_transaction_at is null and new.original_transaction_at is not null
       and (new.entry_source = 'paper_recovery' or new.paper_reference = 'APP:' || new.tracking_code) then
      v_at := least(new.original_transaction_at, v_at);
      update private.order_payment_events set occurred_at = v_at
      where order_id = new.id and recorded_at = transaction_timestamp();
    end if;
    if v_old_paid and v_new_paid and v_old_method = v_new_method then
      v_new_amount := v_new_amount - coalesce(old.total, 0);
      v_old_paid := false;
    end if;
    if v_old_paid and coalesce(old.total, 0) <> 0 then
      insert into private.order_payment_events (order_id, occurred_at, method, amount)
      values (new.id, v_at, v_old_method, -old.total);
    end if;
  elsif new.original_transaction_at is not null
    and (new.entry_source = 'paper_recovery' or new.paper_reference = 'APP:' || new.tracking_code) then
    v_at := least(new.original_transaction_at, v_at);
  end if;
  if v_new_paid and v_new_amount <> 0 then
    insert into private.order_payment_events (order_id, occurred_at, method, amount)
    values (new.id, v_at, v_new_method, v_new_amount);
  end if;
  return new;
end;
$$;
revoke all on function private.record_order_payment_event() from public, anon, authenticated;

create trigger record_order_payment_event
after insert or update on public.orders
for each row execute function private.record_order_payment_event();

create or replace function private.daily_close_report(p_day date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := (statement_timestamp() at time zone 'America/Guyana')::date;
  v_start timestamptz := p_day::timestamp at time zone 'America/Guyana';
  v_end timestamptz := (p_day + 1)::timestamp at time zone 'America/Guyana';
  v_elapsed interval := least(v_end, statement_timestamp()) - v_start;
  v_tracking timestamptz;
  v_result jsonb;
begin
  if not exists (select 1 from public.staff_profiles where user_id = auth.uid() and active and role in ('admin','manager')) then
    raise exception 'Manager or administrator access required' using errcode = '42501';
  end if;
  if p_day is null or not isfinite(p_day) or p_day > v_today then
    raise exception 'Select today or an earlier date' using errcode = '22023';
  end if;
  select started_at into strict v_tracking from private.daily_close_tracking;
  with drawer as (
    select coalesce(sum(amount) filter (where lower(method) = 'cash' and amount > 0), 0) as cash_in,
      coalesce(-sum(amount) filter (where lower(method) = 'cash' and amount < 0), 0) as cash_out,
      coalesce(sum(amount) filter (where lower(method) = 'mmg'), 0) as mmg_net,
      coalesce(sum(amount) filter (where lower(method) not in ('cash','mmg')), 0) as other_net,
      md5(coalesce(string_agg(id::text, ',' order by id), '')) as event_revision
    from private.order_payment_events where occurred_at >= v_start and occurred_at < v_end
  ), sales as (
    select coalesce(sum(total) filter (where o.at >= v_start), 0) as sales_today,
      count(*) filter (where o.at >= v_start) as orders_today,
      coalesce(sum(total) filter (where o.at < v_start), 0) as sales_previous,
      count(*) filter (where o.at < v_start) as orders_previous
    from public.orders
    cross join lateral (select coalesce(original_transaction_at, created_at) as at) o
    where lower(payment->>'status') = 'paid' and status <> 'Cancelled/Refunded'
      and ((o.at >= v_start and o.at < v_start + v_elapsed)
        or (o.at >= v_start - interval '7 days' and o.at < v_start - interval '7 days' + v_elapsed))
  )
  select to_jsonb(drawer) || to_jsonb(sales) || jsonb_build_object(
    'day', p_day, 'previous_day', p_day - 7, 'in_progress', p_day = v_today,
    'tracking_day', (v_tracking at time zone 'America/Guyana')::date,
    'tracking_started_at', v_tracking,
    'close', (
      select to_jsonb(c) - 'closed_by' - 'business_day' || jsonb_build_object('event_revision', c.event_revision::text)
      from private.daily_drawer_closes c where c.business_day = p_day
      order by c.revision desc limit 1
    )
  ) into v_result from drawer cross join sales;
  return v_result;
end;
$$;
revoke all on function private.daily_close_report(date) from public, anon;
grant execute on function private.daily_close_report(date) to authenticated;

create or replace function private.save_daily_close(
  p_day date, p_opening numeric, p_payouts numeric, p_counted numeric,
  p_notes text, p_revision integer, p_event_revision text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_report jsonb;
  v_revision integer;
  v_closer text;
begin
  select display_name into v_closer from public.staff_profiles
  where user_id = auth.uid() and active and role in ('admin','manager');
  if not found then raise exception 'Manager or administrator access required' using errcode = '42501'; end if;
  if p_opening is null or p_payouts is null or p_counted is null
    or p_opening not between 0 and 999999999 or p_payouts not between 0 and 999999999
    or p_counted not between 0 and 999999999
    or p_opening <> round(p_opening,2) or p_payouts <> round(p_payouts,2) or p_counted <> round(p_counted,2) then
    raise exception 'Enter valid cash amounts with up to two decimals' using errcode = '22023';
  end if;
  if p_day is null or not isfinite(p_day) then raise exception 'Select a business day' using errcode = '22023'; end if;

  perform pg_advisory_xact_lock(40724, p_day - date '2000-01-01');
  v_report := private.daily_close_report(p_day);
  if p_day <= (v_report->>'tracking_day')::date then
    raise exception 'A full day of drawer activity is required' using errcode = '22023';
  end if;
  v_revision := coalesce((v_report->'close'->>'revision')::integer, 0);
  if p_revision is distinct from v_revision
    or p_event_revision is distinct from (v_report->>'event_revision') then
    raise exception 'Drawer activity changed. Refresh and review the totals before saving.' using errcode = '40001';
  end if;
  insert into private.daily_drawer_closes (
    business_day, revision, closed_by, closed_by_name, opening_cash, payouts, counted_cash, expected_cash, event_revision, notes
  ) values (
    p_day, v_revision + 1, auth.uid(), coalesce(v_closer,'Manager'), p_opening, p_payouts, p_counted,
    p_opening + (v_report->>'cash_in')::numeric - (v_report->>'cash_out')::numeric - p_payouts,
    p_event_revision, left(trim(coalesce(p_notes,'')),500)
  );
  return private.daily_close_report(p_day);
end;
$$;
revoke all on function private.save_daily_close(date,numeric,numeric,numeric,text,integer,text) from public, anon;
grant execute on function private.save_daily_close(date,numeric,numeric,numeric,text,integer,text) to authenticated;

create or replace function public.staff_daily_close_report(p_day date)
returns jsonb language sql stable security invoker set search_path = ''
as $$ select private.daily_close_report(p_day); $$;
create or replace function public.staff_save_daily_close(
  p_day date, p_opening numeric, p_payouts numeric, p_counted numeric,
  p_notes text, p_revision integer, p_event_revision text
)
returns jsonb language sql security invoker set search_path = ''
as $$ select private.save_daily_close(p_day,p_opening,p_payouts,p_counted,p_notes,p_revision,p_event_revision); $$;
revoke all on function public.staff_daily_close_report(date), public.staff_save_daily_close(date,numeric,numeric,numeric,text,integer,text) from public, anon;
grant execute on function public.staff_daily_close_report(date), public.staff_save_daily_close(date,numeric,numeric,numeric,text,integer,text) to authenticated;
