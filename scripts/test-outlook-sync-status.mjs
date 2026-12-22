import assert from 'node:assert/strict';
import { openHarness } from './refactor-20261008-harness.mjs';

const h = await openHarness();
const { page } = h;
const calendar = page.locator('[data-view="calendar"]');
const event = calendar.locator('[data-task-id="task-plan"]').first();
const dialog = page.locator('[data-settings-dialog]');
const button = dialog.locator('[data-sync-outlook-btn]');
const status = dialog.locator('[data-outlook-sync-status]');
const reads = route => h.apiLog.filter(entry => entry.route === route && entry.method === 'GET').length;
const storeReads = () => [reads('/api/tasks'), reads('/api/outlook/jobs')];
const nextJobRead = () => page.waitForResponse(response => new URL(response.url()).pathname === '/api/outlook/jobs', { timeout: 5000 });
const clickImport = async () => {
  await button.click();
  await page.waitForFunction(() => !document.querySelector('[data-sync-outlook-btn]').disabled);
};
function changeImportedTask(title) {
  h.setTasks(h.state().tasks.map(task => task.id === 'task-plan' ? {
    ...task, title, outlookEnabled: true, updatedAt: new Date(Date.parse(task.updatedAt) + 1000).toISOString(),
  } : task));
}
const waitForTask = title => page.waitForFunction(title =>
  window.testStore.getAllTasks().some(task => task.id === 'task-plan' && task.title === title),
  title, { timeout: 5000 });
const notify = () => page.evaluate(() => window.dispatchEvent(new CustomEvent(
  'harness-native:tcplus:data-changed', { detail: { tasks: true, jobs: true } },
)));
const legacyResult = {
  success: true, added: 0, updated: 1, deleted: 2, skipped: 0,
  conflicts: 1, warnings: ['確認できない予定は保持しました <b>test</b>'],
};
let respond = route => route.fulfill({ json: legacyResult });
await page.route('**/api/outlook/fetch', route => respond(route));

