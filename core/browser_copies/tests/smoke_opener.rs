//! smoke_opener.rs — runs small system programs in place of the browser

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use browser_copies::{Error, Opener};

//////////////////////////////////////////////////////////////////////
// OPENER TESTS
//////////////////////////////////////////////////////////////////////

/// - The program gets the target as its argument, and each way of failing is told apart
///
/// # Example
/// - Input: `mkdir`, `false`, and a missing program
/// - Output: the run logs `opener_outcomes`
#[tokio::test]
async fn open_passes_target_and_reports_failure() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let target = temp.path().join("seen");
    Opener::new("mkdir")
        .open(&target)
        .await
        .expect("mkdir should run");
    let refused = Opener::new("false").open(&target).await;
    let missing = Opener::new("folio-no-such-program").open(&target).await;
    tracing::info!(refused = ?refused, missing = ?missing, "opener_outcomes");
    assert!(target.is_dir(), "the program should get the target");
    assert!(matches!(refused, Err(Error::Refused { .. })), "a failure");
    assert!(matches!(missing, Err(Error::Start { .. })), "not there");
}

/// - A program that keeps running counts as started
///
/// # Example
/// - Input: `sleep` with `3`
/// - Output: `Ok(())` after 2 seconds, logged as `opener_returned`
#[tokio::test]
async fn open_does_not_wait_for_long_program() {
    sysconf::init_logging();
    let started = std::time::Instant::now();
    let outcome = Opener::new("sleep").open("3").await;
    let elapsed_ms = started.elapsed().as_millis();
    tracing::info!(elapsed_ms, "opener_returned");
    assert!(outcome.is_ok(), "a running program is no failure");
    assert!(elapsed_ms < 3000, "the call should not wait for the end");
}
