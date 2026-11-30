import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { nativeApp, delay } from './native-release-driver.mjs';
import { createFixture, historySize, sha256 } from './idle-fixture.mjs';
import { monitor } from './idle-network.mjs';

// Serialized into the real page with CDP. Only the jobs/status/banner nodes
// are observed. A separate body-child observer detects insertion of a banner.
function startDomSample(windowMs) {
  const groups = {
    list: '[data-outlook-jobs]', banner: '[data-outlook-link-banner]', syncStatus: '[data-outlook-sync-status]',
  };
  const counts = {};
  const observers = [];
  const visibility = [document.visibilityState];
  const onVisibility = () => visibility.push(document.visibilityState);
  document.addEventListener('visibilitychange', onVisibility);
  function attach(name, node) {
    const observer = new MutationObserver(rows => {
      counts[name].batches++;
      counts[name].records += rows.length;
    });
    observer.observe(node, { childList:true, subtree:true, attributes:true, characterData:true });
    observers.push(observer);
  }
  for (const [name, selector] of Object.entries(groups)) {
    const nodes = [...document.querySelectorAll(selector)];
    counts[name] = { nodesAtStart:nodes.length, batches:0, records:0 };
    for (const node of nodes) attach(name, node);
  }
  const bannerMount = new MutationObserver(rows => {
    let changed = 0;
    for (const row of rows) {
      for (const node of row.addedNodes) {
        if (node.matches?.(groups.banner)) { attach('banner', node); changed++; }
      }
      for (const node of row.removedNodes) if (node.matches?.(groups.banner)) changed++;
    }
    if (changed) { counts.banner.batches++; counts.banner.records += changed; }
  });
  bannerMount.observe(document.body, { childList:true });
  observers.push(bannerMount);
  const startEpochMs = performance.timeOrigin + performance.now();
  window.__releaseIdleSample = null;
  setTimeout(() => {
    const endEpochMs = performance.timeOrigin + performance.now();
    observers.forEach(observer => observer.disconnect());
    document.removeEventListener('visibilitychange', onVisibility);
    visibility.push(document.visibilityState);
    window.__releaseIdleSample = { startEpochMs, endEpochMs, elapsedMs:endEpochMs-startEpochMs, counts, visibility };
  }, windowMs);
}

