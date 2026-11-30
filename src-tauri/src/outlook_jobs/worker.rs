use crate::api::AppState;
use rusqlite::Connection;
use std::{sync::Mutex, time::Duration};
use tokio::sync::watch;

const EXTERNAL_WRITE_CHECK: Duration = Duration::from_secs(60);
const ERROR_RETRY: Duration = Duration::from_secs(2);

struct QueueChanges {
    local_commits: watch::Receiver<()>,
    external_version: i64,
}

impl QueueChanges {
    fn subscribe(conn: &Connection) -> rusqlite::Result<Self> {
        let external_version = data_version(conn)?;
        let (notify, local_commits) = watch::channel(());
        // All application writes, including trigger-generated jobs and restores, share this
        // connection. The worker acquires its mutex after the writer finishes committing.
        conn.commit_hook(Some(move || {
            notify.send_replace(());
            false
        }))?;
        Ok(Self {
            local_commits,
            external_version,
        })
    }

    async fn wait(&mut self, conn: &Mutex<Connection>, interval: Duration) -> Result<(), String> {
        loop {
            if let Ok(committed) =
                tokio::time::timeout(interval, self.local_commits.changed()).await
            {
                return committed.map_err(|e| e.to_string());
            }
            // SQLite's data_version changes only for commits made on another connection.
            let db = conn.lock().map_err(|_| "Database lock failed")?;
            let version = data_version(&db).map_err(|e| e.to_string())?;
            if version != self.external_version {
                self.external_version = version;
                return Ok(());
            }
        }
    }
}

fn data_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.pragma_query_value(None, "data_version", |row| row.get(0))
}

async fn process_until_error(state: &AppState) -> Result<(), String> {
    let mut changes = {
        let db = state.conn.lock().map_err(|_| "Database lock failed")?;
        QueueChanges::subscribe(&db).map_err(|e| e.to_string())?
    };
    loop {
        // Acknowledge earlier commits before checking the queue. A write racing with an
        // empty check stays observable, even when it precedes the call to wait().
        changes.local_commits.borrow_and_update();
        if !super::process_one(state).await? {
            changes.wait(&state.conn, EXTERNAL_WRITE_CHECK).await?;
        }
    }
}

pub async fn run(state: AppState) {
    loop {
        if let Err(error) = process_until_error(&state).await {
            eprintln!("[Outlook outbound] {error}");
            tokio::time::sleep(ERROR_RETRY).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_queue_waits_through_reads_and_rollbacks_then_observes_a_prior_commit() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE jobs(id INTEGER)").unwrap();
        let mut changes = QueueChanges::subscribe(&db).unwrap();
        let db = Mutex::new(db);

        db.lock()
            .unwrap()
            .execute_batch("BEGIN; INSERT INTO jobs VALUES(1); ROLLBACK; SELECT * FROM jobs;")
            .unwrap();
        let idle = changes.wait(&db, Duration::from_millis(2));
        assert!(
            tokio::time::timeout(Duration::from_millis(30), idle)
                .await
                .is_err()
        );

        db.lock()
            .unwrap()
            .execute("INSERT INTO jobs VALUES(2)", [])
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(1),
            changes.wait(&db, EXTERNAL_WRITE_CHECK),
        )
        .await
        .unwrap()
        .unwrap();
    }

    #[tokio::test]
    async fn external_write_wakes_the_worker_only_after_commit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE jobs(id INTEGER)")
            .unwrap();
        let mut changes = QueueChanges::subscribe(&db).unwrap();
        let db = Mutex::new(db);
        let writer = Connection::open(path).unwrap();

        writer
            .execute_batch("BEGIN; INSERT INTO jobs VALUES(1);")
            .unwrap();
        let interval = Duration::from_millis(2);
        assert!(
            tokio::time::timeout(Duration::from_millis(30), changes.wait(&db, interval))
                .await
                .is_err()
        );
        writer.execute_batch("COMMIT").unwrap();
        tokio::time::timeout(Duration::from_secs(1), changes.wait(&db, interval))
            .await
            .unwrap()
            .unwrap();
    }
}
