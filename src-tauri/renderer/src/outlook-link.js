import { refreshTaskEditor } from './task-editor-presentation.js';
import { t as translate } from './i18n.js';

const ACTIVE_INTERVAL = 4_000;
// A worker or an inbound sync can change jobs without changing any local task.
const IDLE_INTERVAL = 5 * 60_000;
const MAX_ERROR_INTERVAL = 60_000;
const REQUEST_TIMEOUT = 15_000;

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function createFailureRow(taskId, retryJob) {
  const row = document.createElement('div');
  row.className = 'outlookJobError';
  const message = document.createElement('span');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn';
  retry.addEventListener('click', () => { void retryJob(taskId, message); });
  row.append(message, retry);
  return { row, message, retry };
}

function createJobsPanel(container, retryJob) {
  const summary = document.createElement('p');
  container.appendChild(summary);
  const rows = new Map();
  return (text, failures, enabled, retrying) => {
    setText(summary, text);
    for (const [id, entry] of rows) {
      if (failures.has(id)) continue;
      entry.row.remove();
      rows.delete(id);
    }
    const retryLabel = translate('common.retry');
    let previous = summary;
    for (const [id, message] of failures) {
      let entry = rows.get(id);
      if (!entry) {
        entry = createFailureRow(id, retryJob);
        rows.set(id, entry);
      }
      setText(entry.message, message);
      setText(entry.retry, retryLabel);
      const disabled = !enabled || retrying.has(id);
      if (entry.retry.disabled !== disabled) entry.retry.disabled = disabled;
      if (previous.nextElementSibling !== entry.row) previous.after(entry.row);
      previous = entry.row;
    }
  };
}

function statusFromResponse(data, writeEnabled) {
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  const count = status => data.counts
    ? Number(data.counts[status] ?? 0)
    : jobs.filter(job => job.status === status).length;
  return {
    pending: count('pending') + count('working'), failed: count('failed'), paused: count('paused'),
    failures: jobs.filter(job => job.status === 'failed').map(job => [job.taskId, `${job.title ?? ''}: ${job.error}`]),
    enabled: data.outboundWritesEnabled ?? writeEnabled,
  };
}

function createStatusMonitor(updateStatus) {
  let timer;
  let inFlight;
  let requested = false;
  let errorDelay = ACTIVE_INTERVAL;

  function refresh() {
    clearTimeout(timer);
    if (document.hidden) return;
    requested = true;
    inFlight ??= Promise.resolve().then(readJobs);
    return inFlight;
  }

  async function readJobs() {
    let delay = IDLE_INTERVAL;
    while (requested && !document.hidden) {
      requested = false;
      try {
        const response = await fetch('/api/outlook/jobs?view=status', { cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
        if (!response.ok) throw new Error(translate('outlook.statusFailed'));
        const data = await response.json();
        // A save, retry or resume during the read invalidates its snapshot.
        if (requested || document.hidden) continue;
        delay = updateStatus(data) > 0 ? ACTIVE_INTERVAL : IDLE_INTERVAL;
        errorDelay = ACTIVE_INTERVAL;
      } catch (error) {
        console.warn('[Outlook status]', error);
        delay = errorDelay;
        errorDelay = Math.min(errorDelay * 2, MAX_ERROR_INTERVAL);
      }
    }
    inFlight = null;
    if (!document.hidden) timer = setTimeout(refresh, delay);
  }

  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('focus', refresh);
  return refresh;
}

export function wireOutlookLinks(Store) {
  const retrying = new Set();
  const panels = Array.from(document.querySelectorAll('[data-outlook-jobs]'), node => createJobsPanel(node, retryJob));
  let banner = document.querySelector('[data-outlook-link-banner]');
  let latest;
  let renderedStatus;
  let writeEnabled;
  let writeDefault;

  const refresh = createStatusMonitor(data => {
    latest = statusFromResponse(data, writeEnabled);
    const signature = JSON.stringify(latest);
    if (signature !== renderedStatus) {
      render();
      renderedStatus = signature;
    }
    return latest.pending;
  });

  function render() {
    if (!latest) return;
    const { failed, enabled } = latest;
    const summary = translate('outlook.jobCounts', latest) + (enabled ? '' : ' ' + translate('outlook.writePaused'));
    const failures = new Map(latest.failures);
    for (const panel of panels) panel(summary, failures, enabled, retrying);
    if (!banner) {
      banner = document.createElement('div');
      banner.dataset.outlookLinkBanner = '';
      banner.className = 'outlookLinkBanner';
      banner.setAttribute('role', 'status');
      document.body.appendChild(banner);
    }
    if (banner.hidden !== (failed === 0)) banner.hidden = failed === 0;
    setText(banner, failed ? translate('outlook.failedBanner', { count: failed }) : '');
  }

  async function retryJob(taskId, message) {
    if (!latest?.enabled || retrying.has(taskId)) return;
    retrying.add(taskId);
    render();
    let failure;
    try {
      const response = await fetch(`/api/outlook/jobs/${encodeURIComponent(taskId)}/retry`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      });
      if (!response.ok) throw new Error(translate('outlook.failed'));
    } catch (error) {
      failure = String(error.message ?? error);
      setText(message, failure);
    }
    await refresh();
    retrying.delete(taskId);
    render();
    if (failure && message.isConnected) {
      setText(message, failure);
      renderedStatus = undefined; // The next independent refresh restores the server's job error.
    }
  }

  function updateEditors() {
    for (const dialog of document.querySelectorAll('[data-task-dialog]')) {
      dialog.dataset.outlookDefault = String(writeDefault);
      dialog.dataset.outlookWriteEnabled = String(writeEnabled);
      refreshTaskEditor(dialog);
    }
  }

  function settingsChanged(settings) {
    const enabled = settings.outlookWriteEnabled === true;
    const byDefault = settings.outlookWriteDefault === true;
    if (enabled === writeEnabled && byDefault === writeDefault) return;
    const gateChanged = enabled !== writeEnabled;
    writeEnabled = enabled;
    writeDefault = byDefault;
    updateEditors();
    if (gateChanged) void refresh();
  }

  settingsChanged(Store.getSettings());
  Store.subscribe('tasks', (_, changed) => {
    const affectsOutlook = task => task.outlookEnabled || task.outlookOccurrenceKey || task.outlookSeriesId || task.recurrence?.native;
    if (!changed || changed.some(affectsOutlook)) void refresh();
  });
  Store.subscribe('settings', settingsChanged);
  document.addEventListener('tcplus:language', () => {
    updateEditors();
    render();
    void refresh(); // Job errors are translated by the server.
  });
  document.addEventListener('tcplus:refresh-outlook-jobs', refresh);
}
