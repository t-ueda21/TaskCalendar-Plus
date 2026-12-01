use crate::api::AppState;
use std::time::Duration;
use tokio::sync::watch;

pub async fn run(state: AppState, mut wake: watch::Receiver<bool>) {
    loop {
        // Mark earlier commits seen before the claim. A newer commit racing with
        // an empty queue check remains observable when we start waiting.
        let enabled = *wake.borrow_and_update();
        if enabled {
            match super::process_one(&state).await {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) => {
                    eprintln!("[Outlook outbound] {error}");
                    tokio::select! {
                        changed = wake.changed() => if changed.is_err() { return; },
                        _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                    }
                    continue;
                }
            }
        }
        if wake.changed().await.is_err() {
            return;
        }
    }
}
