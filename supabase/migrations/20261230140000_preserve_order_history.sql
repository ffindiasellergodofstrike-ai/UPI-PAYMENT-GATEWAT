-- Retire every phase of the former deletion RPC, including calls from older builds.
-- Keep the job record and all historical data intact.
begin;
create or replace function public.upi_archive(op text, args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  if op = 'check' then return '{"version":2,"deletion":false}'::jsonb; end if;
  raise exception 'Legacy archive is disabled';
end $$;
revoke all on function public.upi_archive(text,jsonb) from public,anon,authenticated,service_role;
notify pgrst, 'reload schema';
commit;
