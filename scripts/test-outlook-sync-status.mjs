import assert from 'node:assert/strict';
import {openHarness} from './refactor-20261008-harness.mjs';
const h = await openHarness();
const { page } = h;
const calendar = page.locator('[data-view="calendar"]');
const dialog = page.locator('[data-settings-dialog]');
const button = dialog.locator('[data-sync-outlook-btn]');
const status = dialog.locator('[data-outlook-sync-status]');
const event = calendar.locator('[data-task-id="task-plan"]').first();
const changeTitle = title => h.setTasks(h.state().tasks.map(task =>
  task.id === 'task-plan' ? { ...task, title } : task));
const notifyImport = () => page.evaluate(() => window.dispatchEvent(new CustomEvent(
  'harness-native:tcplus:data-changed', { detail: { tasks: true } },
)));
let respond;
await page.route('**/api/outlook/fetch', route => respond(route));
try {
  // The first snapshot can already be in transit when startup sync finishes.
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    changeTitle('Imported during startup');
    await notifyImport();
    await route.fulfill({ response });
  }, { times: 1 });
  await h.boot();
  await event.filter({ hasText: 'Imported during startup' }).waitFor({ timeout: 5000 });
  const settingsWrites = () => h.apiLog.filter(call => call.route === '/api/settings' && call.method === 'PUT').length;
  const initialWrites = settingsWrites();
  await calendar.locator('[data-outlook-open]').click();
  respond = route => {
    changeTitle('Imported while running');
    return route.fulfill({ json: {
      success: true, added: 0, updated: 1, deleted: 2, skipped: 0, conflicts: 1,
      warnings: ['確認できない予定は保持しました <b>test</b>'],
    } });
  };
  await button.click();
  await status.filter({ hasText: '保持しました' }).waitFor();
  assert.equal(settingsWrites(), initialWrites, 'no unnecessary settings write before an unchanged import');
  assert.match(await event.textContent(), /Imported while running/);
  assert.match(await status.innerText(), /1件を保留/);
  assert.match(await status.innerText(), /<b>test<\/b>/);
  assert.equal(await status.locator('b').count(), 0);
  assert.match(await status.getAttribute('class'), /error/);

  respond = route => route.fulfill({ status: 503, json: { error: 'Outlook offline' } });
  await button.click();
  await status.filter({ hasText: 'Outlook offline' }).waitFor();
  assert.equal(h.state().tasks.length, 6);

  // Closing the settings window must not lose an import already requested by the user.
  const request = new Promise(resolve => { respond = resolve; });
  await button.click();
  const pending = await request;
  await dialog.locator('[data-settings-cancel]').click();
  await dialog.waitFor({ state: 'hidden' });
  await calendar.locator('[data-outlook-open]').click();
  assert.ok(await button.isDisabled(), 'the same import is still running after reopening');
  await page.keyboard.press('Escape');
  changeTitle('Imported after close');
  await pending.fulfill({ json: { success: true, updated: 1 } });
  await event.filter({ hasText: 'Imported after close' }).waitFor({ timeout: 5000 });
  assert.equal(await dialog.isVisible(), false);

  changeTitle('Automatic Outlook update');
  await notifyImport();
  await event.filter({ hasText: 'Automatic Outlook update' }).waitFor({ timeout: 5000 });
  assert.deepEqual(h.pageErrors, []);
  console.log('PASS: repeated manual imports, safe error display, delivery after closing settings and automatic sync');
} finally { await h.close(); }
