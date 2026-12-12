import assert from 'node:assert/strict';
import { FIXED_NOW, openHarness } from './refactor-20261008-harness.mjs';

const h = await openHarness({ root: process.argv[2] || process.cwd() });
const { page } = h;
try {
  await page.clock.install({ time: new Date(FIXED_NOW) });
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const fixture = window.jobFixture = {
      reads: 0, writes: 0, retries: [],
      data: { jobs: [], counts: { pending: 0, working: 0, failed: 0, paused: 0, done: 0 } },
    };
    window.fetch = async (input, options) => {
      const url = new URL(input.url ?? input, location.href);
      const path = url.pathname;
      if (path === '/api/outlook/jobs') {
        fixture.reads++;
        fixture.view = url.searchParams.get('view');
        const { data, nextError, holdNextRead } = fixture;
        fixture.nextError = fixture.holdNextRead = false;
        // Capture the payload now so reading the mock body follows the virtual clock.
        const snapshot = structuredClone(data);
        if (holdNextRead) await new Promise(resolve => { fixture.releaseRead = resolve; });
        return { ok: !nextError, json: async () => snapshot };
      }
      if (path.startsWith('/api/outlook/jobs/') && path.endsWith('/retry')) {
        fixture.retries.push({ path, method: options.method });
        if (fixture.holdRetry) await new Promise(resolve => { fixture.releaseRetry = resolve; });
        return Response.json({ queued: !fixture.retryError }, { status: fixture.retryError ? 409 : 200 });
      }
      return originalFetch(input, options);
    };
  });
  await h.boot();
  await page.locator('[data-outlook-link-banner]').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const observer = new MutationObserver(records => { jobFixture.writes += records.length; });
    for (const node of document.querySelectorAll('[data-outlook-jobs], [data-outlook-link-banner]')) {
      observer.observe(node, { childList: true, subtree: true, attributes: true, characterData: true });
    }
  });
  const counts = () => page.evaluate(() => [jobFixture.reads, jobFixture.writes]);
  const before = await counts();
  await page.clock.runFor(60_000);
  const after = await counts();
  const idle = { reads: after[0] - before[0], mutations: after[1] - before[1] };
  console.log('Visible idle Outlook status over 60 simulated seconds', idle);
  assert.deepEqual(idle, { reads: 0, mutations: 0 });
  assert.equal(await page.evaluate(() => jobFixture.view), 'status', 'request only the data shown in the status panel');

  const settings = patch => page.evaluate(async patch => (await import('/src/store.js')).updateSettings(patch), patch);
  await settings({ workEnd: '19:00', outlookWriteDefault: true });
  await page.evaluate(async () => {
    const store = await import('/src/store.js');
    store.subscribe('tasks', (_, changed) => { window.changedTasks = changed?.map(task => task.id); });
    await store.createTask({ id: 'local-only', title: 'Local only', date: '2026-10-08', isAllDay: true, outlookEnabled: false });
  });
  assert.deepEqual(await page.evaluate(() => window.changedTasks), ['local-only'], 'one local save identifies its changed rows');
  assert.deepEqual(await counts(), after, 'unrelated settings and local-only tasks keep status idle');
  assert.equal(await page.locator('[data-task-dialog]').first().getAttribute('data-outlook-default'), 'true');
  await page.evaluate(async () => (await import('/src/store.js')).createTask({
    id: 'linked', title: 'Outlook task', date: '2026-10-08', isAllDay: true, outlookEnabled: true,
  }));
  assert.equal((await counts())[0], after[0] + 1, 'new opt-in tasks check the queue while writes are paused');
  h.setTasks(h.state().tasks.map(task => task.id === 'linked'
    ? { ...task, title: 'Changed elsewhere', updatedAt: '2026-10-08T01:15:01Z' } : task));
  await page.evaluate(async () => (await import('/src/store.js')).refreshTasks());
  assert.equal((await counts())[0], after[0] + 2, 'a changed linked task revision checks the queue');
  await page.evaluate(async () => (await import('/src/store.js')).updateTask('linked', { outlookEnabled: false }));
  assert.equal((await counts())[0], after[0] + 3, 'turning off the link still checks its paused job');
  await page.evaluate(async () => (await import('/src/store.js')).updateTask('linked', { outlookEnabled: true }));
  assert.equal((await counts())[0], after[0] + 4, 're-enabling a link checks its job');
  await page.evaluate(async () => (await import('/src/store.js')).updateTask('local-only', { title: 'Still local' }));
  assert.equal((await counts())[0], after[0] + 4, 'a local-only edit remains idle with other linked tasks present');
  await page.evaluate(async () => (await import('/src/store.js')).deleteTask('linked'));
  assert.equal((await counts())[0], after[0] + 5, 'removing the last linked task still checks its deletion job');
  await page.evaluate(async () => {
    const store = await import('/src/store.js');
    const rows = store.getAllTasks().filter(task => task.id === 'local-only' || task.id === 'task-plan');
    await store.updateTasksBatch(rows, { memo: 'Bulk edit' });
  });
  assert.equal((await counts())[0], after[0] + 6, 'a bulk result can contain other task changes and checks once');

  const summary = page.locator('[data-outlook-jobs] p');
  const errors = page.locator('.outlookJobError');
  const failed = { taskId: 'failed /1', title: '<A>', status: 'failed', operation: 'upsert', error: '失敗' };
  const snapshot = (jobs, counts) => page.evaluate(({ jobs, counts }) => {
    jobFixture.data = { jobs, counts, outboundWritesEnabled: true };
  }, { jobs, counts });
  await snapshot([failed], { pending: 2, working: 1, failed: 1, paused: 0, done: 203 });
  await settings({ outlookWriteEnabled: true });
  await page.waitForFunction(() => document.querySelector('[data-outlook-jobs] p').textContent.includes('反映待ち3件'));
  assert.match(await page.locator('[data-outlook-link-banner]').textContent(), /1件/);
  await page.locator('[data-view="calendar"] [data-settings-btn]').click();
  const outlookTab = page.locator('[data-settings-tab="outlook"]');
  await outlookTab.click();
  await page.locator('.outlookWriteSettings summary').click();
  const retry = errors.getByRole('button', { name: '再試行' });
  await retry.focus();
  await retry.evaluate(node => { window.focusedRetry = node; });
  const activeBefore = await counts();
  await page.evaluate(() => { jobFixture.data.counts.done++; });
  for (let poll = 1; poll <= 3; poll++) {
    await page.clock.runFor(4000);
    await page.waitForFunction(expected => jobFixture.reads >= expected, activeBefore[0] + poll, { timeout: 2500 });
  }
  const activeAfter = await counts();
  assert.equal(activeAfter[0] - activeBefore[0], 3, 'active aggregate is polled even outside the returned page of jobs');
  assert.equal(activeAfter[1], activeBefore[1], 'identical active status produces no mutations');
  assert.equal(await page.evaluate(() => document.activeElement === focusedRetry), true);

  await snapshot([failed], { pending: 1, working: 0, failed: 1, paused: 0 });
  await page.clock.runFor(4000);
  assert.match(await summary.textContent(), /反映待ち1件/);
  assert.equal(await page.evaluate(() => document.activeElement === focusedRetry), true, 'count changes retain the focused retry');
  await snapshot([{ ...failed, error: 'Localized failure' }], { pending: 0, working: 0, failed: 1, paused: 2 });
  await settings({ uiLanguage: 'en' });
  await page.waitForFunction(() => document.querySelector('.outlookJobError span')?.textContent.includes('Localized failure'));
  assert.equal(await summary.textContent(), 'Pending 0, paused 2, failed 1');
  assert.equal(await errors.getByRole('button', { name: 'Retry' }).count(), 1);
  assert.equal(await errors.locator('a').count(), 0, 'title is rendered as text');
  const terminalBefore = await counts();
  await page.clock.runFor(60_000);
  assert.deepEqual(await counts(), terminalBefore, 'paused and failed jobs do not schedule fast polling');

  await page.evaluate(() => { jobFixture.retryError = true; });
  await errors.getByRole('button').click();
  await page.waitForFunction(() => !document.querySelector('.outlookJobError button').disabled);
  assert.equal(await errors.locator('span').textContent(), 'Could not apply the change to Outlook.');
  await outlookTab.click();
  await page.waitForFunction(() => document.querySelector('.outlookJobError span').textContent === '<A>: Localized failure');
  // A retry can commit while an older status response is on its way back.
  await page.evaluate(() => {
    jobFixture.retryError = false;
    jobFixture.holdNextRead = jobFixture.holdRetry = true;
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => Boolean(jobFixture.releaseRead));
  await errors.getByRole('button', { name: 'Retry' }).click();
  await page.waitForFunction(() => Boolean(jobFixture.releaseRetry));
  assert.equal(await errors.getByRole('button').isDisabled(), true);
  await errors.getByRole('button').evaluate(button => button.dispatchEvent(new Event('click')));
  await snapshot([], { pending: 1, working: 0, failed: 0, paused: 2 });
  await page.evaluate(() => { jobFixture.releaseRetry(); });
  await page.evaluate(() => { jobFixture.releaseRead(); });
  await page.waitForFunction(() => document.querySelector('[data-outlook-jobs] p').textContent.includes('Pending 1'));
  const expectedRetry = { path: '/api/outlook/jobs/failed%20%2F1/retry', method: 'POST' };
  assert.deepEqual(await page.evaluate(() => jobFixture.retries), [expectedRetry, expectedRetry]);
  assert.equal(await page.locator('[data-outlook-link-banner]').isHidden(), true);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const hidden = await counts();
  await page.clock.runFor(360_000);
  assert.deepEqual(await counts(), hidden, 'hidden windows suspend active and fallback reads');
  await snapshot([], { pending: 0, working: 0, failed: 0, paused: 0 });
  await page.evaluate(() => {
    jobFixture.nextError = true;
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal((await counts())[0], hidden[0] + 1, 'resume checks immediately');
  await page.clock.runFor(60_000);
  assert.equal(await summary.textContent(), 'Pending 0, paused 0, failed 0', 'a transient GET error recovers without user interaction');
  const reopened = await counts();
  await page.locator('[data-settings-tab="ai"]').focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await outlookTab.getAttribute('aria-selected'), 'true');
  assert.equal((await counts())[0], reopened[0] + 1, 'keyboard activation checks the current status');
  await page.route('**/api/outlook/fetch', route => route.fulfill({ json: { success: true } }));
  const beforeImport = await counts();
  await page.locator('[data-sync-outlook-btn]').click();
  await page.waitForFunction(() => !document.querySelector('[data-sync-outlook-btn]').disabled);
  assert.ok((await counts())[0] > beforeImport[0], 'manual reconciliation checks jobs even with unchanged tasks');
  await snapshot([failed], { failed: 1, paused: 0 });
  await page.clock.runFor(300_000);
  assert.equal(await page.locator('[data-outlook-link-banner]').isVisible(), true, 'external changes become visible during sustained foreground idle');
  assert.deepEqual(h.pageErrors, []);
  console.log('PASS: Outlook job discovery, active polling, stable DOM/focus, localization, retry and recovery');
} finally {
  await h.close();
}
