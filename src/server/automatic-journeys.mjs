import {combineDateAndTime} from '../logic/commute.js';
import {lookupBoardingRoutes} from './boarding-routes.mjs';
import {fetchTransitRoutes} from './transit-providers.mjs';
import {fetchWithTimeout} from './upstream-fetch.mjs';
import {parseSubwayRouteId,isTimetableSubwayRoute,linesCompatible} from '../logic/station-search.js';
import {verifyTimetableDirection} from './subway-timetable.mjs';
import {transitQueryKey} from '../logic/transit-journey.js';
import {routeRows} from './tago-headway-binding.mjs';
import {koreanServiceDate} from '../logic/bus-headway.js';
import {buildJourneyOptionsPlan} from '../logic/journey-options.js';
import {nextTransitRefreshAt,nextServiceDayStart} from '../logic/transit-refresh.js';

const name=v=>String(v || '').replace(/[\s.,·]/g,'');
const same=(a,b)=>Boolean(name(a)) && name(a)===name(b);
// Kakao may name the first stop a little differently from the official stop
// ("자연앤자이아파트" vs "자연앤자이아파트.중흥S클래스"). A loose name match only
// makes a path a candidate: the official route sequence (verifyBoardingDirection)
// still has to confirm this stop and its next stop before it is used.
const nameNear=(a,b)=>{const x=name(a),y=name(b);return Boolean(x && y) && (x===y || (Math.min(x.length,y.length)>=3 && (x.includes(y) || y.includes(x))));};
const stationSame=(a,b)=>same(String(a || '').replace(/\([^)]*\)/g,'').replace(/역$/,''),String(b || '').replace(/\([^)]*\)/g,'').replace(/역$/,''));
const list=v=>Array.isArray(v) ? v : v ? [v] : [];

export async function verifyBoardingDirection(binding,journey,{env=process.env,fetchImpl=fetch}={}) {
  if(binding.provider==='subway') {
    const direction=parseSubwayRouteId(binding.routeId);
    if(isTimetableSubwayRoute(direction)) return verifyTimetableDirection(binding,journey.nextStation,{env,fetchImpl}).catch(()=>false);
    const stops=journey.steps[0]?.stops || [];
    const terminal=direction ? stops.findIndex(s=>stationSame(s,direction.destination)) : -1;
    return Boolean(direction && stationSame(direction.nextStation,journey.nextStation) &&
      (terminal<0 || terminal===stops.length-1) && journey.firstVehicles.some(v=>same(v.type,direction.trainType)));
  }
  if(binding.provider==='tago') {
    const stops=(await routeRows('getRouteAcctoThrghSttnList',{cityCode:binding.cityCode,routeId:binding.routeId},{env,fetchImpl}))
      .sort((a,b)=>Number(a.nodeord)-Number(b.nodeord));
    const positions=stops.flatMap((s,i)=>String(s.nodeid)===String(binding.nodeId) ? [i] : []);
    return positions.length===1 && same(stops[positions[0]+1]?.nodenm,journey.nextStation);
  }
  if(binding.provider==='seoul') {
    const url=new URL('http://ws.bus.go.kr/api/rest/busRouteInfo/getStaionByRoute');
    url.searchParams.set('serviceKey',env.SEOUL_OPEN_API_KEY);url.searchParams.set('busRouteId',binding.routeId);
    const response=await fetchWithTimeout(url,{}, {fetchImpl});
    if(!response.ok) return false;
    const xml=await response.text();
    const value=(block,key)=>block.match(new RegExp(`<${key}>([\\s\\S]*?)</${key}>`))?.[1]?.trim() || '';
    if(value(xml,'headerCd')!=='0') return false;
    const stops=[...xml.matchAll(/<itemList>([\s\S]*?)<\/itemList>/g)].map(m=>({id:value(m[1],'station'),name:value(m[1],'stationNm'),seq:value(m[1],'seq')})).sort((a,b)=>Number(a.seq)-Number(b.seq));
    const positions=stops.flatMap((s,i)=>s.id===String(binding.stationId) && (!binding.order || s.seq===String(binding.order)) ? [i] : []);
    return positions.length===1 && same(stops[positions[0]+1]?.name,journey.nextStation);
  }
  if(binding.provider!=='gyeonggi') return false;
  const url=new URL('https://apis.data.go.kr/6410000/busrouteservice/v2/getBusRouteStationListv2');
  for(const [key,value] of Object.entries({serviceKey:env.GYEONGGI_SERVICE_KEY,routeId:binding.routeId,format:'json'})) url.searchParams.set(key,value);
  const response=await fetchWithTimeout(url,{}, {fetchImpl});
  if(!response.ok) throw new Error('노선의 공식 경유 방향을 조회하지 못했습니다.');
  const json=await response.json(),body=json.response || json;
  if(String(body.msgHeader?.resultCode)!=='0') throw new Error('노선의 공식 경유 방향을 확인하지 못했습니다.');
  const stops=list(body.msgBody?.busRouteStationList).sort((a,b)=>Number(a.stationSeq)-Number(b.stationSeq));
  const positions=stops.flatMap((s,i)=>String(s.stationId)===String(binding.stationId) &&
    (!binding.order || String(s.stationSeq)===String(binding.order)) ? [i] : []);
  return positions.length===1 && same(stops[positions[0]+1]?.stationName,journey.nextStation);
}

