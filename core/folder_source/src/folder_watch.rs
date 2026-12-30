//! folder_watch.rs — reports changes that other programs make in the open folder
//! - The operating system reports on a thread of its own, and the reader collects what waits
//! - Reports are joined, so a build that touches thousands of files gives a few answers

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use notify::{Config, Event, EventKindMask, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::Notify;

use crate::{EntryPath, Error, local_save::is_waiting_name};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Joins the burst of reports that one action causes, and still feels instant
const GATHER_TIME: Duration = Duration::from_millis(100);

/// More paths than this mean "look at everything again", so a build cannot fill the memory
const MAX_PENDING_PATH_COUNT: usize = 1_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What changed since the last answer
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderChange {
    /// These entries were created, changed, renamed, or deleted
    Paths(Vec<EntryPath>),
    /// Reports were lost or too many, so anything may have changed
    Everything,
}

/// The changed paths, or the mark that all may have changed
#[derive(Debug, Default)]
struct PendingChanges {
    path_set: BTreeSet<EntryPath>,
    is_everything: bool,
}

/// The changes that wait for the reader
#[derive(Debug, Default)]
struct SharedChanges {
    pending: Mutex<PendingChanges>,
    wake: Notify,
}

impl SharedChanges {
    /// - Locks the waiting changes
    /// - A lock left by a panic is still good, since each change is complete on its own
    ///
    /// # Returns
    /// - the waiting changes
    ///
    /// # Example
    /// - Input: a watch with nothing reported
    /// - Output: an empty set of paths
    fn lock(&self) -> MutexGuard<'_, PendingChanges> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// - Adds one report of the operating system, and wakes the reader
    /// - Leaves out Folio's own waiting files
    /// - A report that names no usable path counts as a change of everything
    ///
    /// # Arguments
    /// - `root`: the open folder
    /// - `report`: the changed paths, or why some were missed
    ///
    /// # Example
    /// - Input: a report on `/srv/site/docs/a.md`, in the folder `/srv/site`
    /// - Output: `docs/a.md` waits for the reader
    fn add_report(&self, root: &Path, report: notify::Result<Event>) {
        let path_list = match report {
            Ok(event) if !event.need_rescan() => event
                .paths
                .iter()
                .filter(|path| {
                    let name = path.file_name().unwrap_or_default();
                    !is_waiting_name(name.as_encoded_bytes())
                })
                .map(|path| {
                    let inner_path = path.strip_prefix(root).ok()?.to_str()?;
                    EntryPath::parse(inner_path).ok()
                })
                .collect::<Option<Vec<EntryPath>>>(),
            Ok(_) => None,
            Err(err) => {
                tracing::warn!(error = %err, "watch_report_lost");
                None
            }
        };
        let mut pending = self.lock();
        match path_list {
            Some(path_list) => pending.path_set.extend(path_list),
            None => pending.is_everything = true,
        }
        if pending.is_everything || pending.path_set.len() > MAX_PENDING_PATH_COUNT {
            pending.path_set.clear();
            pending.is_everything = true;
        }
        drop(pending);
        self.wake.notify_one();
    }
}

//////////////////////////////////////////////////////////////////////
// FOLDER WATCH MANAGER
//////////////////////////////////////////////////////////////////////

/// A running watch; dropping it ends the reports
#[derive(Debug)]
pub struct FolderWatch {
    shared: Arc<SharedChanges>,
    /// Missing for a remote folder, where nothing reports a change
    #[expect(dead_code, reason = "held only because dropping it ends the watch")]
    watcher: Option<RecommendedWatcher>,
}

impl FolderWatch {
    /// - Watches the folder and all folders below it
    /// - Does not follow links, since one could lead to the whole disk
    ///
    /// # Arguments
    /// - `root`: the real path of the open folder
    ///
    /// # Returns
    /// - the running watch
    ///
    /// # Errors
    /// - `Error::Watch` when the operating system refuses
    ///
    /// # Example
    /// - Input: `/srv/site`
    /// - Output: a watch that reports from now on
    pub(crate) fn start(root: &Path) -> Result<Self, Error> {
        let watch_error = |source| Error::Watch {
            path: root.display().to_string(),
            source,
        };
        let shared = Arc::new(SharedChanges::default());
        let (reporter, report_root): (_, PathBuf) = (Arc::clone(&shared), root.to_owned());
        // Reading a file is no change, so reports of access are switched off
        let config = Config::default()
            .with_follow_symlinks(false)
            .with_event_kinds(EventKindMask::CORE);
        let mut watcher = RecommendedWatcher::new(
            move |report| reporter.add_report(&report_root, report),
            config,
        )
        .map_err(watch_error)?;
        watcher
            .watch(root, RecursiveMode::Recursive)
            .map_err(watch_error)?;
        Ok(Self {
            shared,
            watcher: Some(watcher),
        })
    }

    /// - Gives a watch that never reports, for a folder on a server
    ///
    /// # Returns
    /// - a watch whose `next_change` waits until it is dropped
    ///
    /// # Example
    /// - Input: a remote folder in which another program saves `a.md`
    /// - Output: no report; the stamp of `a.md` shows the change
    pub(crate) fn silent() -> Self {
        Self {
            shared: Arc::default(),
            watcher: None,
        }
    }

    /// - Waits for the next change, then gathers what belongs to it for a moment
    /// - Dropping the wait loses nothing, since changes stay until they are given out
    ///
    /// # Returns
    /// - the changed paths, Folio's own saves among them, or the mark that all may have changed
    ///
    /// # Example
    /// - Input: another program saves `a.md`
    /// - Output: `FolderChange::Paths` with `a.md`
    pub async fn next_change(&mut self) -> FolderChange {
        loop {
            let is_waiting = {
                let pending = self.shared.lock();
                pending.is_everything || !pending.path_set.is_empty()
            };
            if is_waiting {
                tokio::time::sleep(GATHER_TIME).await;
                let pending = std::mem::take(&mut *self.shared.lock());
                break if pending.is_everything {
                    FolderChange::Everything
                } else {
                    FolderChange::Paths(pending.path_set.into_iter().collect())
                };
            }
            self.shared.wake.notified().await;
        }
    }
}
