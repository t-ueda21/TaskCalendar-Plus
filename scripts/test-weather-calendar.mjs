import assert from 'node:assert/strict';
import { openHarness } from './refactor-20261008-harness.mjs';

const h = await openHarness();
try {
  await h.boot();
  const calendar = h.page.locator('[data-view="calendar"]');
  const day = calendar.locator('[data-calendar-day-weather]');
  await day.locator('svg').waitFor({ state: 'attached' });
  const ranges = h.externalRequests.map(row => new URL(row.url))
    .filter(url => url.hostname.endsWith('open-meteo.com'))
    .map(url => [url.pathname, url.searchParams.get('start_date'), url.searchParams.get('end_date')]);
  assert.deepEqual(ranges.sort(), [
    ['/v1/archive', '2026-10-04', '2026-10-07'],
    ['/v1/forecast', '2026-10-08', '2026-10-10'],
  ], 'the selected day and weekly headers share the same forecast');

  // With business days shown, the selected Sunday follows the displayed week.
  // Its forecast is still available if the separate weekly range fails.
  await h.page.route(url => url.hostname === 'api.open-meteo.com' && url.searchParams.get('start_date') === '2026-10-11',
    route => route.fulfill({ status: 503 }));
  await h.page.route(url => url.hostname === 'api.open-meteo.com' && url.searchParams.get('start_date') === '2026-10-18',
    route => route.fulfill({ json: { daily: {
      time: ['2026-10-18'], weather_code: [61], temperature_2m_max: [31], temperature_2m_min: [20],
    } } }));
  await calendar.locator('[data-mini-cal] button[data-date="2026-10-18"]').click();
  await calendar.locator('[data-calendar-day-weather]:not(.loading)').waitFor({ state: 'attached' });
  assert.match(await day.textContent(), /31\.0℃/);
  assert.deepEqual(h.pageErrors, []);
  console.log('PASS: cold calendar forecast ranges and selected Sunday outside the week');
} finally {
  await h.close();
}
