export let nativeChangesConnected = false;

// The caller applies the saved state. Other clients receive the normal native notification.
export const LOCAL_UPDATE_HEADERS = Object.freeze({ 'X-TCPlus-Local-Update': '1' });
const RECONCILE_EVENT = 'tcplus:reconcile-data';

export function requestDataRefresh(detail) {
  globalThis.document?.dispatchEvent?.(new CustomEvent(RECONCILE_EVENT, { detail }));
}

// Subscribe before loading the initial snapshot. Deliver buffered changes once the views are ready.
export async function listenForDataChanges(store) {
  const events = window.__TAURI__?.event;
  const domains = ['settings', 'tasks', 'jobs'];
  let pending = new Set();
  let ready = false;
  let unlisten;
  let busy = false;
  let retryTimer;
  let retryDelay = 1000;

  function canFlush() {
    return ready && !document.hidden && !busy && !retryTimer && pending.size > 0;
  }

  function schedule() {
    if (canFlush()) queueMicrotask(flush);
  }

  function holdOutlookStatus(value) {
    document.dispatchEvent(new CustomEvent('tcplus:outlook-settings-pending', { detail: value }));
  }

  function receive(payload) {
    for (const key of domains) if (payload?.[key] === true) pending.add(key);
    if (payload?.settings === true) holdOutlookStatus(true);
    schedule();
  }

  async function subscribe() {
    if (!events || unlisten) return;
    unlisten = await events.listen('tcplus:data-changed', ({ payload }) => receive(payload));
    nativeChangesConnected = true;
  }

  async function flush() {
    if (!canFlush()) return;
    busy = true;
    const batch = pending;
    pending = new Set();
    try {
      await subscribe();
      if (batch.has('settings')) {
        await store.refreshSettings({ nativeChange: true });
        batch.delete('settings');
        if (!pending.has('settings')) {
          holdOutlookStatus(false);
          batch.add('jobs'); // Restore any progress check suspended while the master switch was unknown.
        }
      }
      let published = false;
      try {
        if (batch.has('tasks')) {
          published = await store.refreshTasks({ afterChange: true });
          batch.delete('tasks');
        }
      } finally {
        // A published task snapshot also refreshes the Outlook monitor.
        if (batch.delete('jobs') && !published) {
          document.dispatchEvent(new Event('tcplus:outlook-status-changed'));
        }
      }
      retryDelay = 1000;
    } catch (error) {
      console.warn('[native changes]', error);
      for (const key of batch) pending.add(key);
      retryTimer = setTimeout(() => { retryTimer = undefined; schedule(); }, retryDelay);
      retryDelay = Math.min(60_000, retryDelay * 2);
    } finally {
      busy = false;
      schedule();
    }
  }

  try {
    await subscribe();
  } catch (error) {
    console.warn('[native changes] Unable to subscribe', error);
    // Recover changes missed before the subscription can be established.
    pending = new Set(domains);
  }
  return () => {
    ready = true;
    document.addEventListener(RECONCILE_EVENT, event => receive(event.detail));
    function resume() {
      if (document.hidden) return;
      if (!events) pending.add('tasks');
      pending.add('jobs');
      schedule();
    }
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pagehide', async ({ persisted }) => {
      if (persisted) return;
      ready = false;
      nativeChangesConnected = false;
      clearTimeout(retryTimer);
      try { await unlisten?.(); } catch (error) { console.warn('[native changes] Closing subscription', error); }
    });
    if (pending.has('settings')) holdOutlookStatus(true);
    pending.add('jobs');
    schedule();
  };
}
