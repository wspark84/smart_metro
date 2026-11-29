import test from "node:test";
import assert from "node:assert/strict";

import { fetchOfficialHolidays, normalizeHolidayItems, parseHolidayXml, refreshHolidayCalendar, holidayServiceKey, officialHolidayDates } from "../src/server/holiday-providers.mjs";
import {holidayRefreshDue,koreanCalendarMonth} from '../src/logic/holiday-calendar.js';

test('holiday key prefers dedicated key and supports the shared public data key',()=>{
  assert.equal(holidayServiceKey({HOLIDAY_API_SERVICE_KEY:'holiday',TAGO_SERVICE_KEY:'shared'}),'holiday');
  assert.equal(holidayServiceKey({TAGO_SERVICE_KEY:'shared'}),'shared');
});

test('gateway errors and malformed responses never become an empty holiday calendar',()=>{
  assert.throws(()=>parseHolidayXml('<OpenAPI_ServiceResponse><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></OpenAPI_ServiceResponse>'));
  assert.throws(()=>parseHolidayXml('<html>error</html>'));
});

test('automatic holiday calendar loads last, this and next year once per Korean calendar month and retains data on failure',async()=>{
  const called=[];
  const loader=async year=>{called.push(year);return {holidays:[{date:`${year}-01-01`,name:'새해',isHoliday:true}],fetchedAt:'2026-09-29T00:00:00Z'};};
  const first=await refreshHolidayCalendar({}, {now:new Date('2026-09-29T00:00:00Z'),loader});
  assert.deepEqual(called,['2025','2026','2027']);
  assert.equal(first.holidays.length,3);
  assert.equal(await refreshHolidayCalendar(first,{now:new Date('2026-09-29T10:00:00Z'),loader}),first);
  assert.equal(await refreshHolidayCalendar(first,{now:new Date('2026-09-30T14:59:59Z'),loader}),first);
  assert.equal(called.length,3);
  const failed=await refreshHolidayCalendar(first,{now:new Date('2026-09-30T15:00:00Z'),loader:async()=>{throw Error('offline');}});
  assert.deepEqual(failed.holidays,first.holidays);
  assert.ok(failed.error);
});

test('holiday refresh uses Korean month boundaries and retries failures only after an hour',()=>{
 assert.equal(koreanCalendarMonth('2026-09-30T15:00:00Z'),'2026-10');
 assert.equal(holidayRefreshDue('2026-09-01T00:00:00Z',false,new Date('2026-09-30T14:59:59Z')),false);
 assert.equal(holidayRefreshDue('2026-09-01T00:00:00Z',false,new Date('2026-09-30T15:00:00Z')),true);
 assert.equal(holidayRefreshDue('2026-10-01T00:00:00Z',true,new Date('2026-10-01T00:59:59Z')),false);
 assert.equal(holidayRefreshDue('2026-10-01T00:00:00Z',true,new Date('2026-10-01T01:00:00Z')),true);
 assert.equal(holidayRefreshDue('invalid',false,new Date()),true);
});

test("parseHolidayXml extracts raw holiday rows from the official XML response", () => {
  const xml = `
    <response>
      <header>
        <resultCode>00</resultCode>
        <resultMsg>OK</resultMsg>
      </header>
      <body>
        <totalCount>2</totalCount>
        <items>
          <item>
            <dateKind>01</dateKind>
            <dateName>New Year's Day</dateName>
            <isHoliday>Y</isHoliday>
            <locdate>20260101</locdate>
            <seq>1</seq>
          </item>
          <item>
            <dateKind>01</dateKind>
            <dateName>Temporary Working Day</dateName>
            <isHoliday>N</isHoliday>
            <locdate>20260102</locdate>
            <seq>1</seq>
          </item>
        </items>
      </body>
    </response>
  `;

  const parsed = parseHolidayXml(xml);

  assert.equal(parsed.totalCount, 2);
  assert.deepEqual(parsed.items[0], {
    date: "2026-01-01",
    name: "New Year's Day",
    isHoliday: "Y",
    dateKind: "01",
    sequence: "1",
  });
});

test("normalizeHolidayItems keeps only official holidays and sorts by date", () => {
  const normalized = normalizeHolidayItems({
    items: [
      {
        date: "2026-05-06",
        name: "Substitute Holiday",
        isHoliday: "Y",
        dateKind: "01",
        sequence: "1",
      },
      {
        date: "2026-05-05",
        name: "Children's Day",
        isHoliday: "Y",
        dateKind: "01",
        sequence: "1",
      },
      {
        date: "2026-05-04",
        name: "Working Day",
        isHoliday: "N",
        dateKind: "01",
        sequence: "1",
      },
    ],
  });

  assert.deepEqual(normalized, [
    {
      date: "2026-05-05",
      name: "Children's Day",
      isHoliday: true,
      dateKind: "01",
      sequence: "1",
    },
    {
      date: "2026-05-06",
      name: "Substitute Holiday",
      isHoliday: true,
      dateKind: "01",
      sequence: "1",
    },
  ]);
});

test("fetchOfficialHolidays validates parameters and returns normalized official dates", async () => {
  let requestedUrl = null;
  const holidays = await fetchOfficialHolidays({
    serviceKey: "demo-key",
    year: "2026",
    fetchImpl: async (url) => {
      requestedUrl = url;
      return {
        ok: true,
        text: async () => `
          <response>
            <header>
              <resultCode>00</resultCode>
              <resultMsg>OK</resultMsg>
            </header>
            <body>
              <totalCount>1</totalCount>
              <items>
                <item>
                  <dateKind>01</dateKind>
                  <dateName>Children's Day</dateName>
                  <isHoliday>Y</isHoliday>
                  <locdate>20260505</locdate>
                  <seq>1</seq>
                </item>
              </items>
            </body>
          </response>
        `,
      };
    },
  });

  assert.equal(requestedUrl.searchParams.get("ServiceKey"), "demo-key");
  assert.equal(requestedUrl.protocol, "https:");
  assert.equal(requestedUrl.searchParams.get("solYear"), "2026");
  assert.equal(requestedUrl.searchParams.get("numOfRows"), "100");
  assert.deepEqual(holidays, [
    {
      date: "2026-05-05",
      name: "Children's Day",
      isHoliday: true,
      dateKind: "01",
      sequence: "1",
    },
  ]);
});

test("officialHolidayDates lists only valid dates from a stored calendar", () => {
  assert.deepEqual(officialHolidayDates({holidays:[{date:"2026-09-24",name:"추석"},{date:""},{name:"x"},{date:"2026-9-25"}]}), ["2026-09-24"]);
  assert.deepEqual(officialHolidayDates(null), []);
  assert.deepEqual(officialHolidayDates({holidays:"bad"}), []);
});
