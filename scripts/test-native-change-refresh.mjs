import assert from 'node:assert/strict';
import { FIXED_NOW, openHarness } from './refactor-20261008-harness.mjs';

const h = await openHarness();
const { page } = h;
const notify = changes => page.evaluate(payload => window.dispatchEvent(
  new CustomEvent('harness-native:tcplus:data-changed', { detail: payload }),
), changes);
const reads = route => h.apiLog.filter(row => row.method === 'GET' && row.route === route).length;
const contains = id => page.evaluate(async id =>
  (await import('/src/store.js')).getAllTasks().some(task => task.id === id), id);
async function untilContains(id) {
  await page.waitForFunction(id => window.testStore.getAllTasks().some(task => task.id === id), id, { timeout: 5000 });
}
function addTask(id) {
  const tasks = h.state().tasks;
  h.setTasks([...tasks, { ...tasks[0], id, title: id }]);
}
const setHidden = hidden => page.evaluate(hidden => {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

try {
  await page.clock.install({ time: new Date(FIXED_NOW) });
  // A real backend can finish importing between accepting the initial GET and sending its result.
  await page.route('**/api/tasks', async route => {
    const oldSnapshot = await route.fetch();
    addTask('arrived-during-startup');
    await notify({ tasks: true });
    await route.fulfill({ response: oldSnapshot });
  }, { times: 1 });
  await h.boot();
  await page.evaluate(async () => { window.testStore = await import('/src/store.js'); });
  await page.waitForLoadState('networkidle');
  assert.equal(await contains('arrived-during-startup'), true, 'changes during startup must reach the store');
  const idleTasks = reads('/api/tasks');
  await page.clock.fastForward(31 * 60_000);
  await page.waitForLoadState('networkidle');
  assert.equal(reads('/api/tasks'), idleTasks, 'an idle calendar should make no scheduled task requests');

  // Other API clients need a notice. The Store applies its own saved row immediately.
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    if (route.request().headers()['x-tcplus-local-update'] !== '1') await notify({tasks:true});
    await route.fulfill({response});
  }, {times:1});
  await page.evaluate(() => window.testStore.createTask({
    id:'saved-in-this-window', title:'Local save', date:'2026-10-08', isAllDay:true,
  }));
  await page.waitForLoadState('networkidle');
  assert.equal(await contains('saved-in-this-window'),true);
  assert.equal(reads('/api/tasks'), idleTasks, 'a local save should apply without an echo GET');
  await page.route('**/api/tasks', async route => {
    await route.fetch();
    await route.abort('failed'); // The server committed, but the local Store never received the row.
  }, {times:1});
  await assert.rejects(page.evaluate(() => window.testStore.createTask({
    id:'lost-save-response', title:'Committed', date:'2026-10-08', isAllDay:true,
  })));
  await untilContains('lost-save-response');

  await setHidden(true);
  const before = reads('/api/tasks');
  addTask('first-hidden-change');
  await notify({ tasks: true, jobs: true });
  addTask('second-hidden-change');
  await notify({ tasks: true });
  assert.equal(reads('/api/tasks'), before);
  await setHidden(false);
  await untilContains('second-hidden-change');
  assert.equal(await contains('first-hidden-change'), true);
  assert.equal(reads('/api/tasks'), before + 1, 'resume should combine changes missed while hidden');

  // An intermittent HTTP failure may lose this request, but must not lose the native notification.
  addTask('after-failed-read');
  h.failNext('GET','/api/tasks',503);
  const failedRead = page.waitForResponse(r => new URL(r.url()).pathname === '/api/tasks' && r.status() === 503);
  await notify({ tasks: true });
  await failedRead;
  await page.waitForLoadState('networkidle');
  await page.clock.fastForward(60_000);
  await untilContains('after-failed-read');
  const settled = reads('/api/tasks');
  await page.clock.fastForward(31 * 60_000);
  await page.waitForLoadState('networkidle');
  assert.equal(reads('/api/tasks'), settled, 'retry stops after recovering');

  await page.request.put(h.origin + '/api/settings', {data:{...h.state().settings,workEnd:'20:30'}});
  await notify({settings:true});
  await page.waitForFunction(() => window.testStore.getWorkEnd() === '20:30');
  const enabledRead = page.waitForResponse(r => new URL(r.url()).pathname === '/api/outlook/jobs');
  await page.evaluate(() => window.testStore.updateSettings({outlookWriteEnabled:true}));
  await enabledRead;
  await setHidden(true);
  const beforeDisabledResume = reads('/api/outlook/jobs');
  await page.request.put(h.origin + '/api/settings', {data:{...h.state().settings,outlookWriteEnabled:false}});
  await notify({settings:true, tasks:true, jobs:true});
  const resumedTasks = page.waitForResponse(r => new URL(r.url()).pathname === '/api/tasks');
  await setHidden(false);
  await resumedTasks;
  await page.waitForFunction(() => window.testStore.getSettings().outlookWriteEnabled === false);
  await page.waitForLoadState('networkidle');
  assert.equal(reads('/api/outlook/jobs'), beforeDisabledResume, 'apply a buffered OFF switch before checking status on resume');
  const reenabledRead = page.waitForResponse(r => new URL(r.url()).pathname === '/api/outlook/jobs');
  await page.evaluate(() => window.testStore.updateSettings({outlookWriteEnabled:true}));
  await reenabledRead;
  const beforeLateOff = reads('/api/outlook/jobs');
  const {promise: taskGetStarted, resolve: started} = Promise.withResolvers();
  const {promise: holdTaskResponse, resolve: release} = Promise.withResolvers();
  await page.route('**/api/tasks', async route => {
    const snapshot = await route.fetch();
    started();
    await holdTaskResponse;
    await route.fulfill({response:snapshot});
  }, {times:1});
  addTask('in-notice-before-off');
  await notify({tasks:true,jobs:true});
  await taskGetStarted;
  await page.request.put(h.origin + '/api/settings', {data:{...h.state().settings,outlookWriteEnabled:false}});
  await notify({settings:true,jobs:true});
  release();
  await untilContains('in-notice-before-off');
  await page.waitForFunction(() => window.testStore.getSettings().outlookWriteEnabled === false);
  await page.waitForLoadState('networkidle');
  assert.equal(reads('/api/outlook/jobs'), beforeLateOff, 'an earlier task result cannot trigger status after an OFF notice');
  const beforeLeave = reads('/api/tasks');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
  addTask('after-navigation');
  const requestedAfterLeave = page.waitForRequest(r => new URL(r.url()).pathname === '/api/tasks', { timeout: 500 })
    .then(() => true, () => false);
  await notify({ tasks: true });
  assert.equal(await requestedAfterLeave, false);
  assert.equal(reads('/api/tasks'), beforeLeave, 'a replaced document releases its subscription');
  assert.deepEqual(h.pageErrors, []);
  assert.deepEqual(h.unexpectedRequests, []);
  console.log('PASS: native changes during startup and while hidden, idle request counts, retry and settings');
} finally {
  await h.close();
}
