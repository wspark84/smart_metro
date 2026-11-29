import {searchLiveStationRoutes,searchGyeonggiStations,searchGyeonggiStationRoutes} from './bus-providers.mjs';
import {searchTagoNearbyStations} from './tago-api.mjs';
import {sameHeadwayStation} from './tago-headway-binding.mjs';
import {haversineDistanceMeters} from '../logic/commute.js';

// A stop registered in two cities sits at (nearly) the same coordinates; the
// stop across the road is usually 20 m or more away (Codex review 2026-11-29).
const TWIN_RADIUS_M=15;
// Same bus only when number and both ends agree; two cities can each run a "1".
const routeIdentity=r=>[r.routeNumber,r.startStationName || '',r.destinationName || ''].map(String).join('|');
const knownEnds=r=>Boolean(r.startStationName && r.destinationName);
const stopName=v=>String(v || '').replace(/[\s.,·()\-]/g,'').replace(/(정류장|정류소)$/,'');

// Resolve identities from both official APIs; never manufacture a regional ID.
export async function lookupBoardingRoutes(binding, {
  primary=searchLiveStationRoutes, nearby=searchTagoNearbyStations,
  stations=searchGyeonggiStations, routes=searchGyeonggiStationRoutes, env=process.env,
}={}) {
  const nodeId=String(binding.nodeId || binding.stationId || '');
  const x=Number(binding.posX),y=Number(binding.posY);
  const regionalReady=binding.provider==='tago' && nodeId.startsWith('GGB') && Boolean(env.GYEONGGI_SERVICE_KEY) &&
    Number.isFinite(x) && Number.isFinite(y) && x>=124 && x<=132 && y>=33 && y<=39;
  // 2026-11-29 매원초등학교(용인 31140): TAGO lists only the routes registered
  // in the stop's own city (201), so 1·7·999 registered in 수원 never showed.
  // A Gyeonggi stop is resolved through GBIS first, which lists every route
  // at the stop; TAGO's own list is used only when that resolution fails.
  if(regionalReady) {
    try { return await regionalRoutes(); }
    catch(regionalError) {
      let original;
      try { original=await primary(binding); } catch { throw regionalError; }
      if(original?.routes?.length) return original;
      throw regionalError;
    }
  }
  let original, failure;
  try { original=await primary(binding); } catch(error) { failure=error; }
  if(failure) throw failure;
  return withBorderTwins(original);

  // 2026-11-29: outside Gyeonggi there is no province-wide API. A stop on a
  // city border is often registered in both cities (same place and name, the
  // same or a different stop number), and TAGO lists only the routes of the
  // city it is asked about. Routes of the twin stops are added, each keeping
  // its own city and stop number so its arrivals are asked in that city.
  async function withBorderTwins(result) {
    if(binding.provider!=='tago' || !Number.isFinite(x) || !Number.isFinite(y)) return result;
    let twins;
    try {
      const here={lat:y,lng:x};
      twins=(await nearby({serviceKey:env.TAGO_SERVICE_KEY,lat:y,lng:x})).filter(s=>
        String(s.cityCode)!==String(binding.cityCode) && stopName(s.stationName)===stopName(binding.stationName) &&
        (haversineDistanceMeters(here,{lat:Number(s.posY),lng:Number(s.posX)}) ?? Infinity)<=TWIN_RADIUS_M);
    } catch { return result; }
    const routes=[...(result?.routes || [])];
    const seen=new Set(routes.filter(knownEnds).map(routeIdentity));
    for(const twin of twins) {
      const nodeId=String(twin.nodeId || twin.stationId);
      let found;
      try { found=await primary({...binding,cityCode:twin.cityCode,nodeId,stationId:nodeId}); } catch { continue; }
      for(const route of found?.routes || []) {
        if(knownEnds(route) && seen.has(routeIdentity(route))) continue; // same bus listed by both cities
        if(knownEnds(route)) seen.add(routeIdentity(route));
        routes.push({...route,cityCode:String(twin.cityCode),nodeId,stationId:nodeId});
      }
    }
    return routes.length===(result?.routes?.length || 0) ? result : {...(result || {provider:'tago'}),routes};
  }

  async function regionalRoutes() {
  const official=await nearby({serviceKey:env.TAGO_SERVICE_KEY,lat:y,lng:x});
  const matches=official.filter(s=>String(s.nodeId || s.stationId)===nodeId && String(s.cityCode)===String(binding.cityCode));
  if(matches.length!==1) throw new Error('선택한 정류장의 공식 위치를 다시 확인하지 못했습니다. 지도에서 다시 선택해 주세요.');
  const source=matches[0];
  if(!sameHeadwayStation(source,{...source,posX:x,posY:y,stationName:binding.stationName}))
    throw new Error('저장된 위치와 공식 정류장 위치가 일치하지 않습니다. 지도에서 다시 선택해 주세요.');
  // TAGO serializes nodeno as a number, losing the leading zero. A partial
  // four-digit GBIS search can fill its result page with unrelated stops.
  const rawNumber=String(source.stationNumber || '').trim();
  const keyword=/^\d{4}$/.test(rawNumber)?rawNumber.padStart(5,'0'):rawNumber;
  const regional=await stations({serviceKey:env.GYEONGGI_SERVICE_KEY,keyword});
  const verified=regional.filter(s=>sameHeadwayStation(source,s));
  if(verified.length!==1) console.error('[station-match]',JSON.stringify({
    count:regional.length,numberLength:String(source.stationNumber || '').length,
    numberMatches:regional.filter(s=>String(s.stationNumber).replace(/^0+/,'')===String(source.stationNumber).replace(/^0+/,'')).length,
    nameMatches:regional.filter(s=>String(s.stationName).replace(/[\s.,·]/g,'')===String(source.stationName).replace(/[\s.,·]/g,'')).length,
    locations:regional.filter(s=>s.posX && s.posY).length,
  }));
  if(verified.length!==1) throw new Error('경기도 정류장의 번호·이름·위치를 하나로 확정하지 못했습니다. 다른 정류장에 연결하지 않았습니다.');
  const station={...verified[0],provider:'gyeonggi',providerLabel:'경기도 버스',selectionId:`gyeonggi:${verified[0].stationId}`,nodeId:''};
  const found=await routes({serviceKey:env.GYEONGGI_SERVICE_KEY,stationId:station.stationId});
  return {provider:'gyeonggi',routes:found,verifiedStation:station};
  }
}
