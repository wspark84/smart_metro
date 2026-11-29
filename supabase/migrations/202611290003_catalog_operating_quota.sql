-- 전국 정류장·노선 목록 수집: TAGO 운영계정 승인(2026-11-29) 후 처리량 조정
-- Before: one job every 30 seconds and 2,000 attempts per service per day
-- (sized for the 10,000/day development account), picked by oldest next_at.
-- 38k route scopes used the whole budget every day, so stop lists ran 4-35
-- times a day and cities such as 수원 never finished (44k scopes were due).
-- 1) Budget 20,000 per service per day (the operating quota is far larger
--    and is shared with live lookups, so the catalog keeps a bounded share).
-- 2) Fair order: the service used least today goes first, then oldest due.
-- 3) One job every 5 seconds; a finished job frees the slot at once
--    (finish_smart_metro_catalog_job sets expires_at=now()).
alter table smart_metro_private.catalog_control drop constraint if exists catalog_control_daily_budget_check;
alter table smart_metro_private.catalog_control add constraint catalog_control_daily_budget_check check (daily_budget between 1 and 50000);
update smart_metro_private.catalog_control set daily_budget = 20000 where singleton;

create or replace function smart_metro_private.enqueue_catalog_job()
returns boolean language plpgsql security definer set search_path = '' as $$
declare s smart_metro_private.catalog_scopes; token text; job uuid; today date := (now() at time zone 'Asia/Seoul')::date; budget integer;
begin
 if not pg_try_advisory_xact_lock(928002) then return false; end if;
 select daily_budget into budget from smart_metro_private.catalog_control where singleton and enabled;
 if not found then return false; end if;
 if exists(select 1 from smart_metro_private.catalog_job where expires_at>now()) then return false; end if;
 select c.* into s from smart_metro_private.catalog_scopes c
   left join smart_metro_private.catalog_usage u on u.service=c.spec->>'service' and u.day=today
   where c.next_at<=now() and coalesce(u.attempts,0)<budget and (u.blocked_until is null or u.blocked_until<=now())
   order by case c.spec->>'operation' when 'getCtyCodeList' then 0 else 1 end, coalesce(u.attempts,0), c.next_at, c.id
   limit 1 for update of c;
 if not found then return false; end if;
 token:=replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-',''); job:=gen_random_uuid();
 insert into smart_metro_private.catalog_usage(service,day,attempts) values(s.spec->>'service',today,1) on conflict(service,day) do update set attempts=catalog_usage.attempts+1;
 insert into smart_metro_private.catalog_job(singleton,job_id,token_hash,scope_id,expires_at,claimed) values(true,job,sha256(convert_to(token,'UTF8')),s.id,now()+interval '45 seconds',false)
   on conflict(singleton) do update set job_id=excluded.job_id,token_hash=excluded.token_hash,scope_id=excluded.scope_id,expires_at=excluded.expires_at,claimed=false;
 perform net.http_post(url:='https://smart-metro.vercel.app/api/catalog-worker',headers:='{"Content-Type":"application/json"}'::jsonb,body:=jsonb_build_object('jobId',job,'token',token),timeout_milliseconds:=25000);
 return true;
end; $$;
revoke all on function smart_metro_private.enqueue_catalog_job() from public, anon, authenticated;

-- cron.schedule with an existing name replaces its schedule.
select cron.schedule('smart-metro-catalog-worker', '5 seconds', 'select smart_metro_private.enqueue_catalog_job();');