try {
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    changeImportedTask('Imported during startup');
    await notify();
    await route.fulfill({ response });
  }, { times: 1 });
  await h.boot();
  await event.filter({ hasText: 'Imported during startup' }).waitFor({ timeout: 5000 });
  // Both enabling sending and opening the tab trigger a status GET. A previous
  // networkidle state may already be satisfied before either GET reaches the server.
  await Promise.all([
    nextJobRead(),
    page.evaluate(async () => {
      window.testStore = await import('/src/store.js');
      await testStore.updateSettings({ outlookWriteEnabled: true });
    }),
  ]);
  await page.locator('[data-view="calendar"] [data-settings-btn]').click();
  await Promise.all([nextJobRead(), dialog.locator('[data-settings-tab="outlook"]').click()]);
  await page.waitForLoadState('networkidle');

  const settingsWrites = () => h.apiLog.filter(call => call.route === '/api/settings' && call.method === 'PUT').length;
  const initialWrites = settingsWrites();
  const beforeImport = reads('/api/outlook/jobs');
  changeImportedTask('Updated in Outlook');
  await Promise.all([nextJobRead(), clickImport()]);
  await waitForTask('Updated in Outlook');
  await event.filter({ hasText: 'Updated in Outlook' }).waitFor({ timeout: 5000 });
  assert.equal(settingsWrites(), initialWrites, 'an unchanged import should not save settings');
  assert.match(await status.innerText(), /1件を保留/);
  assert.match(await status.innerText(), /<b>test<\/b>/);
  assert.equal(await status.locator('b').count(), 0);
  assert.match(await status.getAttribute('class'), /error/);
  await page.waitForLoadState('networkidle');
  assert.equal(reads('/api/outlook/jobs'), beforeImport + 1, 'a legacy import with a changed task checks jobs exactly once');

  const nativeResult = { success: true, dataChangeNotified: true };
  respond = route => route.fulfill({ json: nativeResult });
  const beforeNoop = storeReads();
  await clickImport();
  await page.waitForLoadState('networkidle');
  assert.deepEqual(storeReads(), beforeNoop, 'a native import with no committed changes needs no task or status read');

  respond = async route => {
    changeImportedTask('From native import');
    await notify();
    await route.fulfill({ json: { ...nativeResult, updated: 1 } });
  };
  await Promise.all([nextJobRead(), clickImport()]);
  await waitForTask('From native import');
  await page.waitForLoadState('networkidle');
  assert.deepEqual(storeReads(), beforeNoop.map(count => count + 1), 'native completion and the POST response deliver one task and job refresh');

  respond = route => route.fulfill({ json: legacyResult });
  changeImportedTask('Recovered after failed read');
  h.failNext('GET', '/api/tasks', 503);
  const beforeRecovery = reads('/api/outlook/jobs');
  await Promise.all([nextJobRead(), clickImport()]);
  assert.match(await status.innerText(), /503/);
  await waitForTask('Recovered after failed read');
  await page.waitForLoadState('networkidle');
  assert.equal(reads('/api/outlook/jobs'), beforeRecovery + 1, 'recovery checks the committed tasks and jobs after a failed snapshot');

  respond = route => route.fulfill({ status: 503, json: { error: 'Outlook offline' } });
  await clickImport();
  assert.equal(await status.innerText(), 'Outlook offline');
  assert.equal(h.state().tasks.length, 6);

  const pending = new Promise(resolve => { respond = resolve; });
  await button.click();
  const held = await pending;
  await dialog.locator('[data-settings-cancel]').click();
  await dialog.waitFor({ state: 'hidden' });
  await calendar.locator('[data-outlook-open]').click();
  assert.ok(await button.isDisabled(), 'the same import is still running after reopening');
  await page.keyboard.press('Escape');
  changeImportedTask('Imported after close');
  await held.fulfill({ json: legacyResult });
  await event.filter({ hasText: 'Imported after close' }).waitFor({ timeout: 5000 });
  assert.equal(await dialog.isVisible(), false);

  changeImportedTask('Automatic Outlook update');
  await notify();
  await event.filter({ hasText: 'Automatic Outlook update' }).waitFor({ timeout: 5000 });

  // Native changes must still reach the calendar if the HTTP response is lost.
  await calendar.locator('[data-outlook-open]').click();
  await page.waitForLoadState('networkidle');
  const accepted = new Promise(resolve => { respond = resolve; });
  await button.click();
  const request = await accepted;
  const aborted = page.waitForEvent('requestfailed', req => req.url().endsWith('/api/outlook/fetch'));
  await dialog.locator('[data-settings-cancel]').click();
  await dialog.waitFor({ state: 'hidden' });
  await request.abort('aborted');
  await aborted;
  const beforeLateCommit = storeReads();
  changeImportedTask('Committed after close');
  await Promise.all([nextJobRead(), notify()]);
  await waitForTask('Committed after close');
  await page.waitForLoadState('networkidle');
  assert.deepEqual(storeReads(), beforeLateCommit.map(count => count + 1), 'a late commit after a lost response is delivered by the native listener');

  // WebView exposes event.listen even when permission to subscribe is unavailable.
  await page.route('**/src/tauri-shell-bridge.js', async route => {
    const original = await route.fetch();
    const unavailable = "window.__TAURI__.event.listen = async () => { throw Error('Native events unavailable'); };";
    await route.fulfill({ response: original, body: (await original.text()) + '\n' + unavailable });
  });
  await h.boot();
  await page.evaluate(async () => { window.testStore = await import('/src/store.js'); });
  await page.locator('[data-view="calendar"] [data-settings-btn]').click();
  await dialog.locator('[data-settings-tab="outlook"]').click();
  respond = route => route.fulfill({ json: { ...nativeResult, updated: 1 } });
  changeImportedTask('Imported without a listener');
  await clickImport();
  await waitForTask('Imported without a listener');
  assert.deepEqual(h.pageErrors, []);
  console.log('PASS: manual import results, native and legacy refresh counts, recovery, and delivery after closing the dialog');
} finally {
  await h.close();
}
