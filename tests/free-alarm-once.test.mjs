import test from 'node:test';
import assert from 'node:assert/strict';
import {armFreeHomeAlarm, enforceFreeHomeDate} from '../src/server/play-subscription.mjs';
import {applyCommuteSetup, handleMobileApi} from '../src/server/mobile-api.mjs';

// 대표 결정 2026-12-02: without a subscription every alarm is one-time (it never
// comes back the next day by itself) and cannot be set more than 12 hours ahead.
const patch = {requiredArrivalTime:'09:00', boardingAccessMin:7,
  destination:{address:'센텀', label:'센텀', lat:35.169, lng:129.131},
  boarding:{provider:'subway', stationId:'kakao:123', stationName:'서면', lineName:'부산 1호선', lat:35.157, lng:129.059}};
const base = () => ({user:{}, commute:{}, live:{}, schedule:{repeatPreset:'DAILY'}, meta:{}, tripSchedules:[]});
function app({state = base(), subscription = {active:false}, at}) {
  let stored = state, clock = new Date(at), reply;
  const deps = {sendJson:(_r, status, body) => { reply = {status, body}; }, isTrustedMutation:() => true, readJsonBody:async req => req.body,
    assertTripScheduleChange:() => {}, authenticate:async () => ({user:{id:'u'}}), subscriptionStatus:async () => {
      if (subscription === 'down') throw Error('down'); return subscription; }, now:() => clock,
    withUserDocuments:async (_a, work) => work({readState:async () => stored, saveState:async next => (stored = next), loadOptions:async () => null, saveOptions:async () => {}})};
  return {at:value => { clock = new Date(value); }, get state() { return stored; }, set subscription(v) { subscription = v; },
    call:async (path, body) => { await handleMobileApi({method:body ? 'POST' : 'GET', url:`/api/mobile/${path}`, body, headers:{}}, {}, deps); return reply; }};
}

test('the free alarm rings once: the next day stays off, also after unrelated settings are saved', async () => {
  const a = app({at:'2026-12-02T07:00:00+09:00'});
  assert.equal((await a.call('setup', patch)).body.today.armed, true);
  a.at('2026-12-03T07:00:00+09:00');
  assert.equal((await a.call('home')).body.today.armed, false);
  for (const edit of [{alerts:{minutes:[10], late:true}}, {repeat:{skipHolidays:true}}, {boardingAccessMin:7}]) {
    assert.equal((await a.call('setup', edit)).body.today.armed, false, JSON.stringify(edit));
  }
  assert.equal(enforceFreeHomeDate(a.state, new Date('2026-12-03T07:00:00+09:00')).schedule.snoozeDate, '2026-12-03', 'the engine keeps it off');
  // Turning it on by hand, or a new commute plan, is a new one-time alarm.
  assert.equal((await a.call('today', {enabled:true})).body.today.armed, true);
  assert.equal((await a.call('today', {enabled:false})).body.today.armed, false);
  assert.equal((await a.call('setup', {requiredArrivalTime:'09:30'})).body.today.armed, true);
});

test('출발했어요 is remembered for the day even when the alarm was not on', async () => {
  const a = app({state:applyCommuteSetup(base(), patch), at:'2026-12-03T08:00:00+09:00'});
  const gone = await a.call('today', {enabled:false, departed:true});
  assert.equal(gone.body.today.departedToday, true);
  assert.equal(gone.body.today.armed, false);
});

test('an alarm more than 12 hours ahead cannot be set or switched on without a subscription', async () => {
  const a = app({state:applyCommuteSetup(base(), patch), at:'2026-12-03T06:59:00+09:00'});
  const far = await a.call('setup', {requiredArrivalTime:'19:00'});
  assert.equal(far.status, 400);
  assert.match(far.body.error, /12시간/);
  assert.equal(a.state.user.requiredArrivalTime, '09:00', 'nothing is saved');
  a.at('2026-12-03T07:00:00+09:00');
  assert.equal((await a.call('setup', {requiredArrivalTime:'19:00'})).body.today.armed, true, 'exactly 12 hours is allowed');
  a.at('2026-12-04T06:00:00+09:00');
  const bell = await a.call('today', {enabled:true});
  assert.equal(bell.status, 400);
  assert.match(bell.body.error, /07:00부터/);
  assert.equal((await a.call('home')).body.today.armed, false);
  // Another place for the same 19:00 is saved, only the alarm stays off.
  const moved = await a.call('setup', {boarding:{...patch.boarding, stationId:'kakao:9', stationName:'범내골'}});
  assert.equal(moved.status, 200);
  assert.equal(moved.body.today.armed, false);
});

