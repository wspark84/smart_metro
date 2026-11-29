import {searchTagoNearbyStations} from './tago-api.mjs';
import {normalizeGyeonggiStations} from './bus-providers.mjs';
import {fetchWithTimeout} from './upstream-fetch.mjs';
import {haversineDistanceMeters} from '../logic/commute.js';
import {nearbyCatalogStations} from './transit-catalog.mjs';

// Official: https://www.gbis.go.kr/gbis2014/publicService.action?cmd=mBusStationSearcharound
// 2026-11-29: the saved catalog can be partial (a city whose download has not
// finished: 수원 had 0 stops while 용인 next door was saved). Returning it
// alone hid the stops right under the map pin. The live national API is
// always asked too and both are merged; the catalog alone is used only when
// the live APIs give nothing.
const stationKey=s=>`${String(s.cityCode || '')}:${String(s.nodeId || s.stationId || '')}`;
const mergeStations=(...lists)=>[...new Map(lists.flat().filter(Boolean).map(s=>[stationKey(s),s])).values()];

// Official: https://www.gbis.go.kr/gbis2014/publicService.action?cmd=mBusStationSearcharound
export async function searchNearbyBoardingStations({lat,lng},{env=process.env,fetchImpl=fetch,tago=searchTagoNearbyStations,
  catalog=fetchImpl===globalThis.fetch ? nearbyCatalogStations : null}={}) {
  if(lat==null || lng==null || String(lat).trim()==='' || String(lng).trim()==='' ||
    !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng)) || Number(lat)<33 || Number(lat)>39 || Number(lng)<124 || Number(lng)>132)
    throw new Error('지도의 검색 위치가 올바르지 않습니다.');
  const [savedResult,liveResult]=await Promise.allSettled([
    catalog ? Promise.resolve().then(()=>catalog(lat,lng)) : Promise.resolve(null),
    Promise.resolve().then(()=>tago({serviceKey:env.TAGO_SERVICE_KEY,lat,lng,fetchImpl})),
  ]);
  const saved=savedResult.status==='fulfilled' && Array.isArray(savedResult.value) ? savedResult.value : [];
  const live=liveResult.status==='fulfilled' && Array.isArray(liveResult.value) ? liveResult.value : [];
  const originalError=liveResult.status==='rejected' ? liveResult.reason : undefined;
  if(live.length) return saved.length ? {provider:'tago',stations:mergeStations(saved,live),source:'merged'} : {provider:'tago',stations:live};
  if(!env.GYEONGGI_SERVICE_KEY) {
    if(saved.length) return {provider:'tago',stations:saved,source:'database'};
    if(originalError) throw originalError;
    return {provider:'tago',stations:[]};
  }
  try {
    const url=new URL('https://apis.data.go.kr/6410000/busstationservice/v2/getBusStationAroundListv2');
    for(const [key,value] of Object.entries({serviceKey:env.GYEONGGI_SERVICE_KEY,x:lng,y:lat,format:'json'})) url.searchParams.set(key,value);
    const response=await fetchWithTimeout(url,{}, {fetchImpl});
    if(!response.ok) throw new Error('경기도 주변 정류장 조회에 실패했습니다.');
    const stations=normalizeGyeonggiStations(await response.json()).filter(s=>{
      const distance=haversineDistanceMeters({lat:Number(lat),lng:Number(lng)},{lat:Number(s.posY),lng:Number(s.posX)});
      return distance!==null && distance<=500;
    }).map(s=>({...s,provider:'gyeonggi',providerLabel:'경기도 버스',selectionId:`gyeonggi:${s.stationId}`}));
    // Saved TAGO rows keep their own provider; the regional rows say gyeonggi.
    if(saved.length) return {provider:'tago',stations:[...stations,...saved.map(s=>({...s,provider:s.provider || 'tago'}))],source:'merged'};
    if(!stations.length && originalError) throw originalError;
    return {provider:'gyeonggi',stations};
  } catch(error) {
    if(saved.length) return {provider:'tago',stations:saved,source:'database'};
    throw originalError || error;
  }
}
