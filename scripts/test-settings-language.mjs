import assert from 'node:assert/strict';
import { openHarness } from './refactor-20261008-harness.mjs';

const app = await openHarness();
const { page } = app;
const nativeLanguages = () => app.nativeCalls
  .filter(call => call.command === 'set_ui_language')
  .map(call => call.args.locale);

try {
  await app.boot();
  await page.evaluate(() => {
    const label = document.querySelector('[data-nav-target="summary"] [data-i18n]');
    window.summaryLabelChanges = 0;
    new MutationObserver(records => { window.summaryLabelChanges += records.length; })
      .observe(label, { childList: true, characterData: true, subtree: true });
  });

  async function save(patch) {
    await page.evaluate(async patch => {
      const { updateSettings } = await import('/src/store.js');
      await updateSettings(patch);
    }, patch);
  }

  // The synthetic Windows locale is ja-JP, so selecting auto keeps the same labels.
  await save({ workEnd: '17:30' });
  await save({ uiLanguage: 'auto' });
  const changes = await page.evaluate(() => window.summaryLabelChanges);
  console.log(`Two saves with the same display language: ${changes} nav label changes, ${nativeLanguages().length - 1} extra native language calls`);
  assert.equal(changes, 0);
  assert.deepEqual(nativeLanguages(), ['ja']);

  await save({ uiLanguage: 'en' });
  const label = page.locator('[data-nav-target="summary"] [data-i18n]');
  assert.equal(await label.textContent(), 'Summary');
  await save({ workEnd: '19:00' });
  assert.deepEqual(nativeLanguages(), ['ja', 'en']);
  await save({ uiLanguage: 'auto' });
  assert.equal(await label.textContent(), 'サマリー');
  assert.deepEqual(nativeLanguages(), ['ja', 'en', 'ja']);
  assert.deepEqual(app.pageErrors, []);
} finally {
  await app.close();
}