test('first setup is never blocked by the 12-hour rule; subscribers keep setting any time', async () => {
  const first = app({at:'2026-12-03T05:00:00+09:00'});
  const done = await first.call('setup', {...patch, requiredArrivalTime:'19:00'});
  assert.equal(done.status, 200);
  assert.equal(done.body.today.armed, false);
  const paid = app({state:applyCommuteSetup(base(), patch), subscription:{active:true}, at:'2026-12-03T05:00:00+09:00'});
  assert.equal((await paid.call('setup', {requiredArrivalTime:'19:00'})).status, 200);
  assert.equal((await paid.call('setup', {repeat:{enabled:true, days:[0,1,2,3,4,5,6], skipHolidays:false}})).body.today.armed, true);
  // The store could not be asked: do not block the save, do not arm early either.
  const unknown = app({state:applyCommuteSetup(base(), patch), subscription:'down', at:'2026-12-03T05:00:00+09:00'});
  const saved = await unknown.call('setup', {requiredArrivalTime:'19:00'});
  assert.equal(saved.status, 200);
  assert.equal(saved.body.today.armed, false);
});

test('a lapsed subscription: the repeat no longer counts as on, and the bell gives a one-time alarm', async () => {
  const a = app({state:applyCommuteSetup(base(), patch), subscription:{active:true}, at:'2026-12-03T07:00:00+09:00'});
  await a.call('setup', {repeat:{enabled:true, days:[0,1,2,3,4,5,6], skipHolidays:false}});
  a.subscription = {active:false};
  a.at('2026-12-04T07:00:00+09:00');
  assert.equal((await a.call('home')).body.today.armed, false, 'the app would book a phone alarm every day from this');
  const on = await a.call('today', {enabled:true});
  assert.equal(on.body.today.armed, true);
  assert.equal(on.body.today.repeat, false);
  a.at('2026-12-05T07:00:00+09:00');
  assert.equal((await a.call('home')).body.today.armed, false);
  // A store outage must not switch off a paying person's alarm.
  const down = app({state:applyCommuteSetup(base(), patch), subscription:{active:true}, at:'2026-12-03T07:00:00+09:00'});
  await down.call('setup', {repeat:{enabled:true, days:[0,1,2,3,4,5,6], skipHolidays:false}});
  down.subscription = 'down';
  assert.equal((await down.call('home')).body.today.armed, true);
});

test('whole-document saves cannot arm a later date or more than 12 hours ahead', () => {
  const at = new Date('2026-12-03T05:00:00+09:00');
  const arm = time => armFreeHomeAlarm({user:{requiredArrivalTime:time}, schedule:{oneTimeDate:'2026-12-09'}}, at).schedule.oneTimeDate;
  assert.equal(arm('09:00'), '2026-12-03');
  assert.equal(arm('19:00'), null);
});

// 대표 결정 2026-12-03: without a subscription only today's alarm. At 22:00 an
// 08:00 arrival is not quietly moved to tomorrow, and is not shown as "on".
test('a time already past today is not set for tomorrow without a subscription', async () => {
  const a = app({state:applyCommuteSetup(base(), patch), at:'2026-12-03T22:00:00+09:00'});
  const bell = await a.call('today', {enabled:true});
  assert.equal(bell.status, 400);
  assert.match(bell.body.error, /오늘 알람만/);
  assert.equal((await a.call('home')).body.today.armed, false);
  const change = await a.call('setup', {requiredArrivalTime:'08:00'});
  assert.equal(change.status, 400);
  assert.match(change.body.error, /이미 지났어요/);
  assert.equal((await a.call('setup', {requiredArrivalTime:'23:30'})).body.today.armed, true, 'later today is fine');
  // Subscribers set any time; the repeat covers tomorrow.
  const paid = app({state:applyCommuteSetup(base(), patch), subscription:{active:true}, at:'2026-12-03T22:00:00+09:00'});
  assert.equal((await paid.call('setup', {requiredArrivalTime:'08:00'})).status, 200);
  assert.equal(armFreeHomeAlarm({user:{requiredArrivalTime:'08:00'}, schedule:{}}, new Date('2026-12-03T22:00:00+09:00')).schedule.oneTimeDate, null);
});
