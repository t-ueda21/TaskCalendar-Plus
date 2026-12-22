// Windows WebView2 regression. Use a fresh TCPLUS_OUTLOOK_NATIVE_DATA directory.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nativeApp, delay } from './native-test-driver.mjs';

const port = 9491;
const dataDir = process.env.TCPLUS_OUTLOOK_NATIVE_DATA;
assert.equal(process.platform, 'win32', 'This test requires the native Windows WebView2 app');
assert.ok(dataDir, 'Set TCPLUS_OUTLOOK_NATIVE_DATA to a fresh test profile');
fs.mkdirSync(dataDir, { recursive: true });
assert.deepEqual(fs.readdirSync(dataDir), [], 'The test profile must be empty');
process.env.TCPLUS_ALLOW_EXTERNAL_SYNC = '0';

async function waitFor(check, description) {
  const deadline = Date.now() + 10_000;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

// The preceding native CI test uses this port. Wait for its WebView2 to exit.
await waitFor(async () => {
  const socket = net.connect(port, '127.0.0.1');
  try {
    await once(socket, 'connect');
    return false;
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
    return true;
  } finally {
    socket.destroy();
  }
}, 'the previous debug session to release its port');

function installProbe() {
  const probe = window.outlookProbe = { held: {}, notices: [], jobReads: [], calendarReads: 0 };
  const resume = new Promise(resolve => { probe.resume = resolve; });
  const fetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input.url ?? input, location.href);
    if (url.origin !== location.origin) return fetch(input, init);
    const method = init?.method ?? input.method ?? 'GET';
    if (url.pathname === '/api/outlook/calendars') {
      probe.calendarReads++;
      return Response.json({ calendars: [] });
    }
    if (method === 'GET' && url.pathname === '/api/outlook/jobs') {
      probe.jobReads.push({ at: performance.now(), view: url.searchParams.get('view') });
    }
    const response = await fetch(input, init);
    if (method === 'PUT' && url.pathname === '/api/settings' && response.ok) {
      probe.enabledAt = performance.now();
    }
    if (method === 'GET' && ['/api/tasks', '/api/settings'].includes(url.pathname) && !probe.held[url.pathname]) {
      probe.held[url.pathname] = true;
      await resume;
    }
    return response;
  };
}

// Use the same authenticated endpoint as a backup import. The caller never updates Store.
async function restoreTask({ id, title }) {
  const saved = await fetch('/api/backup');
  if (!saved.ok) throw Error(`GET backup failed (${saved.status})`);
  const backup = await saved.json();
  const stamp = '2026-10-08T00:00:00Z';
  backup.tasks = [{ id, title, date: '2026-10-08', isAllDay: true, createdAt: stamp, updatedAt: stamp }];
  backup.settings = { ...backup.settings, uiLanguage: 'en', outlookAutoSync: false, outlookWriteEnabled: false };
  const result = await fetch('/api/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(backup),
  });
  if (!result.ok) throw Error(`POST restore failed (${result.status}): ${await result.text()}`);
  return (await result.json()).tasks;
}

function openOutlookSettings() {
  document.querySelector('[data-view="calendar"] [data-settings-btn]').click();
  document.querySelector('[data-settings-tab="outlook"]').click();
  const registration = document.querySelector('.outlookWriteSettings');
  if (registration.open) throw Error('Expected registration settings to start collapsed');
  registration.querySelector('summary').click();
}

const app = await nativeApp({
  port, dataDir, diagnosticsDir: path.join(dataDir, 'diagnostics'),
  additionalBrowserArguments: '--proxy-server=http://127.0.0.1:9',
});
const run = (fn, value) => app.evaluate(`(${fn})(${value === undefined ? '' : JSON.stringify(value)})`);
const waitForPage = (fn, description) => waitFor(() => run(fn), description);
const jobReadCount = () => run(() => window.outlookProbe.jobReads.length);
const waitForTask = task => waitFor(() => run(({ id, title }) => {
  return document.body.style.opacity === '1'
    && [...document.querySelectorAll(`[data-view="calendar"] [data-task-id="${id}"]`)]
    .some(node => node.getClientRects().length && node.textContent.includes(title));
}, task), `calendar entry "${task.title}"`);

