-- Run once on the dedicated gateway project. No customer-facing grants.
begin;
create schema if not exists upi_internal;
revoke all on schema upi_internal from public, anon, authenticated;
create table if not exists upi_internal.records (
  bucket text not null check(bucket in ('orders','gatewayOrders','idempotency','alerts','references','sites','slots','outbox','gmailSync','migration')),
  k text not null check(length(k) between 1 and 200),
  v jsonb not null,
  rev bigint not null default 1,
  dirty boolean not null default false,
  touched timestamptz not null default now(),
  primary key(bucket,k)
);
alter table upi_internal.records enable row level security;
revoke all on upi_internal.records from public,anon,authenticated;
grant usage on schema upi_internal to service_role;
grant select,insert,update,delete on upi_internal.records to service_role;
create index if not exists gateway_dirty on upi_internal.records(touched) where dirty;
create unique index if not exists gateway_unique_gwp on upi_internal.records ((v->>'gatewayReference'))
  where bucket='orders' and v->>'gatewayReference' is not null;
create index if not exists gateway_due on upi_internal.records (((v->>'nextAt')::bigint))
  where bucket='outbox' and not (v ? 'deliveredAt' or v ? 'failedAt');

-- Single restricted RPC. A stale revision rolls back every change including
-- the receipt, final status and delivery job. Rows are locked in key order.
create or replace function public.upi_gateway(op text, args jsonb default '{}'::jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  rec jsonb;
  result jsonb;
  latest bigint;
  b text;
  id text;
  ts bigint := (extract(epoch from now())*1000)::bigint;
begin
  if op='health' then
    return jsonb_build_object('version',1,'ready',exists(select 1 from upi_internal.records where bucket='migration' and k='ready'));
  elsif op='probe' then
    -- Exercise insert, read and delete within this transaction only.
    id := gen_random_uuid()::text;
    insert into upi_internal.records(bucket,k,v) values('migration',id,'true');
    select v into result from upi_internal.records where bucket='migration' and k=id;
    delete from upi_internal.records where bucket='migration' and k=id;
    return result;
  elsif op='read' then
    select jsonb_agg(jsonb_build_array(r.bucket,r.k,r.rev,r.v)) into result
    from jsonb_array_elements(args) e join upi_internal.records r on r.bucket=e->>0 and r.k=e->>1;
    return coalesce(result,'[]');
  elsif op='page' then
    select jsonb_agg(jsonb_build_array(p.bucket,p.k,p.rev,p.v) order by p.k) into result from (
      select * from upi_internal.records r where r.bucket=args->>'bucket' and r.k>coalesce(args->>'after','')
        and (not (args ? 'due') or (r.bucket='outbox' and not (r.v ? 'deliveredAt' or r.v ? 'failedAt')
             and (r.v->>'nextAt')::bigint <= (args->>'due')::bigint))
      order by r.k limit 250
    ) p;
    return coalesce(result,'[]');
  elsif op='commit' then
    result := '[]';
    for rec in select value from jsonb_array_elements(args) order by value->>0,value->>1 loop
      b := rec->>0;
      id := rec->>1;
      select rev into latest from upi_internal.records where bucket=b and k=id for update;
      if coalesce(latest,0) is distinct from (rec->>2)::bigint then raise sqlstate 'U0001'; end if;
      if jsonb_array_length(rec)=3 then continue; end if;
      if latest is null then
        insert into upi_internal.records(bucket,k,v,dirty) values(b,id,rec->3,b in ('orders','outbox')) returning rev into latest;
      else
        if b='references' and (select v->>'id' from upi_internal.records where bucket=b and k=id)
           is distinct from (rec->3->>'id') then raise sqlstate 'U0001'; end if;
        if b in ('idempotency','gatewayOrders','alerts','migration') and
          (select v from upi_internal.records where bucket=b and k=id) <> (rec->3) then raise sqlstate 'U0001'; end if;
        update upi_internal.records set v=rec->3,rev=rev+1,dirty=b in ('orders','outbox'),touched=now()
          where bucket=b and k=id returning rev into latest;
      end if;
      if b in ('orders','outbox') then result:=result||jsonb_build_array(jsonb_build_array(b,id,latest)); end if;
    end loop;
    return result;
  elsif op='dirty' then
    select jsonb_agg(jsonb_build_array(p.bucket,p.k,p.rev,p.v)) into result from
      (select * from upi_internal.records where dirty order by touched limit 100) p;
    return coalesce(result,'[]');
  elsif op='ack' then
    update upi_internal.records r set dirty=false from jsonb_array_elements(args) e
      where r.bucket=e->>0 and r.k=e->>1 and r.rev=(e->>2)::bigint;
    return 'true';
  elsif op='prune' then
    delete from upi_internal.records where bucket='alerts' and (v->>'at')::bigint < ts-172800000;
    delete from upi_internal.records where bucket='outbox' and not dirty
      and coalesce(v->>'deliveredAt',v->>'failedAt')::bigint < ts-2592000000;
    delete from upi_internal.records where bucket='orders' and not dirty and v->>'status' in ('failed','pending')
      and greatest((v->>'expiresAt')::bigint,(v->>'failedAt')::bigint) < ts-604800000;
    return 'true';
  end if;
  raise exception 'Unknown gateway operation';
exception when sqlstate 'U0001' or unique_violation then return 'false';
end $$;
revoke all on function public.upi_gateway(text,jsonb) from public,anon,authenticated;
grant execute on function public.upi_gateway(text,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
