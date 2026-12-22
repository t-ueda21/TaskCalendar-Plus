import { formatDateKey, getDialogTagsForMonth } from './ui-utils.js';
import { t as translate } from './i18n.js';
import { loadOutlookCalendars, populateOutlookCalendars } from './outlook-calendar-picker.js';
import { wireLegacySourceReview } from './outlook-legacy-source.js';
import { nativeChangesConnected, requestDataRefresh } from './native-changes.js';

export function rangePreset(kind, selected = new Date(), now = new Date()) {
  const date = kind === 'view' ? new Date(selected) : new Date(now);
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  let end;
  if (kind === 'month') {
    start.setDate(1);
    end = new Date(start.getFullYear(), start.getMonth() + 1, 0);
  } else {
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    end = new Date(start);
    end.setDate(start.getDate() + 6);
  }
  return { startDate: formatDateKey(start), endDate: formatDateKey(end) };
}

function wireImportRange(dialog, days, getSelectedDate) {
  const mode = dialog.querySelector('[data-outlook-fetch-mode]');
  const dates = dialog.querySelector('[data-outlook-date-range]');
  const start = dialog.querySelector('[data-outlook-start]');
  const end = dialog.querySelector('[data-outlook-end]');
  function syncMode() {
    days.disabled = mode.value === 'range';
    dates.hidden = !days.disabled;
  }
  function preset(kind) {
    const range = rangePreset(kind, getSelectedDate?.() ?? new Date());
    start.value = range.startDate;
    end.value = range.endDate;
  }
  mode.addEventListener('change', syncMode);
  for (const node of dialog.querySelectorAll('[data-outlook-preset]')) {
    node.addEventListener('click', () => preset(node.dataset.outlookPreset));
  }
  syncMode();
  preset('week');
  return () => ({ mode: mode.value, startDate: start.value, endDate: end.value });
}

function refreshJobs() {
  document.dispatchEvent(new Event('tcplus:refresh-outlook-jobs'));
}

async function refreshImportedTasks(Store) {
  try {
    // A published task snapshot already asks the Outlook monitor to refresh.
    if (!await Store.refreshTasks({ afterChange: true })) refreshJobs();
  } catch (error) {
    requestDataRefresh({ tasks: true, jobs: true });
    throw error;
  }
}

async function importOutlookEvents(Store, range, settings, signal) {
  const { mode, startDate, endDate } = range;
  if (mode === 'range' && (!startDate || !endDate || endDate < startDate)) {
    throw new Error(translate('outlook.invalidRange'));
  }
  const saved = Store.getSettings();
  if (Object.keys(settings).some(key => settings[key] !== saved[key])) await Store.updateSettings(settings);
  const response = await fetch('/api/outlook/fetch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(range), signal,
  });
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(data.error || translate('outlook.failed'));
  // 通知を受け取れる場合は、手動取得の応答から同じ予定を再読込しない。
  if (data.dataChangeNotified !== true || !nativeChangesConnected) await refreshImportedTasks(Store);
  return data;
}

function importSummary(data) {
  let text = translate('outlook.result', {
    added: data.added ?? 0, updated: data.updated ?? 0, deleted: data.deleted ?? 0, skipped: data.skipped ?? 0,
  });
  if (Number(data.conflicts) > 0) text += ' ' + translate('outlook.conflicts', { count: data.conflicts });
  if (Array.isArray(data.warnings) && data.warnings.length) text += '\n' + data.warnings.join(' / ');
  return text;
}

export function wireOutlookSync(dialog, Store, { getTagMgrMonth, getSelectedDate } = {}) {
  const find = selector => dialog.querySelector(selector);
  const field = name => find(`[name="${name}"]`);
  const button = find('[data-sync-outlook-btn]'), status = find('[data-outlook-sync-status]');
  const legacyReview = wireLegacySourceReview(dialog, Store, status);
  const days = field('outlookDays'), tag = find('[data-outlook-tag-select]'), calendar = field('outlookCalendarName');
  const readRange = wireImportRange(dialog, days, getSelectedDate);
  const autoSync = field('outlookAutoSync'), interval = field('outlookAutoSyncIntervalMin');
  const writeEnabled = field('outlookWriteEnabled'), writeDefault = field('outlookWriteDefault');
  const writeCalendar = field('outlookWriteCalendarName');
  const syncInterval = () => { interval.disabled = !autoSync.checked; };
  autoSync.addEventListener('change', syncInterval);

  const updateTagOptions = current => {
    const tags = getDialogTagsForMonth(Store, getTagMgrMonth(), current);
    tag.replaceChildren(tag.options[0], ...tags.map(row => new Option(row.name, row.id)));
    tag.value = current;
    if (tag.selectedIndex < 0) tag.value = '';
  };
  const refreshTagOptions = () => { if (dialog.open) updateTagOptions(tag.value); };
  Store.subscribe('tags', refreshTagOptions);

  // 手動取得では取得元・タグ・日数だけを保存する。自動同期と登録は設定保存時のみ。
  const readImportSettings = () => ({
    outlookSyncCalendarName: calendar.value.trim() || 'Calendar',
    outlookSyncTagId: tag.value,
    outlookSyncDaysAhead: Math.max(1, Math.min(Math.trunc(Number(days.value)) || 90, 365)),
  });

  // An explicit import belongs to the running app, even if the user closes settings.
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    legacyReview.update({});
    const controller = new AbortController();
    button.disabled = true;
    status.textContent = translate('outlook.loading');
    status.className = 'settingsOutlookStatus';
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
      const data = await importOutlookEvents(Store, readRange(), readImportSettings(), controller.signal);
      status.textContent = importSummary(data);
      legacyReview.update(data);
      const needsReview = data.conflicts || data.warnings?.length || data.legacyCandidates?.length;
      status.className = 'settingsOutlookStatus ' + (needsReview ? 'error' : 'success');
    } catch (error) {
      status.textContent = error.name === 'AbortError' ? translate('outlook.timeout') : String(error.message ?? error);
      status.className = 'settingsOutlookStatus error';
    } finally {
      clearTimeout(timeout);
      button.disabled = false;
    }
  });

  return {
    activate() {
      refreshJobs();
      void loadOutlookCalendars(dialog);
    },
    refreshTagOptions,
    readSettings() {
      return {
        outlookAutoSync: autoSync.checked,
        outlookWriteEnabled: writeEnabled.checked,
        outlookWriteDefault: writeDefault.checked,
        ...readImportSettings(),
        outlookWriteCalendarName: writeCalendar.value || 'Calendar',
        outlookAutoSyncIntervalMin: Number(interval.value) || 10,
      };
    },
    populate(settings) {
      autoSync.checked = Boolean(settings.outlookAutoSync);
      interval.value = String(settings.outlookAutoSyncIntervalMin || 10);
      syncInterval();
      writeEnabled.checked = settings.outlookWriteEnabled === true;
      writeDefault.checked = settings.outlookWriteDefault === true;
      writeCalendar.value = settings.outlookWriteCalendarName || 'Calendar';
      find('.outlookWriteSettings').open = false;
      calendar.value = settings.outlookSyncCalendarName || 'Calendar';
      days.value = String(settings.outlookSyncDaysAhead || 90);
      updateTagOptions(settings.outlookSyncTagId);
      populateOutlookCalendars(dialog);
    },
  };
}