try {
  const startup = { id: 'native-startup', title: 'Restored during startup' };
  const later = { id: 'native-running', title: 'Restored on the open calendar' };
  await run(async () => (await import('/src/ui-utils.js')).syncViewDate('2026-10-08'));
  await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installProbe})()` });
  await app.send('Page.reload', { ignoreCache: true });
  await waitForPage(() => window.outlookProbe?.held['/api/tasks'] && outlookProbe.held['/api/settings'],
    'the initial SQLite snapshots to arrive');
  await run(async () => {
    await window.__TAURI__.event.listen('tcplus:data-changed', event => outlookProbe.notices.push(event.payload));
  });
  assert.equal(await run(restoreTask, startup), 1);
  await waitForPage(() => outlookProbe.notices.some(n => n.tasks && n.settings), 'the native restore notice');
  await run(() => outlookProbe.resume());
  await waitForTask(startup);

  // Individual opt-in creates a persisted job. Pause it before enabling global sending.
  await run(async id => {
    const store = await import('/src/store.js');
    await store.updateTask(id, { outlookEnabled: true });
    await store.updateTask(id, { outlookEnabled: false });
  }, startup.id);
  const db = new DatabaseSync(path.join(dataDir, 'tasks.db'), { readOnly: true });
  try {
    const job = db.prepare('SELECT status, attempts FROM outlook_jobs WHERE task_id = ?').get(startup.id);
    assert.deepEqual({ ...job }, { status: 'paused', attempts: 0 });
  } finally {
    db.close();
  }

  await run(() => window.dispatchEvent(new Event('focus')));
  await run(openOutlookSettings);
  await waitForPage(() => document.querySelector('[data-outlook-jobs] p')?.textContent === 'Sending to Outlook is paused.',
    'paused status in the settings panel');
  const pausedStartupReads = await jobReadCount();
  assert.equal(pausedStartupReads, 0, 'startup, focus, linked task changes and opening the panel while OFF');

  await run(() => {
    const checkbox = document.querySelector('[name="outlookWriteEnabled"]');
    if (checkbox.checked) throw Error('Expected outbound sending to start unchecked');
    checkbox.click();
    outlookProbe.enableRequestedAt = performance.now();
    document.querySelector('[data-settings-save]').click();
  });
  await waitForPage(() => !document.querySelector('[data-settings-dialog]').open
    && document.querySelector('[data-outlook-jobs] p')?.textContent === 'Pending 0, paused 1, failed 0',
    'saved ON setting and the real paused job count');
  const { enableRequestedAt, enabledAt, jobReads } = await run(() => {
    const { enableRequestedAt, enabledAt, jobReads } = outlookProbe;
    return { enableRequestedAt, enabledAt, jobReads };
  });
  assert.equal(jobReads[0]?.view, 'status', 'enabling sending reads the native status endpoint');
  assert.ok(jobReads[0].at >= enableRequestedAt, 'the first job read follows the ON toggle');
  assert.ok(jobReads[0].at - enabledAt < 4_000, 'ON refreshes before the active poll interval');

  const readsWhileEnabled = await jobReadCount();
  assert.equal(await run(restoreTask, later), 1);
  await waitForTask(later);
  await run(() => window.dispatchEvent(new Event('focus')));
  await run(openOutlookSettings);
  await waitForPage(() => document.querySelector('[data-outlook-jobs] p')?.textContent === 'Sending to Outlook is paused.',
    'restored OFF setting in the panel');
  const pausedRestoreReads = (await jobReadCount()) - readsWhileEnabled;
  assert.equal(pausedRestoreReads, 0, 'restoring OFF and refocusing do not read the jobs endpoint');
  assert.equal(await run(() => outlookProbe.calendarReads), 0, 'opening settings must not enumerate Outlook calendars');
  assert.deepEqual(app.errors, [], 'no native renderer errors');
  console.log('Native WebView2 showed both restored tasks and the persisted job count', {
    pausedStartupReads, pausedRestoreReads, enableToFirstStatusMs: Math.round(jobReads[0].at - enableRequestedAt),
  });
} finally {
  await app.close();
}
