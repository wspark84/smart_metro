import {koreanServiceDate} from '../logic/bus-headway.js';
import {detectPassage,addPassage,mergePassageDays,passageTimetable} from '../logic/bus-history.js';
import {recordBusPassage,loadBusPassageDays} from './bus-passage-store.mjs';
import {NO_VEHICLES} from './bus-providers.mjs';

const NO_VEHICLES_MESSAGE='지금 이 정류장으로 오는 버스 정보가 없어요. 배차 간격이 길거나 운행이 끝났을 수 있어요.';

const BUS_PROVIDERS = ['seoul','gyeonggi','tago'];
const MAX_ENTRIES = 32;
const FAILED_RETRY_MS = 5 * 60_000;
export const headwayBindingKey = b => JSON.stringify([b.provider,b.cityCode || '',b.routeId || '']);
export const observationBindingKey = b => JSON.stringify([b.provider,b.cityCode || '',b.stationId || b.nodeId || '',b.routeId || '',b.order || '']);
const validMinutes = value => Array.isArray(value) ? value.filter(v=>typeof v==='number' && Number.isFinite(v) && v>=0) : [];
const signature = p => JSON.stringify(['source','weekday','saturday','sunday','holiday','allDays'].map(key=>p?.[key] || null));
const replace = (entries,entry) => [...entries.filter(item=>item.key!==entry.key),entry].slice(-MAX_ENTRIES);
const retryDelay = error => Number.isFinite(Number(error?.retryAfterMs))
  ? Math.max(FAILED_RETRY_MS,Number(error.retryAfterMs)) : FAILED_RETRY_MS;

function arrivalFailure(error) {
  const message=String(error?.message || '');
  if(error?.diagnostics?.apiCode==='22') return '공공데이터 일일 호출 한도를 넘어 도착정보를 받지 못했습니다. 30분 뒤 다시 조회합니다.';
  if(error?.statusCode===429 || /request failed with 429/.test(message)) return '공식 도착정보 API가 요청을 제한했습니다(429). 반복 호출을 잠시 중지하고 재조회 대기 중입니다.';
  if (['Gyeonggi API returned no arrival rows.','Gyeonggi API returned no arrivals for the selected route.'].includes(message))
    return '공식 API에서 선택한 노선의 도착 예정 차량을 반환하지 않았습니다. 운행 종료를 의미하는 것은 아닙니다.';
  if (error?.code==='UPSTREAM_TIMEOUT' || ['AbortError','TimeoutError'].includes(error?.name))
    return '공식 도착정보 API 응답 시간이 초과되었습니다. 자동으로 다시 조회합니다.';
  const status=message.match(/^Gyeonggi API request failed with (\d{3})\.$/)?.[1];
  return status ? `공식 도착정보 API 요청에 실패했습니다(응답 ${status}).`
    : '공식 도착정보를 정상적으로 받지 못했습니다. 자동으로 다시 조회합니다.';
}

