import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const historySize = 2000;
export const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Clone the isolated previous-version upgrade seed, including committed WAL
// content, into a standalone DB. Both versions receive fresh byte-identical copies.
export function createFixture(sourceProfile, file) {
  assert.ok(!fs.existsSync(file));
  const old = new DatabaseSync(path.join(sourceProfile, 'tasks.db'), { readOnly: true });
  try { old.prepare('VACUUM INTO ?').run(file); } finally { old.close(); }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outlook_jobs').get().n, 0);
    const settings = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='main'").get().value);
    Object.assign(settings, {
      outlookAutoSync: false, outlookWriteEnabled: false, outlookWriteDefault: false,
      aiProvider: 'none', aiCliEnabled: false, checkUpdatesOnStartup: false,
      trayEnabled: false, startMinimizedToTray: false, urlAutoOpenEnabled: false,
    });
    db.exec('BEGIN');
    db.prepare("UPDATE settings SET value=? WHERE key='main'").run(JSON.stringify(settings));
    const link = db.prepare('INSERT INTO outlook_links(task_id,calendar_name,external_key,sync_enabled,incoming_enabled,deleted_by_app) VALUES(?,?,?,0,0,1)');
    const job = db.prepare("INSERT INTO outlook_jobs(task_id,operation,payload,status) VALUES(?,'delete',?,'done')");
    for (let i = 0; i < historySize; i++) {
      const id = 'synthetic-completed-' + String(i).padStart(5, '0');
      link.run(id, 'Synthetic local calendar', id);
      job.run(id, JSON.stringify({ task_id: id, title: 'Synthetic archived appointment ' + i, date: '2025-02-10', memo: '', is_all_day: true }));
    }
    db.exec('COMMIT');
    assert.deepEqual(Object.fromEntries(db.prepare('SELECT display_status AS state, COUNT(*) AS n FROM outlook_job_status GROUP BY display_status').all().map(row => [row.state, row.n])), { done: historySize });
  } finally { db.close(); }
}
