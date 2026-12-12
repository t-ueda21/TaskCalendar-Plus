import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';

globalThis.document = { addEventListener() {} };
globalThis.setInterval = () => 0;

const { getWeatherByDate, getWeatherRange } = await import('../src-tauri/renderer/src/weather.js');
const { updateSettings } = await import('../src-tauri/renderer/src/store.js');
const days = ['2020-01-01', '2020-01-02', '2020-01-03', '2020-01-04', '2020-01-05'];
const [first, cached, middle, fourth, last] = days;
const savedRow = { date: cached, weatherCode: 61, tempMaxC: 20, tempMinC: 14, locationKey: 'tokyo' };
const cacheRead = Promise.withResolvers();
const tokyoResponse = Promise.withResolvers();
const requests = [];
let cacheReads = 0;
let failWeatherRequest = false;

globalThis.fetch = async (input, options = {}) => {
  if (input === '/api/settings') return Response.json(JSON.parse(options.body));
  if (input.startsWith('/api/weather-cache/')) {
    if (options.method === 'PUT') return new Response(null, { status: 204 });
    if (input.endsWith('/tokyo')) {
      cacheReads += 1;
      await cacheRead.promise;
      return Response.json({ [cached]: savedRow });
    }
    return Response.json({});
  }
  const url = new URL(input);
  const start = url.searchParams.get('start_date');
  const end = url.searchParams.get('end_date');
  const latitude = url.searchParams.get('latitude');
  requests.push({ start, end, latitude });
  if (latitude === '35.6895') await tokyoResponse.promise;
  if (failWeatherRequest) return new Response(null, { status: 503 });
  const time = days.filter(day => start <= day && day <= end);
  return Response.json({ daily: {
    time, weather_code: time.map(() => 0), temperature_2m_max: time.map(() => 24),
    temperature_2m_min: time.map(() => 18),
  } });
};

const persisted = Promise.all([getWeatherByDate(cached), getWeatherByDate(cached)]);
await nextTurn();
assert.equal(cacheReads, 1);
assert.equal(requests.length, 0, 'both callers should wait for the persisted cache');
cacheRead.resolve();
assert.deepEqual(await persisted, [savedRow, savedRow]);

const tokyoDay = getWeatherByDate(middle);
const tokyoWeek = getWeatherRange(first, last);
await nextTurn();
await updateSettings({ weatherLocationKey: 'osaka' });
const osakaDay = await getWeatherByDate(middle);
tokyoResponse.resolve();
const [day, week] = await Promise.all([tokyoDay, tokyoWeek]);
assert.deepEqual(requests.filter(row => row.latitude === '35.6895').map(row => [row.start, row.end]).sort(), [
  [first, first], [middle, middle], [fourth, last],
], 'skip the cached date and fetch the shared date once');
assert.deepEqual(Object.keys(week), days);
assert.deepEqual(week[cached], savedRow);
assert.deepEqual(week[middle], day);
assert.equal(day.locationKey, 'tokyo', 'late results should retain the requested location');
assert.equal(osakaDay.locationKey, 'osaka');
assert.deepEqual(requests.filter(row => row.latitude === '34.6937'), [
  { start: middle, end: middle, latitude: '34.6937' },
]);

failWeatherRequest = true;
const beforeRefresh = requests.length;
const forced = () => getWeatherByDate(middle, { force: true });
assert.deepEqual(await Promise.all([forced(), forced()]), [osakaDay, osakaDay]);
assert.equal(requests.length, beforeRefresh + 1, 'share failed refreshes and return the last saved weather');
failWeatherRequest = false;
assert.equal((await forced()).locationKey, 'osaka');
assert.equal(requests.length, beforeRefresh + 2, 'a failed refresh can be retried');
console.log('PASS: shared cache load, overlapping ranges, location changes and refresh retries');
