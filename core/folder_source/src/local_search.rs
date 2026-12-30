//! local_search.rs — the text search and the file list on this computer
//! - Every function blocks, and `folder_source.rs` runs it away from the async threads
//! - No symbolic link is followed, so a search stays inside the folder and never goes round

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use grep_regex::RegexMatcher;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use rustix::fs::{Mode, OFlags};
use tokio::sync::mpsc;
use walkdir::WalkDir;

use crate::{
    EntryPath, Error, FileList, LineMatch,
    local_save::is_waiting_name,
    text_search::{MAX_FILE_COUNT, is_left_out_folder, make_match},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The searcher holds a whole line in memory, and a file with a longer one is left out
const MAX_SEARCH_LINE_BYTE_COUNT: usize = 16 * 1024 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A file that reads as failed once nobody waits for its matches, so a stop ends a large file too
struct StoppableReader<'a> {
    file: File,
    match_sender: &'a mpsc::Sender<Result<LineMatch, Error>>,
}

impl Read for StoppableReader<'_> {
    /// - Reads the next piece, unless the search was stopped
    ///
    /// # Arguments
    /// - `buffer`: where the bytes go
    ///
    /// # Returns
    /// - how many bytes were read
    ///
    /// # Errors
    /// - an error of the file, or one that says the search was stopped
    ///
    /// # Example
    /// - Input: a search that was dropped
    /// - Output: an error, and the searcher gives up the file
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.match_sender.is_closed() {
            Err(io::Error::other("the search was stopped"))
        } else {
            self.file.read(buffer)
        }
    }
}

/// Takes the matching lines of one file from the searcher
struct MatchSink<'a> {
    path: &'a EntryPath,
    matcher: &'a RegexMatcher,
    match_sender: &'a mpsc::Sender<Result<LineMatch, Error>>,
}

impl Sink for MatchSink<'_> {
    type Error = io::Error;

    /// - Sends one line, and waits while the reader has enough to read
    ///
    /// # Arguments
    /// - `found`: the line with its line feed and number
    ///
    /// # Returns
    /// - whether to go on, which is `false` once nobody waits
    ///
    /// # Example
    /// - Input: the line `a cat\n`
    /// - Output: `Ok(true)`, and the match `a cat`
    fn matched(&mut self, _: &Searcher, found: &SinkMatch<'_>) -> Result<bool, io::Error> {
        let line = found.bytes();
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let line_match = make_match(
            self.path.clone(),
            found.line_number().unwrap_or_default(),
            line,
            false,
            Some(self.matcher),
        );
        Ok(self.match_sender.blocking_send(Ok(line_match)).is_ok())
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Goes through the ordinary files of the folder, each folder in the order of its names
/// - Passes over links, the folders that are left out, Folio's waiting files, names that are no
///   UTF-8, and folders that cannot be read
///
/// # Arguments
/// - `root`: the open folder
///
/// # Returns
/// - the path inside the folder and the full path of each file
///
/// # Example
/// - Input: a folder with `a.md` and `.git/config`
/// - Output: `a.md` alone
fn walk_files(root: &Path) -> impl Iterator<Item = (EntryPath, PathBuf)> {
    let root = root.to_owned();
    WalkDir::new(&root)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0
                || !(entry.file_type().is_dir() && is_left_out_folder(entry.file_name()))
        })
        .filter_map(Result::ok)
        .filter(|entry| {
            entry.file_type().is_file() && !is_waiting_name(entry.file_name().as_encoded_bytes())
        })
        .filter_map(move |entry| {
            let path = entry.path().strip_prefix(&root).ok()?.to_str()?;
            let path = EntryPath::parse(path).ok()?;
            Some((path, entry.into_path()))
        })
}

/// - Fails when the folder is gone or cannot be listed, so a search of it does not look empty
///
/// # Arguments
/// - `root`: the open folder
///
/// # Errors
/// - `Error::NotFound`, `Error::NotAFolder`, or `Error::NoPermission`
///
/// # Example
/// - Input: a folder that was deleted outside
/// - Output: `Error::NotFound`
pub(crate) fn check_root(root: &Path) -> Result<(), Error> {
    fs::read_dir(root)
        .map(drop)
        .map_err(|err| Error::from_io("search", root.display(), err))
}

//////////////////////////////////////////////////////////////////////
// SEARCH FILES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Opens an ordinary file without following a link or waiting on a pipe
///
/// # Arguments
/// - `path`: the full path
///
/// # Returns
/// - the file, or `None` when it cannot be read or is no ordinary file by now
///
/// # Example
/// - Input: a file that the operator may not read
/// - Output: `None`
fn sf_open_file(path: &Path) -> Option<File> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let file = File::from(rustix::fs::open(path, flags, Mode::empty()).ok()?);
    file.metadata().ok()?.is_file().then_some(file)
}

/// - Searches every file, and sends each matching line until the reader stops
/// - A file that holds a zero byte counts as binary, and a file that fails is passed over
///
/// # Arguments
/// - `root`: the open folder
/// - `matcher`: the matcher of the query
/// - `match_sender`: where the matches go
///
/// # Example
/// - Input: a folder with `a.md` holding `a cat`, and the pattern `cat`
/// - Output: one match of line `1`
pub(crate) fn search_files(
    root: &Path,
    matcher: &RegexMatcher,
    match_sender: &mpsc::Sender<Result<LineMatch, Error>>,
) {
    let mut searcher = SearcherBuilder::new()
        .line_number(true)
        .binary_detection(BinaryDetection::quit(0))
        .bom_sniffing(false)
        .heap_limit(Some(MAX_SEARCH_LINE_BYTE_COUNT))
        .build();
    for (path, full_path) in walk_files(root) {
        if match_sender.is_closed() {
            break;
        }
        if let Some(file) = sf_open_file(&full_path) {
            let reader = StoppableReader { file, match_sender };
            let sink = MatchSink {
                path: &path,
                matcher,
                match_sender,
            };
            if let Err(err) = searcher.search_reader(matcher, reader, sink)
                && !match_sender.is_closed()
            {
                tracing::warn!(path = %path, error = %err, "file_not_searched");
            }
        }
    }
}

//////////////////////////////////////////////////////////////////////
// LIST FILES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Lists the paths of every file, up to the limit, until a stop is asked
///
/// # Arguments
/// - `root`: the open folder
/// - `is_stopped`: set by a caller that no longer waits
///
/// # Returns
/// - the paths sorted, and whether there are more
///
/// # Errors
/// - `Error::NotFound`, `Error::NotAFolder`, or `Error::NoPermission` for the folder itself
///
/// # Example
/// - Input: a folder with `b.md` and `a/c.md`
/// - Output: `a/c.md`, then `b.md`
pub(crate) fn list_files(root: &Path, is_stopped: &AtomicBool) -> Result<FileList, Error> {
    check_root(root)?;
    let mut path_list: Vec<EntryPath> = walk_files(root)
        .take_while(|_| !is_stopped.load(Ordering::Relaxed))
        .map(|(path, _)| path)
        .take(MAX_FILE_COUNT + 1)
        .collect();
    let is_cut = path_list.len() > MAX_FILE_COUNT;
    path_list.truncate(MAX_FILE_COUNT);
    path_list.sort();
    Ok(FileList { path_list, is_cut })
}
