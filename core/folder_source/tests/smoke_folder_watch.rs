//! smoke_folder_watch.rs — watches a real temporary folder for changes

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{collections::BTreeSet, fs, sync::Arc, time::Duration};

use folder_source::{EntryPath, FolderChange, FolderSource};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Far longer than a report takes, so only a missing report runs into it
const REPORT_TIME_LIMIT: Duration = Duration::from_secs(10);

//////////////////////////////////////////////////////////////////////
// FOLDER SOURCE TESTS
//////////////////////////////////////////////////////////////////////

/// - An outside change below the folder is reported by its path, and Folio's waiting file is not
///
/// # Example
/// - Input: a write to `docs/a.md`, then a save of `b.md` through the source
/// - Output: the run logs `change_reported` until both paths were seen
#[tokio::test]
async fn outside_change_is_reported() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    fs::create_dir(temp.path().join("docs")).expect("the folder should be made");
    let source = FolderSource::open_local(temp.path())
        .await
        .expect("the folder should open");
    let mut watch = source.watch().await.expect("the watch should start");
    fs::write(temp.path().join("docs/a.md"), "hi").expect("the file should be written");
    let saved = EntryPath::parse("b.md").expect("the test path is valid");
    let pending = source
        .write_beside(&saved, Arc::new(b"hi".to_vec()))
        .await
        .expect("the new file should be written");
    source
        .swap_in(pending, None)
        .await
        .expect("the file should be made");
    let mut path_set = BTreeSet::new();
    let is_complete = tokio::time::timeout(REPORT_TIME_LIMIT, async {
        while !(path_set.contains("docs/a.md") && path_set.contains("b.md")) {
            let change = watch.next_change().await;
            tracing::info!(change = ?change, "change_reported");
            if let FolderChange::Paths(path_list) = change {
                path_set.extend(path_list.iter().map(|path| path.as_str().to_owned()));
            }
        }
    })
    .await
    .is_ok();
    assert!(is_complete, "both files should be reported: {path_set:?}");
    assert!(
        !path_set.iter().any(|path| path.contains(".folio-")),
        "the waiting file should be left out: {path_set:?}"
    );
}
