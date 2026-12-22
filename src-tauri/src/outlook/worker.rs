//! One COM apartment per operation. Never move an Outlook object across threads.
use std::{future::Future, time::Duration};
use tokio::sync::{Mutex, Semaphore, oneshot, watch};

// Hold this across capture, read and commit. A write holds it until COM returns,
// even if the caller goes away. Only read-only requests can be abandoned.
pub(crate) static MAILBOX: Mutex<()> = Mutex::const_new(());
pub(crate) type Progress = watch::Sender<&'static str>;

pub(crate) async fn run_import<T, F: Future<Output = T>>(
    mailbox: &Mutex<()>,
    job: impl FnOnce(Progress) -> F,
) -> Result<T, &'static str> {
    let (progress, stage) = watch::channel("outlook.timeoutWaiting");
    // Leave time to deliver the actual failure before the renderer stops waiting.
    tokio::time::timeout(Duration::from_secs(55), async {
        let _guard = mailbox.lock().await;
        job(progress).await
    })
    .await
    .map_err(|_| *stage.borrow())
}

async fn on_sta<T: Send + 'static>(
    guard: impl Send + 'static,
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (reply, result) = oneshot::channel();
    std::thread::Builder::new()
        .name("outlook-com".into())
        .spawn(move || {
            let outcome = super::with_com(job);
            drop(guard);
            let _ = reply.send(outcome);
        })
        .map_err(|error| error.to_string())?;
    result.await.map_err(|_| "Outlook worker stopped")?
}

pub(super) async fn write<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    on_sta(MAILBOX.lock().await, job).await
}

pub(super) async fn read<T: Send + 'static>(
    slots: &'static Semaphore,
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    // A blocked COM call cannot be forcibly interrupted. Count it until it
    // actually returns, so retries cannot leave an unbounded number of threads.
    let permit = slots.try_acquire().map_err(
        |_| "Outlookの応答を待っています。Outlookの確認画面を閉じてから再試行してください。",
    )?;
    on_sta(permit, job).await
}

#[cfg(test)]
#[path = "worker_tests.rs"]
mod tests;
