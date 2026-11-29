import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

// 2026-11-29 review: recording-only users keep their watch after the arrival
// time, and people whose alarm is on today are scheduled first.
test('alarm jobs: armed users first, recording watch keeps a job until the bus has passed', async () => {
  const db = new PGlite();
  const armed = '11111111-1111-4111-8111-111111111111', recorder = '22222222-2222-4222-8222-222222222222', done = '33333333-3333-4333-8333-333333333333';
  try {
    await db.exec(`create role anon; create role authenticated; create schema smart_metro_private;
      create table smart_metro_private.alarm_control(singleton boolean primary key, enabled boolean); insert into smart_metro_private.alarm_control values(true,true);
      create table smart_metro_private.alarm_jobs(user_id uuid primary key, job_id uuid, token_hash bytea, expires_at timestamptz, claimed boolean, checkpointed boolean, scheduled_at timestamptz, last_status text);
      create table public.smart_metro_documents(user_id uuid, document_key text, payload jsonb);
      create schema net; create table net.calls(n serial, body jsonb);
      create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer) returns bigint language sql as $$ insert into net.calls(body) values(body) returning 1::bigint $$;`);
    await db.exec(await readFile(new URL('../supabase/migrations/202611290004_recording_watch_and_alarm_priority.sql', import.meta.url), 'utf8'));
    const today = (await db.query("select to_char(now() at time zone 'Asia/Seoul','YYYY-MM-DD') as d")).rows[0].d;
    const soon = (await db.query("select to_char((now() at time zone 'Asia/Seoul') + interval '2 hours','HH24:MI') as t")).rows[0].t;
    const home = (extra) => ({commute:{planningBindingKey:'k'}, live:{provider:'gyeonggi'}, user:{requiredArrivalTime:soon}, schedule:{...extra}});
    // The recorder has no arrival time soon, only a watch on the told bus (past the arrival time).
    await db.query("insert into public.smart_metro_documents values($1,'app-state',$2),($3,'app-state',$4),($5,'app-state',$6)",
      [recorder, {...home({snoozeDate:today}), user:{requiredArrivalTime:'00:00'}}, armed, home({oneTimeDate:today}), done, {...home({snoozeDate:today}), user:{requiredArrivalTime:'00:00'}}]);
    await db.query("insert into public.smart_metro_documents values($1,'alarm-runtime',$2),($3,'alarm-runtime',$4)",
      [recorder, {recordingOptions:{watchUntil:new Date(Date.now() + 10 * 60_000).toISOString().replace(/\.\d+Z$/, 'Z')}},
       done, {recordingOptions:{watchUntil:new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, 'Z')}}]);
    // Make the recorder the "oldest scheduled" so only the armed flag can put the armed user first.
    await db.query("insert into smart_metro_private.alarm_jobs(user_id,expires_at,scheduled_at) values($1, now()-interval '1 minute', now()-interval '1 day')", [armed]);
    assert.equal((await db.query('select smart_metro_private.enqueue_alarm_jobs() as n')).rows[0].n, 2);
    const order = (await db.query('select j.user_id from net.calls c join smart_metro_private.alarm_jobs j on j.job_id=(c.body->>\'jobId\')::uuid order by c.n')).rows.map(r => r.user_id);
    assert.deepEqual(order, [armed, recorder], 'armed first; the finished watch gets no job');
  } finally { await db.close(); }
});
