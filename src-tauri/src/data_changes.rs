//! Observe committed changes on the shared connection and reconcile other SQLite writers.
use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;
use std::{
    future::Future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::watch;

const EXTERNAL_WRITE_CHECK: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Changes {
    pub tasks: bool,
    pub jobs: bool,
    pub settings: bool,
}

#[derive(Clone, Copy)]
struct Revisions {
    tasks: i64,
    jobs: i64,
    settings: i64,
}

impl Revisions {
    fn read(db: &Connection) -> rusqlite::Result<Self> {
        db.prepare_cached("SELECT revision, jobs, settings FROM task_revision WHERE id=1")?
            .query_row([], |row| {
                Ok(Self {
                    tasks: row.get(0)?,
                    jobs: row.get(1)?,
                    settings: row.get(2)?,
                })
            })
    }

    fn external(db: &Connection) -> rusqlite::Result<Self> {
        db.prepare_cached(
            "SELECT revision-local.tasks, r.jobs-local.jobs, r.settings-local.settings
             FROM main.task_revision r, temp.local_changes local WHERE r.id=1 AND local.id=1",
        )?
        .query_row([], |row| {
            Ok(Self {
                tasks: row.get(0)?,
                jobs: row.get(1)?,
                settings: row.get(2)?,
            })
        })
    }

    fn since(self, earlier: Self) -> Changes {
        Changes {
            tasks: self.tasks != earlier.tasks,
            jobs: self.jobs != earlier.jobs,
            settings: self.settings != earlier.settings,
        }
    }
}

#[derive(Clone, Default)]
pub struct Notifier(Option<Arc<dyn Fn(Changes) + Send + Sync>>);

impl Notifier {
    pub fn new(send: impl Fn(Changes) + Send + Sync + 'static) -> Self {
        Self(Some(Arc::new(send)))
    }

    pub fn is_connected(&self) -> bool {
        self.0.is_some()
    }

    pub fn send(&self, changes: Changes) {
        if changes != Changes::default()
            && let Some(send) = &self.0
        {
            send(changes);
        }
    }

    // The caller holds the database mutex. Read the revisions after its writes have
    // committed, including any durable partial result if a later statement failed.
    pub fn record<T>(&self, db: &Connection, write: impl FnOnce() -> T) -> T {
        if self.0.is_none() {
            return write();
        }
        let before = Revisions::read(db);
        let result = write();
        match before.and_then(|before| Revisions::read(db).map(|after| after.since(before))) {
            Ok(changes) => self.send(changes),
            Err(error) => eprintln!("[data-changed] {error}"),
        }
        result
    }
}

pub fn import_interval(settings: &Value) -> Option<Duration> {
    if settings.get("outlookAutoSync").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let minutes = settings
        .get("outlookAutoSyncIntervalMin")
        .and_then(Value::as_f64)
        .unwrap_or(10.0)
        .max(1.0) as u64;
    Some(Duration::from_secs(minutes.saturating_mul(60)))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct ImportSchedule {
    interval: Duration,
    activation: i64,
}

pub fn import_generation(db: &Connection) -> rusqlite::Result<i64> {
    db.prepare_cached("SELECT import_generation FROM task_revision WHERE id=1")?
        .query_row([], |row| row.get(0))
}

pub fn capture_import_settings(
    db: &Connection,
    automatic: bool,
) -> rusqlite::Result<(Value, Option<i64>)> {
    let tx = db.unchecked_transaction()?;
    let settings = crate::repositories::settings_get(&tx)?.unwrap_or(Value::Null);
    let generation = automatic.then(|| import_generation(&tx)).transpose()?;
    tx.commit()?;
    Ok((settings, generation))
}

fn outlook_settings(db: &Connection) -> rusqlite::Result<(bool, Option<ImportSchedule>)> {
    let settings = crate::repositories::settings_get(db)?.unwrap_or(Value::Null);
    Ok((
        settings.get("outlookWriteEnabled").and_then(Value::as_bool) == Some(true),
        import_interval(&settings)
            .map(|interval| {
                db.prepare_cached("SELECT import_activation FROM task_revision WHERE id=1")?
                    .query_row([], |row| {
                        Ok(ImportSchedule {
                            interval,
                            activation: row.get(0)?,
                        })
                    })
            })
            .transpose()?,
    ))
}

fn external_version(db: &Connection) -> rusqlite::Result<i64> {
    db.pragma_query_value(None, "data_version", |row| row.get(0))
}

pub struct Monitor {
    local: watch::Receiver<()>,
    revisions: Revisions,
    external_revisions: Revisions,
    queue_enabled: Arc<AtomicBool>,
    external_version: i64,
    writes: watch::Sender<bool>,
    imports: watch::Sender<Option<ImportSchedule>>,
}

impl Monitor {
    pub fn subscribe(
        db: &Connection,
    ) -> rusqlite::Result<(
        Self,
        watch::Receiver<bool>,
        watch::Receiver<Option<ImportSchedule>>,
    )> {
        // Subtract this connection's writes when an outside writer commits in the
        // same observation window. A TEMP trigger also follows savepoint rollbacks.
        db.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS local_changes(
                 id INTEGER PRIMARY KEY, tasks INTEGER, jobs INTEGER, settings INTEGER
             );
             INSERT OR IGNORE INTO local_changes VALUES(1,0,0,0);
             CREATE TEMP TRIGGER IF NOT EXISTS count_local_changes AFTER UPDATE ON main.task_revision BEGIN
                 UPDATE local_changes SET tasks=tasks+(NEW.revision-OLD.revision),
                     jobs=jobs+(NEW.jobs-OLD.jobs), settings=settings+(NEW.settings-OLD.settings) WHERE id=1;
             END;",
        )?;
        let tx = db.unchecked_transaction()?;
        let revisions = Revisions::read(&tx)?;
        let external_revisions = Revisions::external(&tx)?;
        let external_version = external_version(&tx)?;
        let (outbound, interval) = outlook_settings(&tx)?;
        tx.commit()?;

        let queue_enabled = Arc::new(AtomicBool::new(outbound));
        let watch_queue = queue_enabled.clone();
        let (committed, local) = watch::channel(());
        let dirty = Arc::new(AtomicBool::new(false));
        let changed = dirty.clone();
        db.update_hook(Some(move |_, _: &str, table: &str, _| {
            if table == "settings"
                || (table == "task_revision" && watch_queue.load(Ordering::Relaxed))
            {
                changed.store(true, Ordering::Relaxed);
            }
        }))?;
        let rolled_back = dirty.clone();
        db.rollback_hook(Some(move || rolled_back.store(false, Ordering::Relaxed)))?;
        db.commit_hook(Some(move || {
            if dirty.swap(false, Ordering::Relaxed) {
                committed.send_replace(());
            }
            false
        }))?;

        let (writes, queue) = watch::channel(outbound);
        let (imports, schedule) = watch::channel(interval);
        Ok((
            Self {
                local,
                revisions,
                external_revisions,
                external_version,
                queue_enabled,
                writes,
                imports,
            },
            queue,
            schedule,
        ))
    }

    fn refresh(&mut self, db: &Connection, notify: &Notifier) -> rusqlite::Result<()> {
        // The revision and data_version must describe the same database snapshot.
        // A concurrent external writer remains visible on the next pass.
        let tx = db.unchecked_transaction()?;
        let revisions = Revisions::read(&tx)?;
        let external_version = external_version(&tx)?;
        let changes = revisions.since(self.revisions);
        let outside = (external_version != self.external_version)
            .then(|| Revisions::external(&tx))
            .transpose()?;
        let config = changes
            .settings
            .then(|| outlook_settings(&tx))
            .transpose()?;
        tx.commit()?;
        let was_enabled = *self.writes.borrow();
        let mut enabled = was_enabled;
        if let Some((outbound, interval)) = config {
            enabled = outbound;
            self.queue_enabled.store(enabled, Ordering::Relaxed);
            self.imports.send_if_modified(|current| {
                if *current == interval {
                    return false;
                }
                *current = interval;
                true
            });
        }
        // Job authorization depends on the master switch and series membership.
        if enabled != was_enabled || (enabled && (changes.tasks || changes.jobs)) {
            self.writes.send_replace(enabled);
        }
        if let Some(outside) = outside {
            let mut external_changes = outside.since(self.external_revisions);
            external_changes.jobs |= external_changes.settings && enabled != was_enabled;
            notify.send(external_changes);
            self.external_revisions = outside;
        }
        self.revisions = revisions;
        self.external_version = external_version;
        Ok(())
    }

    pub async fn run(mut self, db: Arc<Mutex<Connection>>, notify: Notifier) {
        let mut ticks = tokio::time::interval_at(
            tokio::time::Instant::now() + EXTERNAL_WRITE_CHECK,
            EXTERNAL_WRITE_CHECK,
        );
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut retry = false;
        loop {
            let local = tokio::select! {
                changed = self.local.changed() => {
                    if changed.is_err() { return; }
                    true
                }
                _ = ticks.tick() => false,
            };
            let result = (|| {
                let db = db.lock().map_err(|_| "Database lock failed".to_owned())?;
                if local
                    || retry
                    || external_version(&db).map_err(|e| e.to_string())? != self.external_version
                {
                    self.refresh(&db, &notify).map_err(|e| e.to_string())?;
                }
                Ok::<(), String>(())
            })();
            retry = result.is_err();
            if let Err(error) = result {
                eprintln!("[database changes] {error}");
            }
        }
    }
}

pub async fn run_imports<F, Fut>(
    mut schedule: watch::Receiver<Option<ImportSchedule>>,
    mut fetch: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = ()>,
{
    let mut last_activation = None;
    loop {
        let interval = *schedule.borrow_and_update();
        match interval {
            None => last_activation = None,
            Some(config) if last_activation != Some(config.activation) => {
                last_activation = Some(config.activation);
                fetch().await;
                continue;
            }
            Some(config) => {
                tokio::select! {
                    biased;
                    changed = schedule.changed() => {
                        if changed.is_err() { return; }
                    }
                    _ = tokio::time::sleep(config.interval) => fetch().await,
                }
                continue;
            }
        }
        if schedule.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn migrate_at(path: &std::path::Path) -> Connection {
        let db = crate::db::open_database(path).unwrap();
        crate::db::migrate(&db, "2026-11").unwrap();
        db
    }

    #[tokio::test(start_paused = true)]
    async fn disabled_work_waits_for_configuration_and_rearms_the_current_interval() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Mutex::new(migrate_at(&dir.path().join("tasks.db"))));
        let (monitor, mut queue, imports) = Monitor::subscribe(&db.lock().unwrap()).unwrap();
        let watch = tokio::spawn(monitor.run(db.clone(), Default::default()));
        let imports_run = Arc::new(AtomicUsize::new(0));
        let calls = imports_run.clone();
        let importer = tokio::spawn(run_imports(imports, move || {
            calls.fetch_add(1, Ordering::SeqCst);
            std::future::ready(())
        }));
        let settings_reads = Arc::new(AtomicUsize::new(0));
        let reads = settings_reads.clone();
        db.lock()
            .unwrap()
            .authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(
                    ctx.action,
                    AuthAction::Read {
                        table_name: "settings" | "outlook_jobs",
                        ..
                    }
                ) {
                    reads.fetch_add(1, Ordering::SeqCst);
                }
                Authorization::Allow
            }))
            .unwrap();

        tokio::task::yield_now().await;
        db.lock()
            .unwrap()
            .execute(
                "INSERT INTO weather_cache VALUES('x','2026-11-01','{}')",
                [],
            )
            .unwrap();
        for _ in 0..3 {
            tokio::time::advance(Duration::from_secs(60)).await;
            tokio::task::yield_now().await;
        }
        assert_eq!(settings_reads.load(Ordering::SeqCst), 0);
        assert_eq!(imports_run.load(Ordering::SeqCst), 0);
        assert!(!queue.has_changed().unwrap());

        let settings = |enabled, minutes, write| {
            crate::repositories::settings_set(
                &db.lock().unwrap(),
                &serde_json::json!({
                    "outlookAutoSync": enabled, "outlookAutoSyncIntervalMin": minutes,
                    "outlookWriteEnabled": write,
                }),
            )
            .unwrap();
        };
        settings(true, 60, false);
        tokio::task::yield_now().await;
        assert_eq!(imports_run.load(Ordering::SeqCst), 1);
        assert!(!queue.has_changed().unwrap());
        settings(true, 5, false);
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(299)).await;
        tokio::task::yield_now().await;
        assert_eq!(imports_run.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(imports_run.load(Ordering::SeqCst), 2);
        // The manual dialog saves its source before POST /outlook/fetch. Keep the
        // regular timer when the source alone changes to avoid a second COM fetch.
        crate::repositories::settings_set(&db.lock().unwrap(), &serde_json::json!({
            "outlookAutoSync":true, "outlookAutoSyncIntervalMin":5, "outlookSyncCalendarName":"Other"
        })).unwrap();
        tokio::task::yield_now().await;
        assert_eq!(imports_run.load(Ordering::SeqCst), 2);

        // Both commits can reach SQLite before the watcher gets CPU time.
        settings(false, 5, false);
        settings(true, 5, false);
        tokio::task::yield_now().await;
        assert_eq!(imports_run.load(Ordering::SeqCst), 3);

        settings(false, 5, true);
        tokio::task::yield_now().await;
        assert!(*queue.borrow_and_update());
        tokio::time::advance(Duration::from_secs(3600)).await;
        tokio::task::yield_now().await;
        assert_eq!(imports_run.load(Ordering::SeqCst), 3);
        importer.abort();
        watch.abort();
    }

    #[test]
    fn external_changes_and_rolled_back_transactions_do_not_get_mixed_with_local_edits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.db");
        let db = migrate_at(&path);
        let writer = Connection::open(path).unwrap();
        let (mut monitor, _, _) = Monitor::subscribe(&db).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let log = events.clone();
        let notify = Notifier::new(move |change| log.lock().unwrap().push(change));
        let add_task =
            "INSERT INTO tasks(id, date, created_at, updated_at) VALUES('x','2026-11-01','x','x')";
        writer.execute_batch("BEGIN").unwrap();
        writer.execute(add_task, []).unwrap();
        monitor.refresh(&db, &notify).unwrap();
        writer.execute_batch("ROLLBACK").unwrap();
        writer
            .execute(
                "INSERT INTO weather_cache VALUES('x','2026-11-01','{}')",
                [],
            )
            .unwrap();
        monitor.refresh(&db, &notify).unwrap();
        assert!(events.lock().unwrap().is_empty());
        writer.execute(add_task, []).unwrap();
        monitor.refresh(&db, &notify).unwrap();
        assert_eq!(
            *events.lock().unwrap(),
            [Changes {
                tasks: true,
                ..Default::default()
            }]
        );
        // An unrelated external commit and a local UI edit may land before one check.
        db.execute("DELETE FROM tasks", []).unwrap();
        writer.execute("DELETE FROM weather_cache", []).unwrap();
        monitor.refresh(&db, &notify).unwrap();
        assert_eq!(events.lock().unwrap().len(), 1);
        writer
            .execute(
                "INSERT INTO outlook_jobs(task_id,operation,payload) VALUES('x','delete','{}')",
                [],
            )
            .unwrap();
        monitor.refresh(&db, &notify).unwrap();
        assert_eq!(
            events.lock().unwrap()[1],
            Changes {
                jobs: true,
                ..Default::default()
            }
        );
        writer
            .execute(
                "UPDATE outlook_jobs SET task_id='new-id' WHERE task_id='x'",
                [],
            )
            .unwrap();
        monitor.refresh(&db, &notify).unwrap();
        assert_eq!(events.lock().unwrap().len(), 3);
    }

    #[test]
    fn completed_background_writes_only_publish_changed_data() {
        let dir = tempfile::tempdir().unwrap();
        let db = migrate_at(&dir.path().join("tasks.db"));
        let events = Arc::new(Mutex::new(Vec::new()));
        let log = events.clone();
        let notify = Notifier::new(move |change| log.lock().unwrap().push(change));
        notify.record(&db, || {
            db.execute_batch("BEGIN; INSERT INTO outlook_jobs(task_id,operation,payload) VALUES('x','delete','{}'); ROLLBACK").unwrap()
        });
        assert!(events.lock().unwrap().is_empty());
        notify.record(&db, || {
            db.execute(
                "INSERT INTO outlook_jobs(task_id,operation,payload) VALUES('x','delete','{}')",
                [],
            )
            .unwrap()
        });
        notify.record(&db, || {
            db.execute("UPDATE outlook_jobs SET status=status", [])
                .unwrap()
        });
        assert_eq!(
            *events.lock().unwrap(),
            [Changes {
                jobs: true,
                ..Default::default()
            }]
        );
    }
}
