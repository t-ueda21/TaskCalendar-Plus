use super::*;
use std::future::pending;
use tokio::time::{Duration, timeout};

#[tokio::test(start_paused = true)]
async fn timeout_reports_the_stalled_stage_and_releases_the_import_queue() {
    let mailbox = Mutex::new(());
    let (worker, progress) = tokio::sync::oneshot::channel();
    let first = run_import(&mailbox, |stage| async move {
        stage.send("reading appointments").unwrap();
        worker.send(stage).unwrap();
        pending::<()>().await
    });
    let result = timeout(Duration::from_secs(60), first).await;
    assert_eq!(result, Ok(Err("reading appointments")));
    assert!(
        progress.await.unwrap().is_closed(),
        "stop reading a discarded snapshot"
    );
    assert_eq!(run_import(&mailbox, |_| async { 42 }).await, Ok(42));
}

#[tokio::test(start_paused = true)]
async fn waiting_for_an_existing_operation_counts_toward_the_deadline() {
    let mailbox = Mutex::new(());
    let _other = mailbox.lock().await;
    let waiting = run_import(&mailbox, |_| async {
        panic!("a timed-out import must never start")
    });
    let result = timeout(Duration::from_secs(60), waiting).await;
    assert!(matches!(result, Ok(Err(_))));
}

#[tokio::test]
async fn abandoned_com_call_allows_retry_but_still_occupies_its_slot() {
    static READS: Semaphore = Semaphore::const_new(2);
    let (entered, started) = oneshot::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let (returned, finished) = oneshot::channel();
    let first = tokio::spawn(read(&READS, move || {
        entered.send(()).unwrap();
        blocked.recv().unwrap();
        returned.send(()).unwrap();
        Ok(1)
    }));
    started.await.unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    let retry = read(&READS, || {
        assert_eq!(READS.available_permits(), 0);
        Ok(2)
    });
    assert_eq!(timeout(Duration::from_secs(5), retry).await.unwrap(), Ok(2));
    release.send(()).unwrap();
    finished.await.unwrap();
}

#[tokio::test]
async fn cancelling_a_write_caller_does_not_allow_an_overlapping_operation() {
    let (entered, started) = oneshot::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let first = tokio::spawn(write(move || {
        entered.send(()).unwrap();
        blocked.recv().unwrap();
        Ok(())
    }));
    started.await.unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    assert!(MAILBOX.try_lock().is_err(), "the write is still running");
    release.send(()).unwrap();
    let _guard = timeout(Duration::from_secs(5), MAILBOX.lock())
        .await
        .unwrap();
}
