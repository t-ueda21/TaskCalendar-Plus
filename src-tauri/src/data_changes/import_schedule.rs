//! Schedule automatic Outlook imports and identify the settings used by an in-flight import.
use rusqlite::Connection;
use serde_json::Value;
use std::{future::Future, time::Duration};
use tokio::sync::watch;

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

impl ImportSchedule {
    pub(super) fn from_settings(
        db: &Connection,
        settings: &Value,
    ) -> rusqlite::Result<Option<Self>> {
        let Some(interval) = import_interval(settings) else {
            return Ok(None);
        };
        let activation = db
            .prepare_cached("SELECT import_activation FROM task_revision WHERE id=1")?
            .query_row([], |row| row.get(0))?;
        Ok(Some(Self {
            interval,
            activation,
        }))
    }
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

pub async fn run_imports<F, Fut>(
    mut schedule: watch::Receiver<Option<ImportSchedule>>,
    mut fetch: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = ()>,
{
    let mut last_activation = None;
    loop {
        let current = *schedule.borrow_and_update();
        match current {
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
