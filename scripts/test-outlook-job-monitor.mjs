import assert from 'node:assert/strict';
import { FIXED_NOW, openHarness } from './refactor-20261008-harness.mjs';

const h = await openHarness({ root: process.argv[2] || process.cwd() });
const { page } = h;
try {
  await page.clock.install({ time: new Date(FIXED_NOW) });
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const fixture = window.jobFixture = {
      reads: 0, decodedRead: 0, writes: 0, retries: [],
      data: { jobs: [], counts: { pending: 0, working: 0, failed: 0, paused: 0, done: 0 } },
    };
    window.fetch = async (input, options) => {
      const url = new URL(input.url ?? input, location.href);
      const path = url.pathname;
      if (path === '/api/outlook/jobs') {
        const read = ++fixture.reads;
        fixture.view = url.searchParams.get('view');
        fixture.lastReadSignal = options.signal;
        const { data, nextError, holdNextRead } = fixture;
        fixture.nextError = fixture.holdNextRead = false;
        const response = Response.json(data, { status: nextError ? 503 : 200 });
        const decode = response.json.bind(response);
        response.json = async () => {
          const body = await decode();
          fixture.decodedRead = read;
          return body;
        };
        if (holdNextRead) await new Promise(resolve => { fixture.releaseRead = resolve; });
        return response;
      }
      if (path.startsWith('/api/outlook/jobs/') && path.endsWith('/retry')) {
        fixture.retries.push({ path, method: options.method, localUpdate: new Headers(options.headers).get('X-TCPlus-Local-Update') });
        if (fixture.holdRetry) await new Promise(resolve => { fixture.releaseRetry = resolve; });
        return Response.json({ queued: !fixture.retryError }, { status: fixture.retryError ? 409 : 200 });
      }
      return originalFetch(input, options);
    };
  });
  await h.boot();
  const counts = () => page.evaluate(() => [jobFixture.reads, jobFixture.writes]);
  assert.equal((await counts())[0], 0, 'startup leaves the jobs endpoint idle while sending is off');
  await page.locator('[data-outlook-link-banner]').waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const observer = new MutationObserver(records => { jobFixture.writes += records.length; });
    for (const node of document.querySelectorAll('[data-outlook-jobs], [data-outlook-link-banner]')) {
      observer.observe(node, { childList: true, subtree: true, attributes: true, characterData: true });
    }
  });
  const before = await counts();
  await page.clock.fastForward(12 * 60_000);
  const after = await counts();
  const idle = { reads: after[0] - before[0], mutations: after[1] - before[1] };
  console.log('Visible idle Outlook status over 12 simulated minutes with sending off', idle);
  assert.deepEqual(idle, { reads: 0, mutations: 0 });

  const settings = patch => page.evaluate(async patch => (await import('/src/store.js')).updateSettings(patch), patch);
  const summary = page.locator('[data-outlook-jobs] p');
  const errors = page.locator('.outlookJobError');
  const failed = { taskId: 'failed /1', title: '<A>', status: 'failed', operation: 'upsert', error: '失敗' };
  const snapshot = (jobs, counts) => page.evaluate(({ jobs, counts }) => {
    jobFixture.data = { jobs, counts, outboundWritesEnabled: true };
  }, { jobs, counts });
  const outlookTab = page.locator('[data-settings-tab="outlook"]');
  await page.route('**/api/outlook/fetch', route => route.fulfill({ json: { success: true } }));
  await page.locator('[data-view="calendar"] [data-settings-btn]').click();
  await outlookTab.click();
  await page.locator('[data-sync-outlook-btn]').click();
  await page.waitForFunction(() => !document.querySelector('[data-sync-outlook-btn]').disabled);
  await page.evaluate(async () => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('tcplus:outlook-status-changed'));
    const store = await import('/src/store.js');
    await store.createTask({
      id: 'paused-link', title: 'Queued offline', date: '2026-10-08', isAllDay: true, outlookEnabled: true,
    });
    await store.deleteTask('paused-link');
  });
  assert.equal((await counts())[0], 0, 'opening Outlook, import, focus, resume, notifications and linked saves respect the disabled gate');
  assert.equal(await summary.textContent(), 'Outlookへの送信は停止中です。');
  assert.equal(await errors.count(), 0);
  await page.locator('[data-settings-cancel]').click();

  await snapshot([failed], { pending: 2, working: 1, failed: 1, paused: 0, done: 203 });
  await settings({ outlookWriteEnabled: true });
  await page.waitForFunction(() => document.querySelector('[data-outlook-jobs] p').textContent.includes('反映待ち3件'));
  assert.match(await page.locator('[data-outlook-link-banner]').textContent(), /1件/);
  const enabled = await counts();
  assert.equal(enabled[0], 1, 'enabling sending discovers persisted jobs immediately');
  assert.equal(await page.evaluate(() => jobFixture.view), 'status', 'request only the data shown in the status panel');
  await settings({ workEnd: '19:00', outlookWriteDefault: true });
  await page.evaluate(async () => {
    const store = await import('/src/store.js');
    store.subscribe('tasks', (_, changed) => { window.changedTasks = changed?.map(task => task.id); });
    await store.createTask({ id: 'local-only', title: 'Local only', date: '2026-10-08', isAllDay: true, outlookEnabled: false });
  });
  assert.deepEqual(await page.evaluate(() => window.changedTasks), ['local-only'], 'one local save identifies its changed rows');
  assert.deepEqual(await counts(), enabled, 'unrelated settings and local-only tasks leave status untouched');
  assert.equal(await page.locator('[data-task-dialog]').first().getAttribute('data-outlook-default'), 'true');
  await page.evaluate(async () => (await import('/src/store.js')).createTask({
    id: 'linked', title: 'Outlook task', date: '2026-10-08', isAllDay: true, outlookEnabled: true,
  }));
  assert.equal((await counts())[0], enabled[0] + 1, 'new opt-in tasks check the queue');
  h.setTasks(h.state().tasks.map(task => task.id === 'linked'
    ? { ...task, title: 'Changed elsewhere', updatedAt: '2026-10-08T01:15:01Z' } : task));
  await page.evaluate(async () => (await import('/src/store.js')).refreshTasks());
  assert.equal((await counts())[0], enabled[0] + 2, 'a changed linked task revision checks the queue');
  await page.evaluate(async () => (await import('/src/store.js')).updateTask('linked', { outlookEnabled: false }));
  assert.equal((await counts())[0], enabled[0] + 3, 'turning off the link still checks its paused job');
  await page.evaluate(async () => (await import('/src/store.js')).updateTask('linked', { outlookEnabled: true }));
  assert.equal((await counts())[0], enabled[0] + 4, 're-enabling a link checks its job');
  await page.evaluate(async () => (await import('/src/store.js')).updateTask('local-only', { title: 'Still local' }));
  assert.equal((await counts())[0], enabled[0] + 4, 'a local-only edit remains idle with other linked tasks present');
  await page.evaluate(async () => (await import('/src/store.js')).deleteTask('linked'));
  assert.equal((await counts())[0], enabled[0] + 5, 'removing the last linked task still checks its deletion job');
  await page.evaluate(async () => {
    const store = await import('/src/store.js');
    const rows = store.getAllTasks().filter(task => task.id === 'local-only' || task.id === 'task-plan');
    await store.updateTasksBatch(rows, { memo: 'Bulk edit' });
  });
  assert.equal((await counts())[0], enabled[0] + 6, 'a bulk result can contain other task changes and checks once');
  await page.locator('[data-view="calendar"] [data-settings-btn]').click();
  await outlookTab.click();
  const retry = errors.getByRole('button', { name: '再試行' });
  await retry.focus();
  await retry.evaluate(node => { window.focusedRetry = node; });
  const activeBefore = await counts();
  await page.evaluate(() => { jobFixture.data.counts.done++; });
  // The next timer starts after the real response body has been decoded.
  // Let each read finish before advancing the simulated clock another four seconds.
  const waitForDecodedRead = read => page.waitForFunction(
    read => jobFixture.decodedRead === read, read, { timeout: 3000 },
  );
  await waitForDecodedRead(activeBefore[0]);
  for (let tick = 1; tick <= 3; tick++) {
    await page.clock.runFor(4000);
    await waitForDecodedRead(activeBefore[0] + tick);
  }
  const activeAfter = await counts();
  assert.equal(activeAfter[0] - activeBefore[0], 3, 'active aggregate is polled even outside the returned page of jobs');
  assert.equal(activeAfter[1], activeBefore[1], 'identical active status produces no mutations');
  assert.equal(await page.evaluate(() => document.activeElement === focusedRetry), true);

  await snapshot([failed], { pending: 1, working: 0, failed: 1, paused: 0 });
  await page.clock.runFor(4000);
  await waitForDecodedRead(activeAfter[0] + 1);
  assert.match(await summary.textContent(), /反映待ち1件/);
  assert.equal(await page.evaluate(() => document.activeElement === focusedRetry), true, 'count changes retain the focused retry');
  await snapshot([{ ...failed, error: 'Localized failure' }], { pending: 0, working: 0, failed: 1, paused: 2 });
  await settings({ uiLanguage: 'en' });
  await page.waitForFunction(() => document.querySelector('.outlookJobError span')?.textContent.includes('Localized failure'));
  assert.equal(await summary.textContent(), 'Pending 0, paused 2, failed 1');
  assert.equal(await errors.getByRole('button', { name: 'Retry' }).count(), 1);
  assert.equal(await errors.locator('a').count(), 0, 'title is rendered as text');
  const terminalBefore = await counts();
  await page.clock.fastForward(12 * 60_000);
  assert.deepEqual(await counts(), terminalBefore, 'paused and failed jobs leave the monitor idle beyond the old fallback interval');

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
  const expectedRetry = { path: '/api/outlook/jobs/failed%20%2F1/retry', method: 'POST', localUpdate: '1' };
  assert.deepEqual(await page.evaluate(() => jobFixture.retries), [expectedRetry, expectedRetry]);
  assert.equal(await page.locator('[data-outlook-link-banner]').isHidden(), true);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const hidden = await counts();
  await page.evaluate(() => document.dispatchEvent(new Event('tcplus:outlook-status-changed')));
  await page.clock.runFor(360_000);
  assert.deepEqual(await counts(), hidden, 'hidden windows suspend progress reads and ignore job notifications');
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
  const beforeImport = await counts();
  await page.locator('[data-sync-outlook-btn]').click();
  await page.waitForFunction(() => !document.querySelector('[data-sync-outlook-btn]').disabled);
  assert.equal((await counts())[0], beforeImport[0] + 1, 'manual reconciliation checks jobs once even with unchanged tasks');
  const settled = await counts();
  await page.clock.fastForward(12 * 60_000);
  assert.deepEqual(await counts(), settled, 'an enabled, empty queue makes no status reads during sustained idle');
  await snapshot([failed], { failed: 1, paused: 0 });
  await page.evaluate(() => document.dispatchEvent(new Event('tcplus:outlook-status-changed')));
  await page.waitForFunction(() => !document.querySelector('[data-outlook-link-banner]').hidden);
  assert.equal((await counts())[0], settled[0] + 1, 'a worker notification reveals a new failure during foreground idle');

  await page.evaluate(() => {
    jobFixture.releaseRead = null;
    jobFixture.holdNextRead = true;
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => Boolean(jobFixture.releaseRead));
  const held = await counts();
  await settings({ outlookWriteEnabled: false });
  assert.equal(await page.evaluate(() => jobFixture.lastReadSignal.aborted), true, 'disabling aborts the in-flight status GET');
  assert.equal(await errors.count(), 0, 'old failures and retry controls are removed while paused');
  assert.equal(await page.locator('[data-outlook-link-banner]').isHidden(), true);
  assert.equal(await summary.textContent(), 'Sending to Outlook is paused.');
  await page.clock.fastForward(12 * 60_000);
  assert.equal((await counts())[0], held[0], 'the paused monitor stays stopped');
  await snapshot([failed], { pending: 4, working: 0, failed: 1, paused: 2 });
  await settings({ outlookWriteEnabled: true });
  await page.waitForFunction(() => document.querySelector('[data-outlook-jobs] p').textContent.includes('Pending 4'));
  await page.evaluate(() => { jobFixture.releaseRead(); });
  assert.equal(await summary.textContent(), 'Pending 4, paused 2, failed 1', 'a late response from before the gate change cannot replace the new snapshot');
  assert.equal(await errors.getByRole('button', { name: 'Retry' }).isEnabled(), true);
  assert.equal((await counts())[0], held[0] + 1, 're-enabling needs a single fresh read');

  const saveGateToServer = (enabled, settings = {}) => page.request.put(h.origin + '/api/settings', {
    data: { ...h.state().settings, outlookWriteEnabled: enabled, ...settings },
  });
  const notifyRestore = () => page.evaluate(() => window.dispatchEvent(new CustomEvent(
    'harness-native:tcplus:data-changed', { detail: { settings: true, tasks: true, jobs: true } },
  )));
  const waitForPaused = () => page.waitForFunction(() =>
    document.querySelector('[data-outlook-jobs] p').textContent === 'Sending to Outlook is paused.');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const beforeRestore = await counts();
  await saveGateToServer(false);
  await notifyRestore();
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await waitForPaused();
  assert.equal((await counts())[0], beforeRestore[0], 'resuming applies a hidden restore before consulting jobs');

  await saveGateToServer(true);
  await page.route('**/api/settings', async route => {
    const oldSettings = await route.fetch();
    await saveGateToServer(false);
    await notifyRestore();
    await route.fulfill({ response: oldSettings });
  }, { times: 1 });
  await h.boot();
  await waitForPaused();
  assert.equal((await counts())[0], 0, 'a restore committed during startup can disable monitoring before its first read');
  await page.evaluate(async () => { window.testStore = await import('/src/store.js'); });
  await saveGateToServer(true, { uiLanguage: 'ja' });
  h.setTasks(h.state().tasks.map(task => task.id === 'task-plan'
    ? { ...task, title: 'Restored task', updatedAt: '2026-10-08T01:17:00Z' } : task));
  await snapshot([failed], { pending: 1, working: 0, paused: 2, failed: 1 });
  await notifyRestore();
  await page.waitForFunction(() => window.testStore.getAllTasks()
    .some(task => task.id === 'task-plan' && task.title === 'Restored task'));
  await page.waitForFunction(() => document.querySelector('[data-outlook-jobs] p').textContent === '反映待ち1件・停止中2件・失敗1件');
  assert.equal((await counts())[0], 1, 'a restore enabling sending checks jobs once for the combined gate, language and task changes');
  await h.boot();
  await page.waitForFunction(() => document.querySelector('[data-outlook-jobs] p').textContent === '反映待ち0件・停止中0件・失敗0件');
  assert.equal((await counts())[0], 1, 'a normal enabled startup checks persisted jobs once');
  await page.evaluate(() => {
    jobFixture.holdNextRead = true;
    document.dispatchEvent(new Event('tcplus:refresh-outlook-jobs'));
  });
  await page.waitForFunction(() => Boolean(jobFixture.releaseRead));
  const beforeSettings = await counts();
  await page.evaluate(() => {
    document.dispatchEvent(new CustomEvent('tcplus:outlook-settings-pending', { detail: true }));
    document.dispatchEvent(new Event('tcplus:refresh-outlook-jobs'));
    document.dispatchEvent(new Event('tcplus:outlook-status-changed'));
  });
  assert.equal(await page.evaluate(() => jobFixture.lastReadSignal.aborted), true, 'an incoming settings change cancels a read using the previous gate');
  await page.evaluate(() => {
    jobFixture.releaseRead();
    document.dispatchEvent(new CustomEvent('tcplus:outlook-settings-pending', { detail: false }));
  });
  assert.equal((await counts())[0], beforeSettings[0], 'resolving pending settings waits for the combined change notification');
  await page.evaluate(() => document.dispatchEvent(new Event('tcplus:outlook-status-changed')));
  assert.equal((await counts())[0], beforeSettings[0] + 1);
  assert.deepEqual(h.pageErrors, []);
  console.log('PASS: Outlook job discovery, active polling, stable DOM/focus, localization, retry and recovery');
} finally {
  await h.close();
}
