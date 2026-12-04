create or replace function private.business_trends(p_grain text, p_months date[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := (statement_timestamp() at time zone 'America/Guyana')::date;
  v_anchor date;
  v_step interval;
  v_periods integer;
  v_ends_before date;
  v_previous_end date;
  v_result jsonb;
begin
  if not exists (
    select 1 from public.staff_profiles
    where user_id = auth.uid() and active and role in ('manager', 'admin')
  ) then
    raise exception 'Manager or administrator access required' using errcode = '42501';
  end if;

  if p_grain is null or p_grain not in ('week', 'month', 'completed_week', 'completed_month', 'two_months', 'three_months', 'selected_months') then
    raise exception 'Unknown trend period' using errcode = '22023';
  end if;

  v_step := case p_grain
    when 'week' then interval '1 week'
    when 'completed_week' then interval '1 week'
    when 'two_months' then interval '2 months'
    when 'three_months' then interval '3 months'
    else interval '1 month'
  end;
  v_anchor := date_trunc(case when p_grain in ('week', 'completed_week') then 'week' else 'month' end, v_today::timestamp)::date;
  v_periods := case
    when p_grain in ('two_months', 'three_months') then 1
    when p_grain in ('week', 'completed_week') then 12
    else 3
  end;

  if p_grain in ('week', 'month') then
    v_ends_before := least(v_today + 1, v_anchor + (v_anchor - (v_anchor - v_step)::date));
    v_previous_end := (v_anchor - v_step)::date + (v_ends_before - v_anchor);
  else
    v_ends_before := v_anchor;
    v_anchor := (v_anchor - v_step)::date;
    v_previous_end := v_anchor;
  end if;

  if p_grain = 'selected_months' and exists (
    select 1 from unnest(p_months) as selected(month_start)
    where not isfinite(month_start) or month_start is null
      or month_start <> date_trunc('month', month_start::timestamp)::date
      or month_start > v_today
  ) then
    raise exception 'Select valid calendar months' using errcode = '22023';
  end if;

  with history as materialized (
    select id, order_at, (order_at at time zone 'America/Guyana')::date as order_day,
      total, paid,
      case when digits ~ '^[0-9]{7}$' then '592' || digits
           when digits ~ '^0[0-9]{7}$' then '592' || substr(digits, 2)
           when digits ~ '^[0-9]{10,15}$' then digits end as phone
    from (
      select id, coalesce(original_transaction_at, created_at) as order_at, total,
        lower(payment->>'status') = 'paid' as paid,
        regexp_replace(customer_phone, '[^0-9]', '', 'g') as digits
      from public.orders
      where status <> 'Cancelled/Refunded'
    ) orders
    where order_at <= statement_timestamp()
  ),
  coverage as (select min(order_day) as first_day from history),
  selected_months as (
    select distinct month_start from unnest(p_months) as selected(month_start)
    union all
    select greatest(date_trunc('month', first_day::timestamp)::date,
      (date_trunc('month', v_today::timestamp) - interval '1 month')::date)
    from coverage where first_day is not null and p_months is null
  ),
  periods as (
    select 'trend' as kind, (v_anchor - n * v_step)::date as starts_on,
      least((v_anchor - (n - 1) * v_step)::date, v_today + 1) as ends_before
    from generate_series(0, v_periods - 1) as series(n) where p_grain <> 'selected_months'
    union all
    select 'current', v_anchor, v_ends_before where p_grain <> 'selected_months'
    union all
    select 'previous', (v_anchor - v_step)::date, v_previous_end where p_grain <> 'selected_months'
    union all
    select 'trend', m.month_start, least((m.month_start + interval '1 month')::date, v_today + 1)
    from selected_months m
    where p_grain = 'selected_months'
  ),
  reported_orders as (
    select h.*, (
      select extract(epoch from (min(e.changed_at) - h.order_at)) / 3600.0
      from public.order_status_events e
      where e.order_id = h.id and e.to_status = 'Ready for Pick-Up'
        and e.changed_at >= h.order_at and e.changed_at <= statement_timestamp()
    ) as ready_hours
    from history h
    where exists (select 1 from periods p where h.order_day >= p.starts_on and h.order_day < p.ends_before)
  ),
  customer_orders as (
    select phone, order_at, order_day,
      row_number() over customer as order_number,
      lead(order_at) over customer as next_order
    from history
    where phone is not null
    window customer as (partition by phone order by order_at, id)
  ),
  eligible_customers as (
    select order_day, next_order <= order_at + interval '720 hours' as returned
    from customer_orders
    where order_number = 1 and order_at <= statement_timestamp() - interval '720 hours'
  ),
  report as (
    select p.kind, p.starts_on, p.ends_before - 1 as ends_on,
      case when c.first_day is not null and p.ends_before > c.first_day then
        greatest(c.first_day, p.starts_on) end as data_from,
      case when p.ends_before > c.first_day then sales.orders_count end as orders,
      case when p.ends_before > c.first_day then sales.paid_orders end as paid_orders,
      case when p.ends_before > c.first_day then sales.paid_sales end as paid_sales,
      sales.average_paid_sale,
      sales.ready_count,
      sales.median_ready_hours,
      cohort.eligible_count,
      cohort.returned_count,
      round(100.0 * cohort.returned_count / nullif(cohort.eligible_count, 0), 1) as return_rate
    from periods p cross join coverage c
    cross join lateral (
      select count(*) as orders_count,
        count(*) filter (where paid) as paid_orders,
        coalesce(sum(total) filter (where paid), 0) as paid_sales,
        round(avg(total) filter (where paid), 2) as average_paid_sale,
        count(ready_hours) as ready_count,
        round((percentile_cont(0.5) within group (order by ready_hours))::numeric, 2) as median_ready_hours
      from reported_orders where order_day >= p.starts_on and order_day < p.ends_before
    ) sales
    cross join lateral (
      select count(*) as eligible_count, count(*) filter (where returned) as returned_count
      from eligible_customers where order_day >= p.starts_on and order_day < p.ends_before
    ) cohort
  )
  select jsonb_build_object(
    'as_of', v_today,
    'coverage_start', (select first_day from coverage),
    'periods', coalesce((select jsonb_agg(to_jsonb(r) - 'kind' order by starts_on) from report r where kind = 'trend'), '[]'::jsonb),
    'comparison', (select jsonb_object_agg(kind, to_jsonb(r) - 'kind') from report r where kind <> 'trend')
  ) into v_result;
  return v_result;
end;
$$;

revoke all on function private.business_trends(text, date[]) from public, anon;
grant execute on function private.business_trends(text, date[]) to authenticated;

create or replace function private.business_trends(p_grain text)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select private.business_trends(p_grain, null);
$$;

create or replace function public.staff_business_trends_months(p_months date[] default null)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select private.business_trends('selected_months', p_months);
$$;

revoke all on function public.staff_business_trends_months(date[]) from public, anon;
grant execute on function public.staff_business_trends_months(date[]) to authenticated;
