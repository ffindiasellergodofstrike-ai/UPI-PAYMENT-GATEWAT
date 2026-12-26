-- Disable the old unconditional prune even for maintenance on older deployments.
do $guard$
declare f text := pg_get_functiondef('public.upi_gateway(text,jsonb)'::regprocedure);
begin
  if position('elsif op=''prune'' then' in f)=0 then raise exception 'Unknown ledger version'; end if;
  f := regexp_replace(f, 'elsif op=''prune'' then.*?return ''true'';', 'elsif op=''prune'' then return ''true'';');
  if f like '%delete from upi_internal.records where bucket=''orders''%' then raise exception 'Unsafe prune'; end if;
  execute f;
end $guard$;

create table upi_internal.archive_job (
  singleton boolean primary key default true check(singleton),
  owner uuid, until_at timestamptz, manifest jsonb, pending jsonb,
  receipt bigint, completed_at timestamptz
);
alter table upi_internal.archive_job enable row level security;
revoke all on upi_internal.archive_job from public,anon,authenticated;
grant select,update on upi_internal.archive_job to service_role;
insert into upi_internal.archive_job(singleton) values(true);
create index archive_hook_order on upi_internal.records ((v#>>'{body,payment,id}')) where bucket='outbox';

-- Require a final state, a finished projection and no outstanding delivery.
create view upi_internal.archive_candidates with (security_invoker=true) as
select r.k,r.rev,r.v from upi_internal.records r
where r.bucket='orders' and not r.dirty and r.k=r.v->>'id'
  and r.v->>'status' in ('pending','failed','succeeded')
  and nullif(r.v->>'reviewReason','') is null
  and (case r.v->>'status' when 'pending' then r.v->>'expiresAt'
       when 'failed' then r.v->>'failedAt' else r.v->>'succeededAt' end)::bigint
       <= extract(epoch from now()-interval '72 hours')*1000
  and greatest((r.v->>'expiresAt')::bigint,(r.v->>'matchUntil')::bigint)<extract(epoch from now())*1000
  and not exists (select 1 from upi_internal.records h where h.bucket='outbox'
    and h.v#>>'{body,payment,id}'=r.k and (h.dirty or
      coalesce((h.v->>'deliveredAt')::bigint,(h.v->>'failedAt')::bigint,9223372036854775807)
        > extract(epoch from now()-interval '72 hours')*1000));
revoke all on upi_internal.archive_candidates from public,anon,authenticated;
grant select on upi_internal.archive_candidates to service_role;

create function public.upi_archive(op text,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  job upi_internal.archive_job%rowtype;
  token uuid := (args->>'token')::uuid;
  batch jsonb;
  rows_out jsonb;
  ids text[];
begin
  if op='check' then return '{"version":1}'::jsonb; end if;
  if token is null then raise exception 'No archive lease'; end if;
  select * into strict job from upi_internal.archive_job for update;
  if op='start' then
    if job.until_at>now() then return '{"busy":true}'::jsonb; end if;
    update upi_internal.archive_job set owner=token,until_at=now()+interval '2 minutes',manifest=null;
    return jsonb_build_object('pending',job.pending);
  end if;
  if job.owner is distinct from token or job.until_at<=now() then raise exception 'Archive lease expired'; end if;
  if op='release' then
    update upi_internal.archive_job set owner=null,until_at=null,manifest=null;
  elsif op='ack' then
    update upi_internal.archive_job set pending=null,completed_at=now();
  elsif op='select' and job.pending is null then
    select jsonb_object_agg(k,rev),jsonb_agg(v) into batch,rows_out from
      (select * from upi_internal.archive_candidates order by (v->>'createdAt')::bigint,k limit 3000) q;
    update upi_internal.archive_job set manifest=batch;
    return coalesce(rows_out,'[]');
  elsif op='sent' and job.manifest is not null and job.pending is null then
    if coalesce((args->>'messageId')::bigint,0)<=0 or
       (args->'manifest') is distinct from to_jsonb(array(select k from jsonb_object_keys(job.manifest) k order by k))
       then raise exception 'Missing receipt or wrong export'; end if;
    -- Lock only this batch, after Telegram accepted the workbook. Recheck revisions.
    perform 1 from upi_internal.records where bucket='orders' and job.manifest ? k order by k for update;
    select array_agg(k) into ids from upi_internal.archive_candidates
      where job.manifest->k=to_jsonb(rev);
    if coalesce(cardinality(ids),0) <> jsonb_array_length(args->'manifest') then raise exception 'Batch changed'; end if;
    with removed as (
      delete from upi_internal.records where
        (bucket='orders' and k=any(ids)) or
        (bucket='gatewayOrders' and (v#>>'{}')=any(ids)) or
        (bucket='idempotency' and v->>'id'=any(ids)) or
        (bucket='outbox' and v#>>'{body,payment,id}'=any(ids)) or
        (bucket='alerts' and v->>'orderId'=any(ids))
      returning bucket,k
    ) select jsonb_agg(jsonb_build_array(bucket,k)) into batch from removed;
    update upi_internal.archive_job set manifest=null,pending=batch,receipt=(args->>'messageId')::bigint;
    return batch;
  else raise exception 'Invalid archive phase';
  end if;
  return 'true';
end $$;
revoke all on function public.upi_archive(text,jsonb) from public,anon,authenticated;
grant execute on function public.upi_archive(text,jsonb) to service_role;
notify pgrst,'reload schema';
