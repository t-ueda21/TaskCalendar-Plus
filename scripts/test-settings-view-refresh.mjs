import assert from 'node:assert/strict';
import { openHarness } from './refactor-20261008-harness.mjs';

const app = await openHarness();
const { page } = app;
try {
  await app.boot();
  const controls = {
    calendar: ['[data-times="week"]', '[data-shift-prev]'],
    tasks: ['[data-task-tbody]', '[data-task-day-label]'],
    summary: ['[data-summary-metrics]', '[data-summary-chart-title]'],
    ai: ['[data-ai-model-current]', '[data-ai-day-label]'],
  };
  const renders = {};
  const dialog = page.locator('[data-settings-dialog]');
  for (const [view, [selector, label]] of Object.entries(controls)) {
    const root = page.locator(`.view[data-view="${view}"]`);
    await page.locator(`nav [data-nav-target="${view}"]`).click();
    await root.waitFor();
    await root.locator(selector).evaluate(node => {
      window.viewObserver?.disconnect();
      window.viewPaints = 0;
      window.viewObserver = new MutationObserver(records => {
        window.viewPaints += records.filter(record => record.removedNodes.length > 0).length;
      });
      window.viewObserver.observe(node, { childList: true });
    });

    const counts = [];
    for (const changeLanguage of [false, true]) {
      const oldLabel = await root.locator(label).textContent();
      await root.locator('[data-settings-btn]').click();
      if (changeLanguage) {
        const language = dialog.locator('[data-language-select]');
        await language.selectOption((await language.inputValue()) === 'en' ? 'ja' : 'en');
      }
      await page.evaluate(() => { window.viewPaints = 0; });
      await dialog.locator('[data-settings-save]').click();
      await dialog.waitFor({ state: 'hidden' });
      counts.push(await page.evaluate(() => window.viewPaints));
      assert.equal(await root.isVisible(), true);
      if (changeLanguage) assert.notEqual(await root.locator(label).textContent(), oldLabel, view);
    }
    renders[view] = counts;
  }
  console.log('View redraws per settings save [same locale, changed locale]', renders);
  assert.deepEqual(renders, { calendar: [1, 1], tasks: [1, 1], summary: [1, 1], ai: [1, 1] });

  await page.evaluate(async () => (await import('/src/store.js')).updateSettings({ granularity: 15 }));
  await page.locator('nav [data-nav-target="calendar"]').click();
  const calendar = page.locator('.view[data-view="calendar"]');
  assert.equal(await calendar.locator('[data-granularity]').inputValue(), '15', 'a hidden view applies programmatic settings on return');
  await calendar.locator('[data-settings-btn]').click();
  await dialog.locator('[data-settings-tab="data"]').click();
  await dialog.locator('[data-settings-import-file]').setInputFiles({
    name: 'settings.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'taskcalendar-plus-settings', version: 1, settings: { granularity: 60 }, tags: [] })),
  });
  await dialog.locator('[data-settings-import-btn]').click();
  await page.locator('[data-app-dialog-confirm]').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await calendar.locator('[data-granularity]').inputValue(), '60');
  assert.equal(await calendar.locator('[data-times="week"] .timeRow').count(), 24);
  await page.locator('[data-app-dialog-confirm]').click();
  assert.deepEqual(app.pageErrors, []);
} finally {
  await app.close();
}