// Cache belongs to the authenticated account's existing alarm-runtime document.
// It is durable across requests/deploys and never accepts a client-supplied anchor.
// recordPassage/loadPassages: the shared DB records (이노치 예상시간표), best effort.
// holidays: official public-holiday dates (YYYY-MM-DD), so passages seen on a
// weekday holiday build the holiday timetable, not the weekday one.
export async function loadStoredTransit(binding,{cache={},loadArrival,loadHeadway,saveCache,now=new Date(),
  recordPassage=recordBusPassage,loadPassages=loadBusPassageDays,holidays=[]}) {
  if (!BUS_PROVIDERS.includes(binding.provider) || !binding.routeId) return loadArrival();
  const next = {
    headways:Array.isArray(cache.headways) ? structuredClone(cache.headways).slice(-MAX_ENTRIES) : [],
    observations:Array.isArray(cache.observations) ? structuredClone(cache.observations).slice(-MAX_ENTRIES) : [],
    arrivalCooldowns:Array.isArray(cache.arrivalCooldowns) ? structuredClone(cache.arrivalCooldowns).slice(-MAX_ENTRIES) : [],
    // When buses actually passed each stop (이노치 예상시간표), per day.
    passages:Array.isArray(cache.passages) ? structuredClone(cache.passages).slice(-MAX_ENTRIES) : [],
  };
  const routeKey = headwayBindingKey(binding);
  const stopKey = observationBindingKey(binding);
  const today = koreanServiceDate(now);
  let stored = next.headways.find(item=>item.key===routeKey);
  let dirty = false;
  // Start the independent real-time request immediately. Its failure must not
  // prevent today's metadata check or erase either durable last-known value.
  const cooldownKey=binding.provider;
  const cooldown=next.arrivalCooldowns.find(item=>item.key===cooldownKey);
  const arrivalTask = Date.parse(cooldown?.retryAt || '')>now.getTime()
    ? Promise.resolve({value:null,error:arrivalFailure({statusCode:429}),retryAt:cooldown.retryAt})
    : Promise.resolve().then(loadArrival).then(value=>({value}),error=>error?.code===NO_VEHICLES ? {value:null,noVehicles:true,error:NO_VEHICLES_MESSAGE} : ({value:null,error:arrivalFailure(error),
      diagnostics:{code:String(error?.code || '').slice(0,40),statusCode:Number.isInteger(error?.statusCode) ? error.statusCode : null,
        detail:error?.diagnostics || null},
      retryAt:error?.statusCode===429 || /request failed with 429/.test(String(error?.message))
        ? new Date(now.getTime()+retryDelay(error)).toISOString() : null}));
  const failedRetryDue = stored?.refreshFailed && (stored.retryPolicy !== 5 ||
    now.getTime() - Date.parse(stored.checkedAt || '') >= FAILED_RETRY_MS);
  if (!stored || stored.checkedDate !== today || failedRetryDue) {
    let profile;
    try { profile = await loadHeadway(); } catch { profile = null; }
    const ready = profile?.status === 'ready';
    const changed = ready && signature(profile) !== signature(stored?.profile);
    stored = {key:routeKey,checkedDate:today,checkedAt:now.toISOString(),
      profile:ready ? profile : stored?.profile || null,
      lastChangedAt:changed ? now.toISOString() : stored?.lastChangedAt || null,
      refreshFailed:!ready,retryPolicy:5,failure:ready ? null : profile?.message || '배차간격 조회에 실패했습니다. 잠시 후 다시 확인합니다.'};
    next.headways = replace(next.headways,stored);
    dirty = true;
  }
  const {value:result,error:arrivalError,retryAt,diagnostics:arrivalDiagnostics,noVehicles} = await arrivalTask;
  if(retryAt && cooldown?.retryAt!==retryAt) {
    next.arrivalCooldowns=replace(next.arrivalCooldowns,{key:cooldownKey,retryAt});dirty=true;
  }
  const payload = result?.value;
  const fetchedAt = result?.fetchedAt;
  const age = now.getTime() - Date.parse(fetchedAt || '');
  const minutes = validMinutes(payload?.arrivalsMin);
  const real = Boolean(payload && minutes.length && result.cacheStatus !== 'stale-fallback' &&
    payload.liveStatus !== 'unavailable' && age >= -5000 && age <= 90_000 &&
    (!payload.lineNumber || !binding.routeNumber || String(payload.lineNumber)===String(binding.routeNumber)));
  let observation = next.observations.find(item=>item.key===stopKey)?.snapshot || null;
  if (real) {
    const snapshot = {provider:binding.provider,lineNumber:payload.lineNumber || binding.routeNumber,
      bindingKey:stopKey,arrivalsMin:minutes,fetchedAt};
    if (JSON.stringify(snapshot) !== JSON.stringify(observation)) {
      const passedAt = detectPassage(observation, snapshot);
      if (passedAt) {
        const days = addPassage(next.passages.find(item=>item.key===stopKey)?.days, passedAt, now);
        if (days) {
          next.passages = replace(next.passages,{key:stopKey,days});
          await Promise.resolve().then(()=>recordPassage(binding,passedAt)).catch(()=>false);
        }
      }
      observation = snapshot;
      next.observations = replace(next.observations,{key:stopKey,snapshot});
      dirty = true;
    }
  } else if (noVehicles && observation) {
    // The close bus is gone and no next one is announced yet (long interval):
    // it passed. The last observation stays as the planning anchor.
    const passedAt = detectPassage(observation, {fetchedAt:now.toISOString(),noVehicles:true});
    if (passedAt) {
      // Marked so a later "no bus" answer cannot record the same bus again
      // at a different estimated time; arrivals stay as the planning anchor.
      observation = {...observation,passed:true};
      next.observations = replace(next.observations,{key:stopKey,snapshot:observation});
      dirty = true;
    }
    const days = passedAt ? addPassage(next.passages.find(item=>item.key===stopKey)?.days, passedAt, now) : null;
    if (days) {
      next.passages = replace(next.passages,{key:stopKey,days});
      await Promise.resolve().then(()=>recordPassage(binding,passedAt)).catch(()=>false);
    }
  }
  if (dirty) await saveCache(next);
  const shared = await Promise.resolve().then(()=>loadPassages(binding)).catch(()=>null);
  const passageDays = mergePassageDays(shared, next.passages.find(item=>item.key===stopKey)?.days);
  const headway = stored.profile ? {...stored.profile,checkedAt:stored.checkedAt,
    lastChangedAt:stored.lastChangedAt,stale:stored.refreshFailed} : {
    status:'unavailable',checkedAt:stored.checkedAt,message:stored.failure || '공식 배차간격을 아직 확인하지 못했습니다.',
  };
  const value = {...(real ? payload : {}),provider:binding.provider,
    lineNumber:real ? payload.lineNumber || binding.routeNumber : binding.routeNumber,
    stopName:real ? payload.stopName || binding.stationName : binding.stationName,
    arrivalsMin:real ? minutes : [],liveStatus:real ? 'ready' : 'unavailable',headway,
    arrivalMessage:real ? '' : arrivalError || '공식 API에서 현재 사용할 수 있는 도착 예정 차량 정보를 확인하지 못했습니다.',
    // Why it failed (official result code, HTTP status), for diagnosis. Never the key.
    arrivalDiagnostics:real ? null : arrivalDiagnostics || null,
    retryAt:retryAt || null,
    lastObservation:observation,
    passageTimetable:passageTimetable(passageDays,now,holidays),
    messages:real ? payload.messages || [] : ['실시간 정보 없음 · 저장한 도착시각과 배차간격으로 예상합니다.']};
  return {...(real ? result : {}),value,cacheStatus:real ? result.cacheStatus : 'unavailable',
    fetchedAt:real ? fetchedAt : now.toISOString(),servedAt:now.toISOString(),stale:!real,
    fallbackError:real ? '' : '실시간 도착정보를 확인하지 못했습니다.'};
}
