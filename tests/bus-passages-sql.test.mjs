import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const migration = name => readFile(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');

// 이노치 예상시간표 기록: RLS, 120-day retention and account-deletion unlinking (2026-11-29).
test('bus passages: RPCs still work with RLS on, old rows are purged, deleted accounts are unlinked', async () => {
  const db = new PGlite();
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
  try {
    await db.exec(`create role anon; create role authenticated; create schema auth;
      create table auth.users(id uuid primary key); insert into auth.users values('${a}'),('${b}');
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
      grant usage on schema auth to anon, authenticated; grant execute on function auth.uid() to anon, authenticated;
      create schema smart_metro_private;
      create table smart_metro_private.alarm_jobs(user_id uuid, job_id uuid, token_hash bytea, claimed boolean, expires_at timestamptz);
      create schema cron; create table cron.job(jobname text primary key, schedule text, command text);
      create function cron.schedule(n text, s text, c text) returns bigint language sql as
        $$ insert into cron.job values(n, s, c) on conflict(jobname) do update set schedule = excluded.schedule, command = excluded.command returning 1::bigint $$;`);
    await db.exec(await migration('202611090001_bus_passages.sql'));
    await db.exec(await migration('202611290001_bus_passages_retention_rls.sql'));
    // Applying twice is harmless (constraint guarded, cron job replaced by name).
    await db.exec(await migration('202611290001_bus_passages_retention_rls.sql'));

    const rls = await db.query("select relrowsecurity from pg_class where oid = 'smart_metro_private.bus_passages'::regclass");
    assert.equal(rls.rows[0].relrowsecurity, true);
    const jobs = await db.query("select schedule, command from cron.job where jobname = 'smart-metro-purge-bus-passages'");
    assert.deepEqual(jobs.rows, [{schedule:'40 18 * * *', command:'select smart_metro_private.purge_bus_passages();'}]);

    // A signed-in person records and reads through the RPCs, with RLS on.
    await db.exec(`set test.uid = '${a}'; set role authenticated`);
    const passage = {provider:'gyeonggi', cityCode:'31010', stationId:'203000426', routeId:'241201001', routeNumber:'37', passedAt:new Date().toISOString()};
    const added = await db.query('select public.record_smart_metro_bus_passages($1::jsonb) as n', [JSON.stringify([passage])]);
    assert.equal(added.rows[0].n, 1);
    const read = await db.query('select public.smart_metro_bus_passage_days($1::jsonb) as d',
      [JSON.stringify([{provider:'gyeonggi', cityCode:'31010', stationId:'203000426', routeId:'241201001'}])]);
    assert.equal(Object.values(read.rows[0].d[0].days).flat().length, 1);
    // Direct table access stays closed.
    await assert.rejects(db.query('select * from smart_metro_private.bus_passages'), /permission denied/);
    await assert.rejects(db.query('select smart_metro_private.purge_bus_passages()'), /permission denied/);
    await db.exec('reset role; reset test.uid');

    // Retention: 121 and 200 days old go, 120 and 70 days old stay.
    for (const [age, who] of [[200, b], [121, b], [120, b], [70, b]]) {
      await db.query(`insert into smart_metro_private.bus_passages(provider, city_code, station_id, route_id, passed_at, service_date, recorded_by)
        values('tago', '25', 'DJB1', 'R1', now() - make_interval(days => $1), (now() at time zone 'Asia/Seoul')::date - $1::int, $2)`, [age, who]);
    }
    const purged = await db.query('select smart_metro_private.purge_bus_passages() as n');
    assert.equal(purged.rows[0].n, 2);
    await assert.rejects(db.query('select smart_metro_private.purge_bus_passages(30)'), /70 days/);
    assert.equal((await db.query('select count(*)::int as n from smart_metro_private.bus_passages')).rows[0].n, 3);

    // Account deletion clears the link, the bus times stay.
    await db.query('delete from auth.users where id = $1', [b]);
    const left = await db.query('select count(*)::int as n, count(recorded_by)::int as linked from smart_metro_private.bus_passages');
    assert.deepEqual(left.rows[0], {n:3, linked:1});
  } finally { await db.close(); }
});
