import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {catalogSpec,fetchCatalogPage,runCatalogJob} from '../src/server/transit-catalog.mjs';
import {matchSubwayIdentity} from '../src/server/subway-catalog.mjs';

test('subway catalog uses official capitalized operations and queues six timetable scopes',async()=>{
 let requested;
 const result=await fetchCatalogPage({service:'subway',operation:'GetKwrdFndSubwaySttnList',params:{},page:1},
 {env:{TAGO_SERVICE_KEY:'test'},fetchImpl:async url=>{requested=new URL(url);return {ok:true,text:async()=>JSON.stringify({header:{resultCode:'00'},body:{totalCount:1,pageNo:1,numOfRows:100,items:{item:{subwayStationId:'MTRS11133',subwayStationName:'서울역',subwayRouteName:'1호선'}}}})};}});
 assert.equal(requested.pathname,'/1613000/SubwayInfo/GetKwrdFndSubwaySttnList');
 assert.equal(requested.searchParams.has('subwayStationName'),false);
 assert.equal(result.children.length,6);assert.equal(result.done,true);
 assert.throws(()=>catalogSpec('subway','GetSubwaySttnAcctoSchdulList',{subwayStationId:'MTRS11133',dailyTypeCode:'04',upDownTypeCode:'U'}));
});
test('subway joins require unique station name and line, not just station name',()=>{
 const a={subwayStationId:'one',subwayStationName:'서울역',subwayRouteName:'1호선'};
 const b={...a,subwayStationId:'two',subwayRouteName:'4호선'};
 assert.equal(matchSubwayIdentity([a,b],'서울','1호선')?.subwayStationId,'one');
 assert.equal(matchSubwayIdentity([a,b],'서울',''),null);
 assert.equal(matchSubwayIdentity([a,{...a,subwayStationId:'duplicate'}],'서울','1호선'),null);
});

test('catalog only accepts public metadata operations and official identities',()=>{
 assert.throws(()=>catalogSpec('arrivals','getSttnNoList',{}));
 assert.throws(()=>catalogSpec('routes','getRouteInfoIem',{cityCode:'31',routeId:'../secret'}));
 assert.deepEqual(catalogSpec('routes','getRouteNoList',{cityCode:31,serviceKey:'secret'}),{service:'routes',operation:'getRouteNoList',params:{cityCode:'31'}});
});
test('one worker call fetches only one page and emits resumable child scopes',async()=>{
 let calls=0;
 const value=await fetchCatalogPage({service:'routes',operation:'getRouteNoList',params:{cityCode:'31'},page:1},
 {env:{TAGO_SERVICE_KEY:'test'},fetchImpl:async()=>{calls++;return {ok:true,text:async()=>JSON.stringify({response:{header:{resultCode:'00'},body:{totalCount:101,pageNo:1,numOfRows:100,items:{item:Array.from({length:100},(_,i)=>({routeid:`GGB${i}`}))}}}})};}});
 assert.equal(calls,1);assert.equal(value.done,false);assert.equal(value.children.length,200);
});
test('invalid capability never reaches the database or external API',async()=>{
 let calls=0;await assert.rejects(runCatalogJob({token:'bad'},{rpc:async()=>{calls++;}}));assert.equal(calls,0);
});
test('a truncated page is not published as a complete city',async()=>{
 await assert.rejects(fetchCatalogPage({service:'stops',operation:'getSttnNoList',params:{cityCode:'31'},page:1},
 {env:{TAGO_SERVICE_KEY:'test'},fetchImpl:async()=>({ok:true,text:async()=>JSON.stringify({response:{header:{resultCode:'00'},body:{totalCount:100,pageNo:1,numOfRows:100,items:{item:[{nodeid:'one'}]}}}})})}),/Incomplete catalog page/);
});
test('catalog schema protects writes, hides unfinished pages, and publishes atomically',async()=>{
 const db=new PGlite();
 try {
  await db.exec('create role anon; create role authenticated; create schema smart_metro_private;');
  await db.exec(await readFile(new URL('../supabase/migrations/202609280002_transit_catalog.sql',import.meta.url),'utf8'));
  await db.exec(await readFile(new URL('../supabase/migrations/202609280003_subway_catalog.sql',import.meta.url),'utf8'));
  assert.equal((await db.query("select count(*)::integer as count from smart_metro_private.catalog_scopes where spec->>'service'='subway'")).rows[0].count,1);
  const spec={service:'stops',operation:'getCtyCodeList',params:{}};
  const {rows:[scope]}=await db.query('select id,run_id from smart_metro_private.catalog_scopes where spec=$1',[spec]);
  await db.exec('update smart_metro_private.catalog_control set enabled=true');
  const token='a'.repeat(64),id='11111111-1111-4111-8111-111111111111';
  await db.query("insert into smart_metro_private.catalog_job values(true,$1,sha256(convert_to($2,'UTF8')),$3,now()+interval '45 seconds',false)",[id,token,scope.id]);
  await assert.rejects(db.query('select public.claim_smart_metro_catalog_job($1,$2)',[id,'b'.repeat(64)]));
  await db.query('select public.claim_smart_metro_catalog_job($1,$2)',[id,token]);
  const before=await db.query('select public.read_smart_metro_catalog($1) as value',[spec]);assert.equal(before.rows[0].value,null);
  await db.query('select public.finish_smart_metro_catalog_job($1,$2,$3)',[id,token,{rows:[{citycode:31}],total:1,done:true,children:[]}]);
  const after=await db.query('select public.read_smart_metro_catalog($1) as value',[spec]);assert.equal(after.rows[0].value.complete,true);
  await assert.rejects(db.query('select public.finish_smart_metro_catalog_job($1,$2,$3)',[id,token,{rows:[],total:0,done:true,children:[]}]));
  await db.query("update smart_metro_private.catalog_job set expires_at=now()+interval '45 seconds',claimed=false where singleton");
  await db.query('select public.claim_smart_metro_catalog_job($1,$2)',[id,token]);
  await db.query('select public.finish_smart_metro_catalog_job($1,$2,$3)',[id,token,{error:'HTTP_429'}]);
  assert.equal((await db.query("select blocked_until>now() as blocked from smart_metro_private.catalog_usage where service='stops'")).rows[0].blocked,true);
  await db.exec('set role anon');await assert.rejects(db.query('select * from smart_metro_private.catalog_scopes'));
  assert.equal((await db.query('select public.read_smart_metro_catalog($1) as value',[spec])).rows[0].value.rows[0].citycode,31);
 } finally {await db.close();}
});

