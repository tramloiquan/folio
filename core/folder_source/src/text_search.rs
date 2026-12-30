//! text_search.rs — what a text search and a file list take and give
//! - The folder of this computer and the one of a server answer with the same shapes
//! - Every file is untrusted, so a line, its matches, a list, and the lines that wait have limits

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{ffi::OsStr, ops::Range};

use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use tokio::sync::mpsc;

use crate::{EntryPath, Error};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Far above the files of a project, and keeps the list in memory small
pub const MAX_FILE_COUNT: usize = 100_000;

/// A result list shows one short line, and a minified file has lines of megabytes
pub const MAX_LINE_BYTE_COUNT: usize = 500;

/// More marked places in one short line help nobody
const MAX_RANGE_COUNT: usize = 100;

/// Text kept before the first match of a long line
const LEAD_BYTE_COUNT: usize = 100;

/// Matches that wait for the reader, after which the search waits too
const MATCH_ROOM: usize = 256;

/// Folders that are neither searched nor listed; the scripts of a server name the same ones
const LEFT_OUT_FOLDER_LIST: [&str; 4] = [".git", ".svn", ".hg", "node_modules"];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What the operator searches for
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchQuery {
    pub pattern: String,
    pub is_case_sensitive: bool,
    /// Whether the pattern is a regular expression, or plain text
    pub is_regex: bool,
}

/// One line that holds a match
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineMatch {
    pub path: EntryPath,
    /// The first line of a file is `1`
    pub line_number: u64,
    /// The line without its line break, or the part of a long line
    pub line_text: String,
    /// Where `line_text` matches, in bytes; empty when only the server understands the pattern
    pub range_list: Vec<Range<usize>>,
    pub is_cut_before: bool,
    pub is_cut_after: bool,
}

/// A search that runs; dropping it stops the search, also on the server
#[derive(Debug)]
pub struct TextSearch {
    is_extended: bool,
    match_receiver: mpsc::Receiver<Result<LineMatch, Error>>,
}

impl TextSearch {
    /// - Makes a search and the sending end that fills it
    /// - The work behind the sending end stops once the search is dropped
    ///
    /// # Arguments
    /// - `is_extended`: whether a server reads the pattern as an extended one
    ///
    /// # Returns
    /// - the search and its sending end
    ///
    /// # Example
    /// - Input: `false`
    /// - Output: a search that gives what the sender sends
    pub(crate) fn new(is_extended: bool) -> (Self, mpsc::Sender<Result<LineMatch, Error>>) {
        let (match_sender, match_receiver) = mpsc::channel(MATCH_ROOM);
        (
            Self {
                is_extended,
                match_receiver,
            },
            match_sender,
        )
    }

    /// - Tells whether the server reads the pattern as an extended one, because its `grep` knows no
    ///   Perl-style patterns
    ///
    /// # Returns
    /// - `true` only for a regular expression on such a server
    ///
    /// # Example
    /// - Input: a regular expression on a server with the `grep` of BusyBox
    /// - Output: `true`
    pub fn uses_extended_patterns(&self) -> bool {
        self.is_extended
    }

    /// - Waits for the next matching line; dropping the wait loses nothing
    /// - The lines of one file come one after the other
    ///
    /// # Returns
    /// - the next match, or `None` when the search is done
    ///
    /// # Errors
    /// - `Error::ConnectionLost` or `Error::Io` when the search ends before its time, after which
    ///   there is nothing more
    ///
    /// # Example
    /// - Input: a search for `fn` in a folder with one Rust file
    /// - Output: each line with `fn`, and then `None`
    pub async fn next_match(&mut self) -> Option<Result<LineMatch, Error>> {
        self.match_receiver.recv().await
    }
}

