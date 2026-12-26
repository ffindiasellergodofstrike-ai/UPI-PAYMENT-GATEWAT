create or replace function public.upi_archive(op text,args jsonb)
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
  select * into strict job from upi_internal.archive_job where singleton=true for update;
  if op='start' then
    if job.until_at>now() then return '{"busy":true}'::jsonb; end if;
    update upi_internal.archive_job set owner=token,until_at=now()+interval '2 minutes',manifest=null where singleton=true;
    return jsonb_build_object('pending',job.pending);
  end if;
  if job.owner is distinct from token or job.until_at<=now() then raise exception 'Archive lease expired'; end if;
  if op='release' then
    update upi_internal.archive_job set owner=null,until_at=null,manifest=null where singleton=true;
  elsif op='ack' then
    update upi_internal.archive_job set pending=null,completed_at=now() where singleton=true;
  elsif op='select' and job.pending is null then
    select jsonb_object_agg(k,rev),jsonb_agg(v) into batch,rows_out from
      (select * from upi_internal.archive_candidates order by (v->>'createdAt')::bigint,k limit 3000) q;
    update upi_internal.archive_job set manifest=batch where singleton=true;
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
    update upi_internal.archive_job set manifest=null,pending=batch,receipt=(args->>'messageId')::bigint where singleton=true;
    return batch;
  else raise exception 'Invalid archive phase';
  end if;
  return 'true';
end $$;
revoke all on function public.upi_archive(text,jsonb) from public,anon,authenticated;
grant execute on function public.upi_archive(text,jsonb) to service_role;
notify pgrst,'reload schema';
