import { addMinutes, combineDateAndTime, mergeHolidayDates, shouldFireToday } from '../logic/commute.js';
import { isLiveConfigured } from '../logic/live-arrivals.js';
import { departurePlanningEnabled } from '../logic/boarding-plan.js';
import { transitQueryKey, transitQueryForState } from '../logic/transit-journey.js';

// The alarm worker must fetch its own ETAs; an open browser is not a scheduler.
export function isAlarmRefreshWindow(state, now) {
  if (!isLiveConfigured(state)) return false;
  const holidays = mergeHolidayDates(state.holidayDates,
    (state.officialHolidays || []).filter((item) => item.isHoliday).map((item) => item.date));
  if (!shouldFireToday(state.schedule, now, holidays)) return false;
  if(state.commute?.routingMode==='all-routes') {
    const goal=combineDateAndTime(now,state.user.requiredArrivalTime);
    return now<=addMinutes(goal,1.5);
  }
  if (departurePlanningEnabled(state)) {
    const journey = state.commute.transitJourney;
    if (!journey?.boardingConfirmed || journey.queryKey !== transitQueryKey(transitQueryForState(state))) return false;
    const duration = Number(journey.onboardDurationSec)/60;
    if (!Number.isFinite(duration) || duration <= 0) return false;
    const goal = combineDateAndTime(now,state.user.requiredArrivalTime);
    const latest = addMinutes(goal,-duration-Number(state.commute.boardingAccessMin || 0));
    return now >= addMinutes(latest,-90) && now <= addMinutes(goal,1.5);
  }
  const start = combineDateAndTime(now, state.schedule.startTime);
  let end = combineDateAndTime(now, state.schedule.endTime);
  if (end < start) end = addMinutes(end, 24 * 60);
  return now >= addMinutes(start, -10) && now <= addMinutes(end, 1.5);
}

// 기록용 조회 (대표 결정 2026-11-29): the person's stops are checked at their
// usual time even when the alarm is off, off for today or a holiday is skipped,
// so 이노치 예상시간표 keeps learning. Only the repeat days and the arrival-time
// window are kept; the result never reaches the alarm plan, so nothing rings.
export function isRecordingWindow(state, now) {
  if (state?.commute?.routingMode !== 'all-routes' || !isLiveConfigured(state)) return false;
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(String(state.user?.requiredArrivalTime || ''))) return false;
  const schedule = {...state.schedule, enabled:true, snoozeDate:'', skipHolidays:false};
  if (!shouldFireToday(schedule, now, [])) return false;
  return now <= addMinutes(combineDateAndTime(now, state.user.requiredArrivalTime), 1.5);
}

export async function refreshAlarmArrivals(state, now, loadArrival) {
  if (!isAlarmRefreshWindow(state, now)) return state;
  const age = now.getTime() - Date.parse(state.live.snapshot?.fetchedAt || '');
  if (age >= 0 && age < 30_000 &&
      String(state.live.snapshot?.lineNumber) === String(state.live.routeNumber)) return state;
  try {
    const result = await loadArrival(state.live);
    return {...state, live:{...state.live, snapshot:{...result.value, fetchedAt:result.fetchedAt,cacheStatus:result.cacheStatus},
      status:result.value.liveStatus === 'unavailable' ? 'error' : 'ready', lastSyncedAt:result.fetchedAt,
      lastError:result.value.liveStatus === 'unavailable' ? '실시간 정보 없음 · 배차간격 기준 예상 사용' : ''}};
  } catch (error) {
    return {...state, live:{...state.live, snapshot:null, status:'error',
      lastError:error instanceof Error ? error.message : '실시간 버스 도착정보 조회에 실패했습니다.'}};
  }
}
