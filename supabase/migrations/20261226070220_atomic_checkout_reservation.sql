begin;

create or replace function public.upi_gateway_reserve(args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  draft jsonb := args->'order';
  request_key text := args->>'key';
  site_id text := draft->>'siteId';
  site jsonb;
  site_revision bigint;
  prior jsonb;
  replay jsonb;
  claimed boolean;
  start_number bigint;
  reference text;
  revision bigint;
begin
  if not exists(select 1 from upi_internal.records where bucket='migration' and k='ready') then
    return jsonb_build_object('error','not_ready');
  end if;
  if args->'check' = 'true'::jsonb then
    return jsonb_build_object('ready',true);
  end if;

  if site_id is not null then
    select v,rev into site,site_revision from upi_internal.records where bucket='sites' and k=site_id;
    if site->'active' is distinct from 'true'::jsonb or
       (draft->>'source' <> 'dashboard' and
        (args->>'siteKeyHash' is null or site->>'keyHash' is distinct from args->>'siteKeyHash')) then
      if draft->>'source' = 'dashboard' then
        raise sqlstate 'UP001' using message='inactive_site';
      end if;
      raise sqlstate 'UP001' using message='unauthorized';
    end if;
    if args->>'returnOrigin' is not null and site->>'origin' is distinct from args->>'returnOrigin' then
      raise sqlstate 'UP001' using message='return_origin';
    end if;
    draft := draft || jsonb_build_object('siteName',site->>'name');
  end if;

  -- Claim and order are visible together. Contention on a replay only blocks
  -- requests with that exact idempotency key.
  insert into upi_internal.records(bucket,k,v)
  values('idempotency',request_key,jsonb_build_object(
    'id',draft->>'id','fingerprint',args->>'fingerprint','createdAt',draft->'createdAt'))
  on conflict(bucket,k) do nothing;
  claimed := found;

  if site_id is not null then
    -- Concurrent creates share the lock. A disable or key rotation cannot
    -- commit between authorization and the order write.
    perform 1 from upi_internal.records where bucket='sites' and k=site_id and rev=site_revision for share;
    if not found then raise sqlstate 'UP001' using message='site_changed'; end if;
  end if;

  if not claimed then
    select v into prior from upi_internal.records where bucket='idempotency' and k=request_key;
    if prior->>'fingerprint' is distinct from args->>'fingerprint' then
      return jsonb_build_object('error','conflict');
    end if;
    select v into replay from upi_internal.records where bucket='orders' and k=prior->>'id';
    if replay is null or replay->>'account' is distinct from draft->>'account' then
      return jsonb_build_object('error','order_unavailable');
    end if;
    return jsonb_build_object('order',replay,'created',false);
  end if;

  start_number := substring(draft->>'gatewayReference' from 4)::bigint;
  for attempt in 0..9 loop
    reference := 'GWP' || lpad(((start_number + attempt) % 100000000000000)::text,14,'0');
    draft := jsonb_set(draft,'{gatewayReference}',to_jsonb(reference));
    begin
      insert into upi_internal.records(bucket,k,v) values('gatewayOrders',reference,draft->'id');
      insert into upi_internal.records(bucket,k,v,dirty) values('orders',draft->>'id',draft,true)
      returning rev into revision;
      return jsonb_build_object('order',draft,'created',true,'revision',revision);
    exception when unique_violation then
      -- Roll back this candidate mapping before trying the next reference.
    end;
  end loop;
  raise sqlstate 'UP001' using message='reservation_conflict';
exception when sqlstate 'UP001' then
  -- Roll back any newly claimed key along with a rejected reservation.
  return jsonb_build_object('error',sqlerrm);
end $$;

revoke all on function public.upi_gateway_reserve(jsonb) from public,anon,authenticated;
grant execute on function public.upi_gateway_reserve(jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
