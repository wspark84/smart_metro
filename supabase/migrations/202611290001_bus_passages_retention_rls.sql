-- 이노치 예상시간표 기록(bus_passages) 보관·보호 (2026-11-29)
-- 1) RLS on: the table is only reached through the two SECURITY DEFINER RPCs
--    owned by postgres (the table owner, which RLS does not restrict). With RLS
--    on and no policy, any other role that is ever granted access still reads
--    nothing. FORCE is deliberately not used: it would block those RPCs.
-- 2) Retention: reads use the last 70 days; rows older than 120 days are
--    deleted daily at 03:40 KST.
-- 3) Account deletion: the recording account is cleared (set null) when the
--    auth user is deleted, so a passage no longer points at a deleted person.
begin;

alter table smart_metro_private.bus_passages enable row level security;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'bus_passages_recorded_by_fkey') then
    -- Rows whose account is already gone lose the link before the constraint.
    update smart_metro_private.bus_passages b set recorded_by = null
      where recorded_by is not null and not exists (select 1 from auth.users u where u.id = b.recorded_by);
    alter table smart_metro_private.bus_passages
      add constraint bus_passages_recorded_by_fkey foreign key (recorded_by) references auth.users(id) on delete set null;
  end if;
end $$;

create index if not exists bus_passages_service_date on smart_metro_private.bus_passages(service_date);
create index if not exists bus_passages_recorded_by on smart_metro_private.bus_passages(recorded_by) where recorded_by is not null;

create or replace function smart_metro_private.purge_bus_passages(p_keep_days integer default 120)
returns integer language plpgsql security definer set search_path = '' as $$
declare removed integer;
begin
  if p_keep_days < 70 then raise exception 'keep at least the 70 days the timetable reads' using errcode = '22023'; end if;
  delete from smart_metro_private.bus_passages
    where service_date < (now() at time zone 'Asia/Seoul')::date - p_keep_days;
  get diagnostics removed = row_count;
  return removed;
end; $$;
revoke all on function smart_metro_private.purge_bus_passages(integer) from public, anon, authenticated;

-- 18:40 UTC = 03:40 KST. cron.schedule with an existing name replaces it.
select cron.schedule('smart-metro-purge-bus-passages', '40 18 * * *', 'select smart_metro_private.purge_bus_passages();');

commit;
