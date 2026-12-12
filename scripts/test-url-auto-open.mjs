import assert from 'node:assert/strict';
import { FIXED_NOW, openHarness } from './refactor-20261008-harness.mjs';

const app = await openHarness();
const { page } = app;
const firstUrl = 'https://example.invalid/first';
const secondUrl = 'https://example.invalid/second';
const openedUrls = () => app.nativeCalls.filter(call => call.command === 'shell.open').map(call => call.args.url);
const settings = patch => page.evaluate(async patch => (await import('/src/store.js')).updateSettings(patch), patch);

try {
  await page.clock.install({ time: new Date(FIXED_NOW) });
  await page.request.put(app.origin + '/api/settings', { data: {
    ...app.state().settings, urlAutoOpenEnabled: true, urlAutoOpenUrl: firstUrl, urlAutoOpenTimes: ['10:15', '10:16'],
  } });
  await app.boot();
  await page.clock.pauseAt(new Date('2026-10-08T01:15:20Z'));
  const startup = openedUrls();

  // A full settings snapshot also reads unrelated tag orders. Count those reads only during idle minutes.
  await page.evaluate(async () => {
    const store = await import('/src/store.js');
    window.tagOrderReads = 0;
    store.subscribe('settings', snapshot => {
      const orders = snapshot.monthTagOrders;
      Object.defineProperty(snapshot, 'monthTagOrders', {
        configurable: true, enumerable: true,
        get() { window.tagOrderReads++; return orders; },
      });
    });
  });
  await settings({ urlAutoOpenEnabled: false });
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => { window.tagOrderReads = 0; });
  await page.clock.runFor(90_000);
  const disabledReads = await page.evaluate(() => window.tagOrderReads);
  assert.deepEqual(openedUrls(), startup);

  await settings({ urlAutoOpenEnabled: true, urlAutoOpenTimes: ['10:17', '10:18'] });
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => { window.tagOrderReads = 0; });
  await page.clock.runFor(9_990);
  assert.deepEqual(openedUrls(), startup, 'do not open ahead of the selected minute');
  await page.clock.runFor(250);
  const enabledReads = await page.evaluate(() => window.tagOrderReads);
  const firstMinute = openedUrls();
  console.log('URL opens during startup minute', startup, 'idle tag-order reads [off, on]', [disabledReads, enabledReads]);
  assert.deepEqual(startup, [firstUrl]);
  assert.deepEqual([disabledReads, enabledReads], [0, 0]);
  assert.deepEqual(firstMinute, [firstUrl, firstUrl]);

  await settings({ urlAutoOpenUrl: secondUrl });
  await settings({ urlAutoOpenEnabled: false });
  await settings({ urlAutoOpenEnabled: true });
  assert.deepEqual(openedUrls(), firstMinute, 'changing a URL or re-enabling in the same minute opens only once');
  await page.clock.runFor(60_000);
  assert.deepEqual(openedUrls(), [...firstMinute, secondUrl]);
  await page.clock.fastForward(86_400_000);
  assert.deepEqual(openedUrls(), [...firstMinute, secondUrl, secondUrl], 'the same local minute can fire the next day');
  await settings({ urlAutoOpenUrl: 'file:///invalid', urlAutoOpenTimes: ['10:19'] });
  await page.clock.runFor(60_000);
  assert.deepEqual(openedUrls(), [...firstMinute, secondUrl, secondUrl]);
  assert.deepEqual(app.pageErrors, []);
} finally {
  await app.close();
}
