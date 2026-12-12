import { formatDateKey } from './ui-utils.js';
import { t as translate } from './i18n.js';
import { wireLegacySourceReview } from './outlook-legacy-source.js';
import { nativeChangesConnected, requestDataRefresh } from './native-changes.js';

export function rangePreset(kind, selected = new Date(), now = new Date()) {
  const date = kind === 'view' ? new Date(selected) : new Date(now);
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  let end;
  if (kind === 'month') { start.setDate(1); end = new Date(start.getFullYear(), start.getMonth() + 1, 0); }
  else { start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); end = new Date(start); end.setDate(start.getDate() + 6); }
  return { startDate: formatDateKey(start), endDate: formatDateKey(end) };
}

async function refreshImportedTasks(Store) {
  try {
    // A published task snapshot already asks the Outlook monitor to refresh.
    if (!await Store.refreshTasks({ afterChange: true })) {
      document.dispatchEvent(new Event('tcplus:refresh-outlook-jobs'));
    }
  } catch (error) {
    requestDataRefresh({ tasks: true, jobs: true });
    throw error;
  }
}

export function wireOutlookSync(dialog, Store, { getTagMgrMonth, getSelectedDate } = {}) {
  const find = selector => dialog.querySelector(selector);
  const button = find('[data-sync-outlook-btn]'), status = find('[data-outlook-sync-status]');
  const legacyReview = wireLegacySourceReview(dialog, Store, status);
  const mode = find('[data-outlook-fetch-mode]'), start = find('[data-outlook-start]'), end = find('[data-outlook-end]');
  const days = find('[name="outlookDays"]'), tag = find('[data-outlook-tag-select]'), calendar = find('[name="outlookCalendarName"]');
  const syncMode = () => { find('[data-outlook-date-range]').hidden = mode.value !== 'range'; days.disabled = mode.value === 'range'; };
  mode.addEventListener('change', syncMode); syncMode();
  const preset = kind => { const range = rangePreset(kind, getSelectedDate?.() ?? new Date()); start.value = range.startDate; end.value = range.endDate; };
  preset('week');
  dialog.querySelectorAll('[data-outlook-preset]').forEach(node => node.addEventListener('click', () => preset(node.dataset.outlookPreset)));
  const updateTagOptions = current => {
    tag.querySelectorAll('option').forEach(option => { if (option.value) option.remove(); });
    const tags = Store.getTagsForMonth(getTagMgrMonth());
    // The import tag can belong to a different month than the currently displayed one.
    if (current && !tags.some(row => row.id === current)) {
      const selected = Store.getAllTags().find(row => row.id === current);
      if (selected) tags.push(selected);
    }
    for (const row of tags) tag.add(new Option(row.name, row.id));
    tag.value = current;
    if (tag.selectedIndex < 0) tag.value = '';
  };
  const refreshTagOptions = () => { if (dialog.open) updateTagOptions(tag.value); };
  dialog.__refreshOutlookTagOptions = refreshTagOptions;
  Store.subscribe('tags', refreshTagOptions);
  const readSettings = () => ({
    outlookSyncCalendarName: calendar.value.trim() || 'Calendar',
    outlookSyncTagId: tag.value,
    outlookSyncDaysAhead: Math.max(1, Math.min(Math.trunc(Number(days.value)) || 90, 365)),
  });

  // An explicit import belongs to the running app, even if the user closes settings.
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    legacyReview.update({});
    const controller = new AbortController();
    button.disabled = true; status.textContent = translate('outlook.loading'); status.className = 'settingsOutlookStatus';
    const timeout = setTimeout(() => controller.abort(), 60000);
    try {
      if (mode.value === 'range' && (!start.value || !end.value || end.value < start.value)) throw new Error(translate('outlook.invalidRange'));
      const range = { mode: mode.value, startDate: start.value, endDate: end.value };
      const settings = readSettings();
      const saved = Store.getSettings();
      if (Object.keys(settings).some(key => settings[key] !== saved[key])) await Store.updateSettings(settings);
      const response = await fetch('/api/outlook/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(range), signal: controller.signal });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || translate('outlook.failed'));
      if (data.dataChangeNotified !== true || !nativeChangesConnected) {
        await refreshImportedTasks(Store);
      }
      status.textContent = translate('outlook.result', { added: data.added ?? 0, updated: data.updated ?? 0, deleted: data.deleted ?? 0, skipped: data.skipped ?? 0 });
      if (Number(data.conflicts) > 0) status.textContent += ' ' + translate('outlook.conflicts', { count: data.conflicts });
      if (Array.isArray(data.warnings) && data.warnings.length) status.textContent += '\n' + data.warnings.join(' / ');
      legacyReview.update(data);
      status.className = 'settingsOutlookStatus ' + (data.conflicts || data.warnings?.length || data.legacyCandidates?.length ? 'error' : 'success');
    } catch (error) {
      status.textContent = error.name === 'AbortError' ? translate('outlook.timeout') : String(error.message ?? error);
      status.className = 'settingsOutlookStatus error';
    } finally {
      clearTimeout(timeout);
      button.disabled = false;
    }
  });

  return {
    readSettings,
    populate(settings) {
      find('.outlookWriteSettings').open = false;
      calendar.value = settings.outlookSyncCalendarName || 'Calendar';
      days.value = String(settings.outlookSyncDaysAhead || 90);
      updateTagOptions(settings.outlookSyncTagId);
    },
  };
}
