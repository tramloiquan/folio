//! file_index.rs — the file names of a folder in memory, and finding files by a part of their path
//! - The list is built when the quick open box opens, and each typed letter only reads it
//! - A list is out of date once it is marked, or once it is old, since a server reports no change

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ops::Range,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

use regex::{Regex, RegexBuilder};
use tokio::sync::Mutex;

use folder_source::{EntryPath, FileList, FolderSource};

use crate::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// More rows than anyone reads in the quick open box
pub const MAX_FOUND_FILE_COUNT: usize = 50;

/// A folder on a server reports no change, so its list ages
const LIST_LIFE: Duration = Duration::from_secs(30);

/// No path is longer, so a longer text finds nothing
const MAX_TYPED_BYTE_COUNT: usize = 4_096;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One file of the quick open box
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundFile {
    pub path: EntryPath,
    /// Where the typed text stands in the path, in bytes
    pub range: Range<usize>,
}

/// The best files for a typed text
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundFiles {
    pub file_list: Vec<FoundFile>,
    /// Whether the folder holds more files than the list in memory, so a file can be missing
    pub is_list_cut: bool,
}

/// The list in memory, and what it was built from
#[derive(Debug)]
struct IndexedList {
    list: FileList,
    built_at: Instant,
    change_number: u64,
}

/// The file names of one folder
#[derive(Debug)]
pub struct FileIndex {
    source: FolderSource,
    list_life: Duration,
    /// Goes up with each reported change
    change_number: AtomicU64,
    indexed: Mutex<Option<IndexedList>>,
}

impl FileIndex {
    /// - Serves the file names of one folder, with no list yet
    ///
    /// # Arguments
    /// - `source`: the open folder
    ///
    /// # Returns
    /// - the index
    ///
    /// # Example
    /// - Input: a local folder
    /// - Output: an index that lists the folder at its first `load` or `find`
    pub fn new(source: FolderSource) -> Self {
        Self::with_list_life(source, LIST_LIFE)
    }

    /// - Serves the file names of one folder, with its own age at which a list is out of date
    ///
    /// # Arguments
    /// - `source`: the open folder
    /// - `list_life`: how long a list stays up to date
    ///
    /// # Returns
    /// - the index
    ///
    /// # Example
    /// - Input: a life of zero
    /// - Output: an index that lists the folder at every `load`
    pub fn with_list_life(source: FolderSource, list_life: Duration) -> Self {
        Self {
            source,
            list_life,
            change_number: AtomicU64::new(0),
            indexed: Mutex::new(None),
        }
    }

    /// - Says that files may have appeared, gone, or moved, so the next `load` lists again
    ///
    /// # Example
    /// - Input: a change that the folder watch reports
    /// - Output: the list in memory is out of date
    pub fn mark_outdated(&self) {
        self.change_number.fetch_add(1, Ordering::SeqCst);
    }

    /// - Builds the list, unless the one in memory is up to date
    /// - Called when the quick open box opens; dropping the wait stops the listing
    ///
    /// # Errors
    /// - `Error::Folder` when the folder cannot be listed, and the list before stays
    ///
    /// # Example
    /// - Input: two calls in a row
    /// - Output: one listing of the folder
    pub async fn load(&self) -> Result<(), Error> {
        let mut indexed = self.indexed.lock().await;
        let is_current = indexed.as_ref().is_some_and(|indexed| {
            indexed.change_number == self.change_number.load(Ordering::SeqCst)
                && indexed.built_at.elapsed() < self.list_life
        });
        if !is_current {
            *indexed = Some(self.refresh().await?);
        }
        Ok(())
    }

    /// - Finds the files whose path holds the text, in either letter case
    /// - A list that is out of date still answers; only a missing one is built first
    ///
    /// # Arguments
    /// - `text`: what the operator typed
    ///
    /// # Returns
    /// - the best `MAX_FOUND_FILE_COUNT` files, and whether the list in memory was cut; no file
    ///   for an empty text
    ///
    /// # Errors
    /// - `Error::Folder` when there is no list yet and the folder cannot be listed
    ///
    /// # Example
    /// - Input: `plan` in a folder with `docs/Plan.md`
    /// - Output: `docs/Plan.md` with the range `5..9`
    pub async fn find(&self, text: &str) -> Result<FoundFiles, Error> {
        let mut indexed = self.indexed.lock().await;
        let indexed = match &mut *indexed {
            Some(indexed) => indexed,
            empty => empty.insert(self.refresh().await?),
        };
        Ok(FoundFiles {
            file_list: rank_files(&indexed.list.path_list, text),
            is_list_cut: indexed.list.is_cut,
        })
    }

    /// - Lists the folder
    ///
    /// # Returns
    /// - the list, with the change number from before the listing began, so a change that arrives
    ///   during the listing leaves the list out of date
    ///
    /// # Errors
    /// - `Error::Folder` when the folder cannot be listed
    ///
    /// # Example
    /// - Input: a folder with two files
    /// - Output: a list of two paths
    async fn refresh(&self) -> Result<IndexedList, Error> {
        let change_number = self.change_number.load(Ordering::SeqCst);
        let list = self.source.list_files().await?;
        tracing::info!(
            file_count = list.path_list.len(),
            is_cut = list.is_cut,
            "files_indexed"
        );
        Ok(IndexedList {
            list,
            built_at: Instant::now(),
            change_number,
        })
    }
}

//////////////////////////////////////////////////////////////////////
// RANK FILES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Ranks every path that holds the text, and keeps the best ones
/// - A match inside the file name comes before one that needs the folders, then a name that starts
///   with the text, then the shorter path, then the order of the paths
///
/// # Arguments
/// - `path_list`: every file
/// - `text`: what the operator typed
///
/// # Returns
/// - at most `MAX_FOUND_FILE_COUNT` files; none for an empty or an endless text
///
/// # Example
/// - Input: `a/notes.md` and `notes/a.md`, with the text `notes`
/// - Output: `a/notes.md`, then `notes/a.md`
fn rank_files(path_list: &[EntryPath], text: &str) -> Vec<FoundFile> {
    if text.is_empty() || text.len() > MAX_TYPED_BYTE_COUNT {
        return Vec::new();
    }
    let pattern: Regex = RegexBuilder::new(&regex::escape(text))
        .case_insensitive(true)
        .build()
        .expect("an escaped text of at most 4,096 bytes compiles");
    let mut ranked_list: Vec<_> = path_list
        .iter()
        .filter_map(|path| {
            let whole = path.as_str();
            let name_start = whole.rfind('/').map_or(0, |at| at + 1);
            // the place in the name is the one to mark, even when a folder holds the text too
            let in_name = pattern.find_at(whole, name_start);
            let found = in_name.or_else(|| pattern.find(whole))?;
            let rank = (
                in_name.is_none(),
                found.start() != name_start,
                whole.len(),
                path,
            );
            Some((rank, found.range()))
        })
        .collect();
    ranked_list.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    ranked_list
        .into_iter()
        .take(MAX_FOUND_FILE_COUNT)
        .map(|((_, _, _, path), range)| FoundFile {
            path: path.clone(),
            range,
        })
        .collect()
}
