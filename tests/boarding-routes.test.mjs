import test from 'node:test';
import assert from 'node:assert/strict';
import {lookupBoardingRoutes} from '../src/server/boarding-routes.mjs';
const binding={provider:'tago',nodeId:'GGB228002046',cityCode:'31200',stationName:'손곡중학교',posX:127.1,posY:37.3};
const tago={...binding,stationId:binding.nodeId,stationNumber:'47956'};
const regional={stationId:'official-regional-id',stationName:binding.stationName,stationNumber:'47956',posX:127.1,posY:37.3};
const options={env:{TAGO_SERVICE_KEY:'test',GYEONGGI_SERVICE_KEY:'test'},primary:async()=>({routes:[]}),nearby:async()=>[tago],stations:async()=>[regional],routes:async({stationId})=>{assert.equal(stationId,regional.stationId);return [{routeId:'R',routeNumber:'17'}];}};
test('empty TAGO routes resolve exact officially verified regional station and routes',async()=>{
 const result=await lookupBoardingRoutes(binding,options);
 assert.equal(result.provider,'gyeonggi');assert.equal(result.routes[0].routeId,'R');
 assert.equal(result.verifiedStation.stationId,regional.stationId);
 assert.equal(result.verifiedStation.nodeId,'');
});
test('TAGO failure can recover through verified regional route lookup',async()=>{
 assert.equal((await lookupBoardingRoutes(binding,{...options,primary:async()=>{throw Error('upstream');}})).routes.length,1);
});
test('a Gyeonggi stop lists every route from GBIS even when TAGO lists some (2026-11-29: 201 only, 1·7·999 missing)',async()=>{
 // TAGO (the stop's own city) answers with 201 only, as it did in production.
 const result=await lookupBoardingRoutes(binding,{...options,primary:async()=>({routes:[{routeId:'T201',routeNumber:'201'}]}),
   routes:async()=>['1','7','201','999'].map(n=>({routeId:`R${n}`,routeNumber:n}))});
 assert.equal(result.provider,'gyeonggi');
 assert.deepEqual(result.routes.map(r=>r.routeNumber),['1','7','201','999']);
});
test('when GBIS cannot confirm the stop, TAGO routes are still used; non-Gyeonggi stops never call GBIS',async()=>{
 const result=await lookupBoardingRoutes(binding,{...options,primary:async()=>({routes:[{routeId:'original'}]}),stations:async()=>[]});
 assert.equal(result.routes[0].routeId,'original');
 const tagoOnly=await lookupBoardingRoutes({...binding,nodeId:'DJB8001',cityCode:'25'},{...options,primary:async()=>({routes:[{routeId:'daejeon'}]}),nearby:()=>assert.fail()});
 assert.equal(tagoOnly.routes[0].routeId,'daejeon');
});

test('TAGO numeric stop number keeps its leading zero for regional lookup',async()=>{
 const result=await lookupBoardingRoutes(binding,{...options,
   nearby:async()=>[{...tago,stationNumber:'4413'}],
   stations:async({keyword})=>keyword==='04413'?[{...regional,stationNumber:'04413'}]:
     Array.from({length:10},(_,i)=>({...regional,stationId:`unrelated-${i}`,stationNumber:`14413${i}`})),
 });
 assert.equal(result.verifiedStation.stationId,regional.stationId);
});
test('opposite stop, mismatched identity, missing location and ambiguous stops fail closed',async()=>{
 for(const overrides of [
  {stations:async()=>[{...regional,stationNumber:'47957'}]},
  {stations:async()=>[{...regional,posX:127.2}]},
  {stations:async()=>[regional,{...regional,stationId:'other'}]},
  {nearby:async()=>[{...tago,nodeId:'GGBother'}]},
 ]) await assert.rejects(lookupBoardingRoutes(binding,{...options,...overrides,routes:()=>assert.fail('must not query an unverified stop')}));
 assert.deepEqual(await lookupBoardingRoutes({...binding,posX:undefined},{...options,nearby:()=>assert.fail()}),{routes:[]});
});

// 2026-11-29: outside Gyeonggi a border stop is registered in each city and
// TAGO lists only the asked city's routes. Twin stops (same name, within 40 m,
// another city) add their routes, each keeping its own city and stop number.
test('a TAGO border stop also lists the routes of its twin in the neighbouring city',async()=>{
 const here={provider:'tago',nodeId:'MPB100',cityCode:'36010',stationName:'2호광장',posX:126.40,posY:34.80};
 const twin={nodeId:'TSB200',cityCode:'36480',stationName:'2호 광장',posX:126.40005,posY:34.80003};   // ~6 m: same stop
 const across={nodeId:'TSB250',cityCode:'36480',stationName:'2호광장',posX:126.4002,posY:34.8001};    // ~21 m: across the road
 const other={nodeId:'TSB400',cityCode:'36480',stationName:'다른정류장',posX:126.40,posY:34.80};
 const asked=[];
 const result=await lookupBoardingRoutes(here,{env:{TAGO_SERVICE_KEY:'t'},nearby:async()=>[{...here,stationNumber:'1'},twin,across,other],
  primary:async b=>{asked.push(`${b.cityCode}:${b.nodeId}`);
   return b.cityCode==='36010' ? {provider:'tago',routes:[{routeId:'M1',routeNumber:'1',startStationName:'목포역',destinationName:'남악',cityCode:'36010',nodeId:'MPB100'}]}
     : {provider:'tago',routes:[{routeId:'Y1',routeNumber:'1',startStationName:'목포역',destinationName:'남악'},
       {routeId:'Y1B',routeNumber:'1',startStationName:'영암터미널',destinationName:'삼호'},{routeId:'Y200',routeNumber:'200'}]};}});
 assert.deepEqual(asked,['36010:MPB100','36480:TSB200'],'only the same-place twin is asked, not the stop across the road');
 // Same number and same ends = the same bus once; a different "1" of the other city stays.
 assert.deepEqual(result.routes.map(r=>[r.routeId,r.cityCode,r.nodeId]),[['M1','36010','MPB100'],['Y1B','36480','TSB200'],['Y200','36480','TSB200']]);
 // The stop's own city lists nothing: the twin's routes are still found.
 const empty=await lookupBoardingRoutes(here,{env:{TAGO_SERVICE_KEY:'t'},nearby:async()=>[twin],
  primary:async b=>b.cityCode==='36010' ? {provider:'tago',routes:[]} : {provider:'tago',routes:[{routeId:'Y200',routeNumber:'200'}]}});
 assert.deepEqual(empty.routes.map(r=>r.routeId),['Y200']);
 // Twin lookup trouble never loses the stop's own routes.
 const safe=await lookupBoardingRoutes(here,{env:{TAGO_SERVICE_KEY:'t'},nearby:async()=>{throw Error('down');},
  primary:async()=>({provider:'tago',routes:[{routeId:'M1',routeNumber:'1'}]})});
 assert.deepEqual(safe.routes.map(r=>r.routeId),['M1']);
});
