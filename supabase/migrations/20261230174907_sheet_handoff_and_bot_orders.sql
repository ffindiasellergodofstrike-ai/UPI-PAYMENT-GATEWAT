begin;

alter table upi_internal.records add column if not exists sheets_revision bigint;

create index if not exists gateway_orders_created
  on upi_internal.records (((v->>'createdAt')::bigint), k)
  where bucket = 'orders';

create index if not exists gateway_sheets_due
  on upi_internal.records (((v->>'createdAt')::bigint), k)
  where bucket = 'orders' and sheets_revision is distinct from rev;

create or replace function public.upi_sheet_handoff(op text, args jsonb default '{}'::jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  if op = 'check' then
    return 'true'::jsonb;
  elsif op = 'due' then
    return coalesce((
      select jsonb_agg(jsonb_build_array(p.k, p.rev, p.v) order by p.created, p.k)
      from (
        select k, rev, v, (v->>'createdAt')::bigint as created
        from upi_internal.records
        where bucket = 'orders' and sheets_revision is distinct from rev
          and (v->>'createdAt')::bigint <= floor(extract(epoch from now()) * 1000)::bigint - 600000
        order by created, k limit 101
      ) p
    ), '[]'::jsonb);
  elsif op = 'ack' then
    update upi_internal.records r set sheets_revision = r.rev
    from jsonb_array_elements(args) as item
    where r.bucket = 'orders' and r.k = item->>0 and r.rev = (item->>1)::bigint
      and r.sheets_revision is distinct from r.rev;
    return 'true'::jsonb;
  end if;
  raise exception 'Unknown sheet handoff operation';
end $$;

create or replace function public.upi_bot_orders(args jsonb)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  lookup text := args->>'lookup';
  result jsonb;
begin
  if lookup is not null then
    if lookup like 'GWP%' then
      select v into result from upi_internal.records
      where bucket = 'orders' and v->>'gatewayReference' = lookup;
    else
      select v into result from upi_internal.records
      where bucket = 'orders' and k = lookup;
    end if;
    return case when result is null then '[]'::jsonb else
      jsonb_build_array(result - array['customer', 'account', 'returnUrl']) end;
  end if;

  select coalesce(jsonb_agg(p.v order by p.created, p.k), '[]'::jsonb) into result
  from (
    select k, v - array['customer', 'account', 'returnUrl'] as v, (v->>'createdAt')::bigint as created
    from upi_internal.records
    where bucket = 'orders'
      and ((v->>'createdAt')::bigint, k) > ((args->>'createdAt')::bigint, args->>'id')
    order by created, k
    limit least(101, greatest(2, (args->>'limit')::int + 1))
  ) p;
  return result;
end $$;

revoke all on function public.upi_sheet_handoff(text,jsonb) from public, anon, authenticated;
revoke all on function public.upi_bot_orders(jsonb) from public, anon, authenticated;
grant execute on function public.upi_sheet_handoff(text,jsonb) to service_role;
grant execute on function public.upi_bot_orders(jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