export async function discoverJourneyOptions(query,{lookup=lookupBoardingRoutes,journeys=fetchTransitRoutes,
  verify=verifyBoardingDirection,env=process.env}={}) {
  const [stops,paths]=await Promise.all([
    lookup({...query,posX:query.stopLocation?.lng,posY:query.stopLocation?.lat},{env}).catch(error=>{
      const known = [
        '선택한 정류장의 공식 위치를 다시 확인하지 못했습니다. 지도에서 다시 선택해 주세요.',
        '저장된 위치와 공식 정류장 위치가 일치하지 않습니다. 지도에서 다시 선택해 주세요.',
        '경기도 정류장의 번호·이름·위치를 하나로 확정하지 못했습니다. 다른 정류장에 연결하지 않았습니다.',
        'Gyeonggi station route search returned no rows.',
        'Unsupported or missing live provider for station-route search.',
      ];
      console.error('[station-route-failure]', JSON.stringify({
        reason:known.indexOf(error.message),type:error instanceof TypeError?'TypeError':error instanceof SyntaxError?'SyntaxError':error instanceof ReferenceError?'ReferenceError':'Error',
        frame:String(error.stack || '').split('\n').find(line=>/^\s+at .*\/src\/server\/[\w.-]+\.mjs:\d+:\d+\)?$/.test(line)) || null,
        status:Number.isInteger(error.status)?error.status:null,apiCode:Number.isInteger(error.apiCode)?error.apiCode:null,
      }));
      throw Object.assign(error,{routeFailureCode:error.routeFailureCode || 'STATION_ROUTES_FAILED'});
    }),
    journeys(query,env).catch(error=>{throw Object.assign(error,{routeFailureCode:error.routeFailureCode || (error.code==='UPSTREAM_TIMEOUT'?'ROUTE_TIMEOUT':'ROUTE_SEARCH_FAILED')});}),
  ]);
  const station=stops.verifiedStation || query;
  const options=[],verifiedPaths=new Set(),verification=new Map();
  const candidates=paths.routes.filter(path=>(query.provider==='subway' ? stationSame(path.boardingStation,query.stationName) : nameNear(path.boardingStation,query.stationName)) &&
    path.vehicleType===(query.provider==='subway' ? 'SUBWAY' : 'BUS'));
  for(const route of stops.routes || []) {
    const binding={...query,...station,...route,provider:stops.provider || query.provider,
      stationId:route.stationId || station.stationId || query.stationId,
      nodeId:route.nodeId || station.nodeId || query.nodeId,
      stationName:station.stationName || query.stationName,routeId:route.routeId,routeNumber:route.routeNumber};
    const matches=candidates.filter(path=>path.firstVehicles.some(v=>route.basis==='timetable' ? linesCompatible(v.name,route.routeNumber) : same(v.name,route.routeNumber)));
    for(const path of matches) {
      try {
        const verificationKey=JSON.stringify([binding.provider,binding.cityCode,binding.stationId || binding.nodeId,binding.routeId,binding.order,path.nextStation,path.steps[0]?.stops,path.firstVehicles]);
        if(!verification.has(verificationKey)) verification.set(verificationKey,verify(binding,path,{env}));
        if(!await verification.get(verificationKey)) continue;
        options.push({...path,id:`${binding.provider}:${route.routeId}:${path.id}`,binding,
          verified:true,compatible:true,boardingConfirmed:true,direction:route.label || `${path.nextStation} 방면`});
        verifiedPaths.add(path.id);
      } catch { /* Unverified candidate stays excluded and is reported below. */ }
    }
  }
  // No usable route: keep where the provider's paths actually board (names only),
  // so the reason can be read from the saved result instead of guessed.
  const boardingSeen=options.length ? undefined : [...new Map(paths.routes.map(path=>[`${path.vehicleType}|${path.boardingStation}`,
    {boardingStation:String(path.boardingStation || '').slice(0,60),vehicleType:path.vehicleType,
      vehicles:(path.firstVehicles || []).map(v=>String(v.name || '').slice(0,20)).slice(0,5)}])).values()].slice(0,5);
  return {queryKey:transitQueryKey(query),fetchedAt:new Date().toISOString(),options,unverifiedCount:candidates.filter(path=>!verifiedPaths.has(path.id)).length,
    ...(boardingSeen ? {boardingSeen} : {}),
    warning:'조회 제공처가 반환하고 탑승 위치·방향을 확인한 경로를 비교합니다. 환승 대기 및 운행 지연은 예상과 다를 수 있습니다.'};
}