// 2026-11-29 TAGO operating account: 38k route scopes used the whole daily
// budget and stop lists ran 4-35 times a day (수원 never finished).
test('catalog after the operating account: fair order across services, 20,000 per day, every 5 seconds',async()=>{
 const db=new PGlite();
 try {
  await db.exec(`create role anon; create role authenticated; create schema smart_metro_private;
   create schema net; create table net.calls(body jsonb);
   create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer) returns bigint language sql as $$ insert into net.calls values(body) returning 1::bigint $$;
   create schema cron; create table cron.job(jobname text primary key, schedule text, command text);
   create function cron.schedule(n text, s text, c text) returns bigint language sql as $$ insert into cron.job values(n,s,c) on conflict(jobname) do update set schedule=excluded.schedule, command=excluded.command returning 1::bigint $$;`);
  for(const name of ['202609280002_transit_catalog.sql','202609280003_subway_catalog.sql','202611290003_catalog_operating_quota.sql'])
   await db.exec(await readFile(new URL(`../supabase/migrations/${name}`,import.meta.url),'utf8'));
  assert.deepEqual((await db.query("select schedule from cron.job where jobname='smart-metro-catalog-worker'")).rows,[{schedule:'5 seconds'}]);
  assert.equal((await db.query('select daily_budget from smart_metro_private.catalog_control')).rows[0].daily_budget,20000);
  await db.exec(`update smart_metro_private.catalog_control set enabled=true;
   delete from smart_metro_private.catalog_scopes;
   insert into smart_metro_private.catalog_scopes(spec,next_at) values
    ('{"service":"routes","operation":"getRouteNoList","params":{"cityCode":"1"}}', now()-interval '9 days'),
    ('{"service":"stops","operation":"getSttnNoList","params":{"cityCode":"31010"}}', now()-interval '1 day');
   insert into smart_metro_private.catalog_usage(service,day,attempts) values('routes',(now() at time zone 'Asia/Seoul')::date,1500)`);
  // The older route scope waits: stops have been used least today.
  assert.equal((await db.query('select smart_metro_private.enqueue_catalog_job() as ok')).rows[0].ok,true);
  const picked=await db.query('select s.spec->>\'service\' as service from smart_metro_private.catalog_job j join smart_metro_private.catalog_scopes s on s.id=j.scope_id');
  assert.equal(picked.rows[0].service,'stops');
  // A running job holds the slot; once it is over the next one starts.
  assert.equal((await db.query('select smart_metro_private.enqueue_catalog_job() as ok')).rows[0].ok,false);
  await db.exec('update smart_metro_private.catalog_job set expires_at=now()');
  await db.exec("update smart_metro_private.catalog_usage set attempts=20000 where service='stops'");
  assert.equal((await db.query('select smart_metro_private.enqueue_catalog_job() as ok')).rows[0].ok,true);
  const next=await db.query('select s.spec->>\'service\' as service from smart_metro_private.catalog_job j join smart_metro_private.catalog_scopes s on s.id=j.scope_id');
  assert.equal(next.rows[0].service,'routes','stops are over budget, routes go on');
  await assert.rejects(db.exec('update smart_metro_private.catalog_control set daily_budget=60000'));
 } finally {await db.close();}
});
