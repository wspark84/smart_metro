import test from 'node:test';
import assert from 'node:assert/strict';
import {searchNearbyBoardingStations} from '../src/server/nearby-stations.mjs';
const point={lat:37.33,lng:127.09};
test('national API failure falls back to official regional IDs and positions',async()=>{
 const result=await searchNearbyBoardingStations(point,{env:{GYEONGGI_SERVICE_KEY:'test'},tago:async()=>{throw Error('TAGO 99');},fetchImpl:async url=>{
  assert.equal(url.pathname,'/6410000/busstationservice/v2/getBusStationAroundListv2');
  assert.equal(url.searchParams.get('x'),'127.09');
  return {ok:true,json:async()=>({response:{msgHeader:{resultCode:0},msgBody:{busStationList:[{stationId:'228001',stationName:'손곡중학교',mobileNo:'47956',x:127.09,y:37.33},{stationId:'far',stationName:'다른 정류장',x:128,y:37.33}]}}})};
 }});
 assert.equal(result.provider,'gyeonggi');assert.equal(result.stations.length,1);
 assert.equal(result.stations[0].stationNumber,'47956');assert.equal(result.stations[0].selectionId,'gyeonggi:228001');
});
test('valid national results do not call a fallback, invalid coordinates never call providers',async()=>{
 const stations=[{nodeId:'GGB1'}];
 const result=await searchNearbyBoardingStations(point,{tago:async()=>stations,fetchImpl:()=>{throw Error('unexpected');}});
 assert.deepEqual(result,{provider:'tago',stations});
 await assert.rejects(searchNearbyBoardingStations({lat:'',lng:127},{tago:()=>{throw Error('unexpected');}}),/올바르지/);
});

// 2026-11-29 원천동: the saved catalog only had the 용인 stops (수원 not
// downloaded yet), so the two stops under the map pin were missing. Live
// results are always merged in; the catalog alone is only a fallback.
test('a partial saved catalog is merged with live results, not used alone', async () => {
  const saved = [{nodeId:'GGB203000433', cityCode:'31140', stationName:'수원컨벤션센터', posX:'127.056', posY:'37.285', provider:'tago'}];
  const live = [{nodeId:'GGB203000092', cityCode:'31010', stationName:'자연앤자이아파트.중흥S클래스', posX:'127.0555', posY:'37.2845'},
    {nodeId:'GGB203000433', cityCode:'31140', stationName:'수원컨벤션센터', posX:'127.056', posY:'37.285'}];
  const result = await searchNearbyBoardingStations(point, {tago:async () => live, catalog:async () => saved, fetchImpl:() => { throw Error('unexpected'); }});
  assert.deepEqual(result.stations.map(s => s.nodeId).sort(), ['GGB203000092', 'GGB203000433']);
  assert.equal(result.source, 'merged');
  // The same stop renamed since it was saved: the live answer wins.
  const renamed = await searchNearbyBoardingStations(point, {tago:async () => [{...saved[0], stationName:'수원컨벤션센터(신)'}], catalog:async () => saved, fetchImpl:() => { throw Error('unexpected'); }});
  assert.equal(renamed.stations[0].stationName, '수원컨벤션센터(신)');
  // Live down and no regional key: the saved catalog still answers.
  const fallback = await searchNearbyBoardingStations(point, {env:{}, tago:async () => { throw Error('TAGO 99'); }, catalog:async () => saved});
  assert.deepEqual(fallback, {provider:'tago', stations:saved, source:'database'});
  // Live down with a regional key: regional rows plus the saved ones, each keeping its provider.
  const mixed = await searchNearbyBoardingStations(point, {env:{GYEONGGI_SERVICE_KEY:'test'}, tago:async () => [], catalog:async () => saved,
    fetchImpl:async () => ({ok:true, json:async () => ({response:{msgHeader:{resultCode:0}, msgBody:{busStationList:[{stationId:'228001', stationName:'손곡중학교', mobileNo:'47956', x:127.09, y:37.33}]}}})})});
  assert.equal(mixed.provider, 'tago');
  assert.deepEqual(mixed.stations.map(s => s.provider), ['gyeonggi', 'tago']);
});