// 기록용 조회 when today's alarms are off (대표 승인 2026-11-16: also after
// "출발했어요"): the bus the person was last told to take is still checked about
// once a minute until it has passed (boarding + 8 min), so its real passing time
// is recorded for everyone. The plan itself is not changed and nothing rings.
export async function watchWhileOff(previous,{loadArrival,now=new Date()}={}) {
  const until=Date.parse(previous?.watchUntil || '');
  if(!previous?.watchBinding || !Number.isFinite(until) || now.getTime()>=until) return previous;
  if(Date.parse(previous.watchedAt || '')>now.getTime()-55_000) return previous;
  await Promise.resolve().then(()=>loadArrival(previous.watchBinding)).catch(()=>null);
  return {...previous,watchedAt:now.toISOString()};
}

// force: the setup changed; manual: a person pressed refresh. cachedOnly: read the
// saved result without calling any provider (the app's periodic screen refresh).
export async function refreshJourneyOptions(query,{loadArrival,discover=discoverJourneyOptions,previous=null,now=new Date(),planning=null,force=false,manual=false,cachedOnly=false}={}) {
  const key=transitQueryKey(query);
  const age=now-Date.parse(previous?.fetchedAt || '');
  const planningKey=planning ? JSON.stringify([planning.requiredArrivalTime,planning.boardingAccessMin]) : null;
  const sameDay=age>=0 && koreanServiceDate(previous?.fetchedAt)===koreanServiceDate(now);
  if(cachedOnly) return previous?.queryKey===key && sameDay ? previous : null;
  const samePlan=planning && previous?.queryKey===key && previous.planningKey===planningKey && sameDay;
  if(!force && !manual && samePlan && Date.parse(previous.nextRefreshAt)>now.getTime()) return previous;
  // Once the leave time the person was given has passed, stop for the day:
  // later checks would only move the plan to the next bus.
  if(!force && !manual && samePlan && Date.parse(previous.departureAt)<now.getTime()) {
    // 기록용 조회 (대표 결정 2026-11-09): keep checking the stop of the bus the
    // person was told to take, once a minute until it has passed, so its real
    // passing time is recorded for everyone. The plan and alarms stay as told.
    const watchUntil=Date.parse(previous.watchUntil || '');
    if(previous.watchBinding && Number.isFinite(watchUntil) && now.getTime()<watchUntil) {
      await Promise.resolve().then(()=>loadArrival(previous.watchBinding)).catch(()=>null);
      return {...previous,autoRefresh:'departed',watchedAt:now.toISOString(),
        nextRefreshAt:new Date(Math.min(now.getTime()+60_000,watchUntil)).toISOString()};
    }
    return {...previous,autoRefresh:'departed',nextRefreshAt:nextServiceDayStart(now.toISOString())};
  }
  const reused=previous?.queryKey===key && sameDay && previous.options?.length;
  const metadata=reused ? previous : await discover(query);
  metadata.options=metadata.options.map(option=>({...option,
    dailyMetadataDate:koreanServiceDate(metadata.fetchedAt || now)}));
  const snapshots=new Map(),options=[];
  // Sequential durable-cache writes avoid losing another route's observation.
  for(const option of metadata.options) {
    const id=JSON.stringify([option.binding.provider,option.binding.cityCode,option.binding.stationId || option.binding.nodeId,option.binding.routeId,option.binding.order]);
    if(!snapshots.has(id)) {
      try { const result=await loadArrival(option.binding);snapshots.set(id,{...result.value,fetchedAt:result.fetchedAt,cacheStatus:result.cacheStatus}); }
      // Keep why it failed (official result code / row samples) for diagnosis.
      catch(error) { snapshots.set(id,{liveStatus:'unavailable',arrivalsMin:[],failure:{code:String(error?.code || error?.routeFailureCode || 'ARRIVAL_FAILED').slice(0,40),
        diagnostics:error?.diagnostics || null,at:now.toISOString()}}); }
    }
    options.push({...option,snapshot:snapshots.get(id)});
  }
  let departureAt=null,awaitingLive=false,watchBinding=null,watchUntil=null;
  if(planning) {
    const plan=buildJourneyOptionsPlan({...planning,options,now,incomplete:Boolean(metadata.unverifiedCount)});
    awaitingLive=Boolean(plan.awaitingLive);
    // Waiting for live data: a late fallback bus is not a leave time to stop at.
    departureAt=awaitingLive ? null : plan.risk.departure?.leaveAt?.toISOString() || null;
    // The bus to take, watched after the leave time until it passes (+8 min for delays).
    const target=plan.risk.targetResult;
    const binding=options.find(option=>option.id===target?.optionId)?.binding;
    if(departureAt && binding && binding.provider!=='subway' && Number.isFinite(target.arrivalMinutes)) {
      watchBinding=binding;
      watchUntil=new Date(now.getTime()+(target.arrivalMinutes+8)*60_000).toISOString();
    }
  }
  // No leave time yet. Far from the expected one (route time from the saved paths),
  // e.g. a 3 a.m. check before buses run, simply wait for the 2-hour mark; close
  // to it, stop and leave it to the person's refresh button.
  let waitUntil=null;
  if(planning && !departureAt) {
    const minutes=Math.min(...metadata.options.map(option=>Number(option.onboardDurationSec)/60).filter(Number.isFinite));
    const goal=combineDateAndTime(now,planning.requiredArrivalTime);
    const expected=Number.isFinite(minutes) && Number.isFinite(goal?.getTime?.()) ? goal.getTime()-(minutes+Number(planning.boardingAccessMin || 0)+10)*60_000 : NaN;
    if(Number.isFinite(expected) && expected-120*60_000>now.getTime()) waitUntil=new Date(expected-120*60_000).toISOString();
  }
  // No route from this stop at all: look again in 30 minutes instead of
  // stopping, so the screen explains it rather than asking for a manual check.
  if(planning && !departureAt && !waitUntil && !metadata.options.length) waitUntil=new Date(now.getTime()+30*60_000).toISOString();
  // Waiting for live arrivals (bus at the turnaround): check again every
  // minute until one shows up, then the usual time-left schedule applies.
  if(awaitingLive && !waitUntil) waitUntil=new Date(now.getTime()+60_000).toISOString();
  return {...metadata,options,updatedAt:now.toISOString(),planningKey,departureAt,awaitingLive,watchBinding,watchUntil,
    autoRefresh:!planning ? null : waitUntil ? 'scheduled' : !departureAt ? 'unknown' : Date.parse(departureAt)<now.getTime() ? 'departed' : 'scheduled',
    manualRefreshAt:manual ? now.toISOString() : previous?.queryKey===key && sameDay ? previous.manualRefreshAt || null : null,
    nextRefreshAt:planning ? waitUntil || nextTransitRefreshAt(now.toISOString(),departureAt) : null};
}