const [mode, exe, profile, fixtureFile, reportDir] = process.argv.slice(2);
assert.ok(['prepare', 'old', 'new'].includes(mode));
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.TCPLUS_ALLOW_EXTERNAL_SYNC, '0');
assert.ok([profile, fixtureFile].every(p => path.resolve(p).toLowerCase().startsWith(path.resolve(process.env.RUNNER_TEMP).toLowerCase()+path.sep)));
if (mode === 'prepare') {
  createFixture(profile, fixtureFile);
  console.log('Prepared ' + historySize + ' completed jobs, fixture SHA-256 ' + sha256(fixtureFile));
  process.exit(0);
}
fs.mkdirSync(profile);
const fixtureHash = sha256(fixtureFile);
const installedDb = path.join(profile, 'tasks.db');
fs.copyFileSync(fixtureFile, installedDb, fs.constants.COPYFILE_EXCL);
assert.equal(sha256(installedDb), fixtureHash);
const expectedVersion = mode === 'old' ? '4.0.5' : '4.0.6';
const port = mode === 'old' ? 9486 : 9487;
const windowMs = 60000, warmupMs = 6500;
const app = await nativeApp({ exe, dataDir:profile, diagnosticsDir:reportDir, port });
let network;
function powerShellJson(script, ...args) {
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path.resolve(script), ...args], { timeout:30000, encoding:'utf8' }).trim());
}
const windowState = () => powerShellJson('app-source/scripts/single-instance-native.ps1', '-ProcessId', String(app.child.pid));
const cpuSample = () => powerShellJson('.github/release-verification/process-cpu.ps1', '-AppId', String(app.child.pid));
function cpuDeltas(before, after) {
  const seconds = {};
  const coverage = {};
  for (const kind of ['native','renderer','gpu','otherWebView2']) {
    const prior = before.processes.filter(p => p.kind === kind).sort((a,b) => a.pid-b.pid);
    const later = after.processes.filter(p => p.kind === kind).sort((a,b) => a.pid-b.pid);
    const comparable = prior.length > 0 && prior.length === later.length && prior.every((p,i) => p.pid === later[i].pid);
    coverage[kind] = { startPids:prior.map(p=>p.pid), endPids:later.map(p=>p.pid), comparable };
    seconds[kind] = comparable ? Number(later.reduce((sum,p,i) => sum+p.cpuSeconds-prior[i].cpuSeconds,0).toFixed(6)) : null;
  }
  return { startEpochMs:before.epochMs, endEpochMs:after.epochMs, elapsedMs:after.epochMs-before.epochMs, seconds, coverage };
}
try {
  await app.send('Page.bringToFront');
  network = await monitor(port);
  const verified = await app.evaluate(`(async () => {
    const store = await import('/src/store.js');
    const { outlookAutoSync, outlookWriteEnabled, aiProvider, aiCliEnabled } = store.getSettings();
    const runtime = await (await fetch('/api/runtime')).json();
    const response = await fetch('/api/outlook/jobs');
    const snapshot = await response.json();
    return { version:runtime.appVersion, outlookAutoSync, outlookWriteEnabled, aiProvider, aiCliEnabled,
      history:snapshot.counts, status:response.status, outbound:snapshot.outboundWritesEnabled, priorRows:snapshot.jobs.length };
  })()`);
  assert.equal(verified.version, expectedVersion);
  assert.equal(verified.status, 200);
  assert.equal(verified.history.done, historySize);
  assert.equal(verified.priorRows, 200, 'full list retains its compatible page of completed jobs');
  for (const state of ['pending','working','failed','paused']) assert.equal(verified.history[state], 0);
  assert.deepEqual([verified.outbound,verified.outlookAutoSync,verified.outlookWriteEnabled,verified.aiProvider,verified.aiCliEnabled], [false,false,false,'none',false]);
  await delay(warmupMs);
  assert.ok([...network.requests.values()].some(row => row.path === '/api/outlook/jobs' && row.status === 200), 'network observer saw preflight');
  const nativeWindow = windowState();
  assert.ok(nativeWindow.found && nativeWindow.visible && !nativeWindow.minimized, 'installed app window visible');
  assert.equal(await app.evaluate('document.visibilityState'), 'visible');
  const cpuBefore = cpuSample();
  await app.evaluate('(' + startDomSample.toString() + ')(' + windowMs + ')');
  await delay(windowMs);
  let dom;
  for (let i=0; i<40 && !dom; i++) {
    dom = await app.evaluate('window.__releaseIdleSample');
    if (!dom) await delay(125);
  }
  assert.ok(dom, 'browser sampling timer completed');
  const cpu = cpuDeltas(cpuBefore, cpuSample());
  const nativeWindowAfter = windowState();
  const projection = await app.evaluate(`(async () => {
    const response = await fetch('/api/outlook/jobs?view=status');
    const text = await response.text();
    const result = JSON.parse(text);
    return { status:response.status, utf8BodyBytes:new TextEncoder().encode(text).length,
      counts:result.counts, rows:result.jobs.length, rowStatuses:[...new Set(result.jobs.map(job=>job.status))], outbound:result.outboundWritesEnabled };
  })()`);
  await delay(1500);
  const rows = [...network.requests.values()].filter(row => row.epochMs >= dom.startEpochMs && row.epochMs < dom.endEpochMs);
  const jobs = rows.filter(row => row.path === '/api/outlook/jobs');
  const failed = rows.filter(row => row.error || row.status === null || row.status >= 400);
  const unexpectedOutlook = [...network.requests.values()].filter(row => row.path.startsWith('/api/outlook/') && (row.method !== 'GET' || row.path !== '/api/outlook/jobs'));
  const sample = { version:expectedVersion, runner:process.env.RUNNER_NAME, runId:process.env.GITHUB_RUN_ID, fixtureHash,
    warmupMs, targetMs:windowMs, verified, projectionAfterWindow:projection, nativeWindow, nativeWindowAfter, dom,
    jobsRequests:jobs.length, jobsEncodedBytes:jobs.reduce((sum,row)=>sum+(row.bytes||0),0), jobs:jobs.map(row=>({...row, offsetMs:Math.round(row.epochMs-dom.startEpochMs)})),
    localApiRequests:rows.length, failed, unexpectedOutlook, warnings:network.warnings, rendererErrors:app.errors, cpu };
  if (mode === 'new') {
    const old = JSON.parse(fs.readFileSync(path.join(reportDir,'idle-v4.0.5.json'), 'utf8'));
    sample.oldSameRun = { runId:old.runId, fixtureHash:old.fixtureHash, jobsRequests:old.jobsRequests, projectionAfterWindow:old.projectionAfterWindow, dom:old.dom.counts, cpu:old.cpu.seconds };
  }
  fs.writeFileSync(path.join(reportDir,'idle-v'+expectedVersion+'.json'), JSON.stringify(sample,null,2));
  console.log(JSON.stringify({ version:expectedVersion, elapsedMs:dom.elapsedMs, jobs:jobs.length, projection, dom:dom.counts, hostAndWebViewCpuSeconds:cpu.seconds, cpuElapsedMs:cpu.elapsedMs }));
  assert.ok(dom.visibility.every(state => state === 'visible'));
  assert.ok(nativeWindowAfter.found && nativeWindowAfter.visible && !nativeWindowAfter.minimized);
  assert.ok(dom.counts.list.nodesAtStart > 0 && dom.counts.syncStatus.nodesAtStart > 0);
  assert.deepEqual(failed, []);
  assert.deepEqual(unexpectedOutlook, []);
  assert.deepEqual(network.warnings, []);
  assert.deepEqual(app.errors, []);
  assert.equal(projection.status, 200);
  assert.deepEqual(projection.counts, verified.history);
  assert.equal(projection.outbound, false);
  if (mode === 'old') {
    assert.equal(projection.rows, 200);
    assert.deepEqual(projection.rowStatuses, ['done']);
    assert.ok(jobs.length >= 3 && dom.counts.list.batches >= 3, 'previous version reproduced periodic idle polling and rebuilding');
  } else {
    assert.equal(sample.oldSameRun.runId, sample.runId);
    assert.equal(sample.oldSameRun.fixtureHash, fixtureHash);
    assert.equal(projection.rows, 0);
    assert.deepEqual(projection.rowStatuses, []);
    assert.deepEqual(projection.counts, sample.oldSameRun.projectionAfterWindow.counts);
    assert.ok(projection.utf8BodyBytes < sample.oldSameRun.projectionAfterWindow.utf8BodyBytes);
    assert.ok(jobs.length < sample.oldSameRun.jobsRequests, 'idle requests reduced on same machine and fixture');
    assert.equal(dom.counts.list.records, 0, 'unchanged jobs list stayed stable');
    assert.equal(dom.counts.banner.records, 0, 'unchanged banner stayed stable');
    assert.equal(dom.counts.syncStatus.records, 0, 'sync status stayed stable');
  }
} finally {
  network?.close();
  await app.close();
}