/// Every file of the folder, sorted by path
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileList {
    pub path_list: Vec<EntryPath>,
    /// Whether the folder holds more files than the list
    pub is_cut: bool,
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether a folder of this name is neither searched nor listed
///
/// # Arguments
/// - `name`: the name of a folder below the open one
///
/// # Returns
/// - `true` for the folders of version control and of installed packages
///
/// # Example
/// - Input: `node_modules`
/// - Output: `true`
pub(crate) fn is_left_out_folder(name: &OsStr) -> bool {
    LEFT_OUT_FOLDER_LIST
        .iter()
        .any(|left_out| name == *left_out)
}

/// - Refuses a pattern that no search can take
/// - `grep` reads a line break as the end of one pattern and the start of another
///
/// # Arguments
/// - `query`: what the operator searches for
///
/// # Errors
/// - `Error::BadPattern` for an empty pattern, a line break, or a zero byte
///
/// # Example
/// - Input: an empty pattern
/// - Output: `Error::BadPattern`
pub(crate) fn check_query(query: &SearchQuery) -> Result<(), Error> {
    let reason = if query.pattern.is_empty() {
        Some("it is empty")
    } else if query.pattern.contains(['\n', '\r', '\0']) {
        Some("it holds a line break")
    } else {
        None
    };
    match reason {
        Some(reason) => Err(Error::BadPattern {
            reason: reason.to_owned(),
        }),
        None => Ok(()),
    }
}

/// - Builds the matcher of this computer, which finds lines here and marks the places of a match
///
/// # Arguments
/// - `query`: a query that `check_query` accepts
///
/// # Returns
/// - the matcher
///
/// # Errors
/// - `Error::BadPattern` with what is missing, such as for an unfinished pattern
///
/// # Example
/// - Input: the regular expression `a(`
/// - Output: `Error::BadPattern` with `unclosed group`
pub(crate) fn build_matcher(query: &SearchQuery) -> Result<RegexMatcher, Error> {
    RegexMatcherBuilder::new()
        .case_insensitive(!query.is_case_sensitive)
        .fixed_strings(!query.is_regex)
        .line_terminator(Some(b'\n'))
        .build(&query.pattern)
        .map_err(|err| {
            let text = err.to_string();
            // the text of a parse error draws the pattern first, and names the cause last
            let reason = text
                .lines()
                .rev()
                .find_map(|line| line.strip_prefix("error: "))
                .unwrap_or(&text);
            Error::BadPattern {
                reason: reason.to_owned(),
            }
        })
}

//////////////////////////////////////////////////////////////////////
// MAKE MATCH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Finds where a line matches
///
/// # Arguments
/// - `line`: the whole line
/// - `matcher`: the matcher of the query
///
/// # Returns
/// - the places that are not empty, up to `MAX_RANGE_COUNT`
///
/// # Example
/// - Input: `a aa` and the pattern `a+`
/// - Output: `0..1` and `2..4`
fn mm_find_ranges(line: &str, matcher: &RegexMatcher) -> Vec<Range<usize>> {
    let mut range_list = Vec::new();
    let outcome = matcher.find_iter(line.as_bytes(), |found| {
        // a pattern can match inside a letter of several bytes, where no text can be cut
        if !found.is_empty()
            && line.is_char_boundary(found.start())
            && line.is_char_boundary(found.end())
        {
            range_list.push(found.start()..found.end());
        }
        range_list.len() < MAX_RANGE_COUNT
    });
    // a matcher of the `regex` engine cannot fail while it searches
    outcome.map_or_else(|_| Vec::new(), |()| range_list)
}

/// - Turns the bytes of a found line into a match
/// - A long line is cut around its first match, so the match is always in sight
///
/// # Arguments
/// - `path`: the file
/// - `line_number`: the number of the line, from `1`
/// - `line`: the bytes of the line without its line feed
/// - `is_cut_after`: whether the line went on beyond these bytes
/// - `matcher`: the matcher of the query, or `None` when only the server understands the pattern
///
/// # Returns
/// - the match, with bytes that are no UTF-8 shown as a replacement mark
///
/// # Example
/// - Input: `notes.md`, line `1`, the bytes `a cat\r`, and the pattern `cat`
/// - Output: the text `a cat` and the range `2..5`
pub(crate) fn make_match(
    path: EntryPath,
    line_number: u64,
    line: &[u8],
    is_cut_after: bool,
    matcher: Option<&RegexMatcher>,
) -> LineMatch {
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    let line = match line_number {
        1 => line.strip_prefix("\u{feff}".as_bytes()).unwrap_or(line),
        _ => line,
    };
    let text = String::from_utf8_lossy(line);
    let range_list = matcher.map_or_else(Vec::new, |matcher| mm_find_ranges(&text, matcher));
    let (start, end) = if text.len() > MAX_LINE_BYTE_COUNT {
        let first_at = range_list.first().map_or(0, |range| range.start);
        let start = text.floor_char_boundary(first_at.saturating_sub(LEAD_BYTE_COUNT));
        (start, text.floor_char_boundary(start + MAX_LINE_BYTE_COUNT))
    } else {
        (0, text.len())
    };
    LineMatch {
        path,
        line_number,
        line_text: text[start..end].to_owned(),
        range_list: range_list
            .into_iter()
            .filter(|range| range.start >= start && range.start < end)
            .map(|range| range.start - start..range.end.min(end) - start)
            .collect(),
        is_cut_before: start > 0,
        is_cut_after: is_cut_after || end < text.len(),
    }
}
