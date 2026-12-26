-- Only the gateway service can submit drafts. Preserve the existing permission,
-- fingerprint and account checks for each item. Lock keys in a stable order.
create or replace function public.upi_gateway_reserve_batch(args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  item record;
  replies jsonb;
begin
  if jsonb_typeof(args) is distinct from 'array' or jsonb_array_length(args) not between 1 and 16 then
    raise exception 'Invalid reservation batch';
  end if;
  replies := args;
  for item in select value, ordinality from jsonb_array_elements(args) with ordinality
              order by value->>'key',ordinality loop
    replies := jsonb_set(replies,array[(item.ordinality-1)::text],public.upi_gateway_reserve(item.value));
  end loop;
  return replies;
end $$;
revoke all on function public.upi_gateway_reserve_batch(jsonb) from public,anon,authenticated;
grant execute on function public.upi_gateway_reserve_batch(jsonb) to service_role;
notify pgrst,'reload schema';
