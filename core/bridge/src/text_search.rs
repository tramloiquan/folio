//! text_search.rs — the search of a window, and what turns its events into messages
//! - A match keeps the places that a JavaScript string counts, so no screen converts bytes
//! - No log line holds a pattern or a line of a file

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::ops::Range;

use tokio::task::JoinSet;

use folder_source::LineMatch;
use search::{SearchEvent, SearchRun};

use crate::{
    call_error::CallError,
    contract::{SearchMessage, TextRange},
    streams::StreamSink,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// A pattern of one letter can match 500 times in a line, which no pushed message holds
const MAX_MARKED_RANGE_COUNT: usize = 100;

/// The message about a pattern can repeat the whole pattern
const MAX_REASON_BYTE_COUNT: usize = 1_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The search of one window; dropping it stops the search
pub(crate) struct Search {
    /// The stream that `close_stream` names to stop the search
    pub(crate) stream_number: u32,
    #[expect(dead_code, reason = "held only because dropping it stops the search")]
    task: JoinSet<()>,
}

//////////////////////////////////////////////////////////////////////
// SEARCH MANAGER
//////////////////////////////////////////////////////////////////////

impl Search {
    /// - Carries the events of a search to the page, until it ends
    /// - Needs a running tokio runtime
    ///
    /// # Arguments
    /// - `run`: the search that was started
    /// - `sink`: the stream of the page
    ///
    /// # Returns
    /// - the search of the window
    ///
    /// # Example
    /// - Input: a search for `cat`
    /// - Output: the page gets `started`, each `found`, and `done`
    pub(crate) fn new(run: SearchRun, sink: StreamSink<SearchMessage>) -> Self {
        let stream_number = sink.number();
        let mut task = JoinSet::new();
        task.spawn(carry_matches(run, sink));
        Self {
            stream_number,
            task,
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Counts a range of bytes as a JavaScript string counts it, in UTF-16 units
///
/// # Arguments
/// - `text`: the text the range is in
/// - `range`: the bytes of a part of it
///
/// # Returns
/// - the same part in UTF-16 units
///
/// # Example
/// - Input: `é cat`, and the bytes `3..6`
/// - Output: `start: 2` and `end: 5`
pub(crate) fn to_text_range(text: &str, range: &Range<usize>) -> TextRange {
    let count_units = |byte_index| {
        let head = &text[..text.floor_char_boundary(byte_index)];
        u32::try_from(head.encode_utf16().count()).unwrap_or(u32::MAX)
    };
    TextRange {
        start: count_units(range.start),
        end: count_units(range.end),
    }
}

//////////////////////////////////////////////////////////////////////
// CARRY MATCHES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Turns a matching line into its message
///
/// # Arguments
/// - `line_match`: the line that the folder found
///
/// # Returns
/// - the message, with at most `MAX_MARKED_RANGE_COUNT` marks
///
/// # Example
/// - Input: line `1` of `a.md` holding `a cat`
/// - Output: `found` with the range `2..5`
fn cm_found(line_match: LineMatch) -> SearchMessage {
    SearchMessage::Found {
        path: line_match.path.as_str().to_owned(),
        line_number: line_match.line_number,
        range_list: line_match
            .range_list
            .iter()
            .take(MAX_MARKED_RANGE_COUNT)
            .map(|range| to_text_range(&line_match.line_text, range))
            .collect(),
        line_text: line_match.line_text,
        is_cut_before: line_match.is_cut_before,
        is_cut_after: line_match.is_cut_after,
    }
}

/// - Pushes a matching line, without its marks when it is too long with them
///
/// # Arguments
/// - `sink`: the stream of the page
/// - `message`: a `found` message
///
/// # Returns
/// - whether the line was handed to the page
///
/// # Example
/// - Input: a line of a short path
/// - Output: `true`
fn cm_send_found(sink: &StreamSink<SearchMessage>, mut message: SearchMessage) -> bool {
    sink.send(&message) || {
        if let SearchMessage::Found { range_list, .. } = &mut message {
            range_list.clear();
        }
        sink.send(&message)
    }
}

/// - Pushes each event of the search to the page
/// - The top future of its task, so an error of the search becomes the message `failed` here
///
/// # Arguments
/// - `run`: the search
/// - `sink`: the stream of the page
///
/// # Example
/// - Input: a search for `(`
/// - Output: the page gets `bad_pattern` with what is missing
async fn carry_matches(mut run: SearchRun, sink: StreamSink<SearchMessage>) {
    let mut is_left_out = false;
    while let Some(event) = run.next_event().await {
        match event {
            Ok(SearchEvent::Started {
                uses_extended_patterns,
            }) => {
                sink.send(&SearchMessage::Started {
                    uses_extended_patterns,
                });
            }
            Ok(SearchEvent::Match(line_match)) => {
                is_left_out |= !cm_send_found(&sink, cm_found(line_match));
            }
            Ok(SearchEvent::BadPattern { mut reason }) => {
                reason.truncate(reason.floor_char_boundary(MAX_REASON_BYTE_COUNT));
                sink.send(&SearchMessage::BadPattern { reason });
            }
            Ok(SearchEvent::Done { is_cut }) => {
                sink.send(&SearchMessage::Done {
                    is_cut: is_cut || is_left_out,
                });
            }
            Err(err) => {
                let error = CallError::from(err);
                tracing::warn!(error = %error.log_form(), "search_failed");
                sink.send(&SearchMessage::Failed { error });
            }
        }
    }
}
