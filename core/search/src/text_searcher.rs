//! text_searcher.rs — the one running text search of a folder, and its events
//! - Each search is a task of its own, so a stop ends it even when nobody reads its events
//! - A new search stops the one before it, and a stopped search gives no further event

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::sync::{
    Arc, Mutex, PoisonError,
    atomic::{AtomicBool, Ordering},
};

use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

use folder_source::{FolderSource, LineMatch, SearchQuery};

use crate::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// More lines than a sidebar list can use
pub const MAX_MATCH_COUNT: usize = 2_000;

/// Events that wait for the reader, after which the search waits too
const EVENT_ROOM: usize = 64;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Where the task of a search puts its events
type EventSender = mpsc::Sender<Result<SearchEvent, Error>>;

/// One piece of news from a running search
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchEvent {
    /// The search runs; a server without Perl-style patterns reads the pattern as an extended one
    Started { uses_extended_patterns: bool },
    /// One matching line
    Match(LineMatch),
    /// The pattern cannot be used, such as an unfinished one, and nothing follows
    BadPattern { reason: String },
    /// Every file was searched, or the limit was reached and there are more matches
    Done { is_cut: bool },
}

/// The events of one search; dropping it stops the search
#[derive(Debug)]
pub struct SearchRun {
    is_stopped: Arc<AtomicBool>,
    event_receiver: mpsc::Receiver<Result<SearchEvent, Error>>,
}

impl SearchRun {
    /// - Waits for the next event; dropping the wait loses nothing
    ///
    /// # Returns
    /// - the next event, or `None` once the search is over or stopped
    ///
    /// # Errors
    /// - `Error::Folder` when the folder cannot be searched, after which there is nothing more
    ///
    /// # Example
    /// - Input: a search for `cat` in a folder with one line that holds it
    /// - Output: `Started`, then `Match`, then `Done`, then `None`
    pub async fn next_event(&mut self) -> Option<Result<SearchEvent, Error>> {
        let event = self.event_receiver.recv().await;
        event.filter(|_| !self.is_stopped.load(Ordering::SeqCst))
    }
}

/// Stops one search when it is dropped
#[derive(Debug)]
struct StopHandle {
    is_stopped: Arc<AtomicBool>,
    #[expect(dead_code, reason = "held only because dropping it ends the task")]
    stop_sender: oneshot::Sender<()>,
}

impl Drop for StopHandle {
    /// - Marks the search as stopped, so the events that already wait are not given out
    ///
    /// # Example
    /// - Input: a search with a match that nobody read
    /// - Output: its run gives `None`
    fn drop(&mut self) {
        self.is_stopped.store(true, Ordering::SeqCst);
    }
}

/// The search that was started last
#[derive(Debug)]
struct RunningSearch {
    /// Empty once the search was stopped
    handle: Option<StopHandle>,
    task: JoinHandle<()>,
}

/// The text search of one folder, of which only one runs at a time; dropping it stops the search
#[derive(Debug)]
pub struct TextSearcher {
    source: FolderSource,
    running: Mutex<Option<RunningSearch>>,
}

impl TextSearcher {
    /// - Serves the searches of one folder
    ///
    /// # Arguments
    /// - `source`: the open folder
    ///
    /// # Returns
    /// - the searcher, with no search yet
    ///
    /// # Example
    /// - Input: a local folder
    /// - Output: a searcher of that folder
    pub fn new(source: FolderSource) -> Self {
        Self {
            source,
            running: Mutex::new(None),
        }
    }

    /// - Stops the search before and starts a new one
    /// - Returns at once; what the search finds, and what goes wrong, arrives as events
    /// - Needs a running tokio runtime
    ///
    /// # Arguments
    /// - `query`: what the operator searches for
    ///
    /// # Returns
    /// - the events of the new search
    ///
    /// # Example
    /// - Input: the plain text `cat`
    /// - Output: a run that gives each line with `cat`
    pub fn start(&self, query: SearchQuery) -> SearchRun {
        let (event_sender, event_receiver) = mpsc::channel(EVENT_ROOM);
        let (stop_sender, stop_receiver) = oneshot::channel();
        let is_stopped = Arc::new(AtomicBool::new(false));
        // a lock left by a panic is still good, since each change replaces the whole value
        let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        let earlier = running.take().map(|search| search.task);
        let task = tokio::spawn(run_search(
            self.source.clone(),
            query,
            earlier,
            stop_receiver,
            event_sender,
        ));
        *running = Some(RunningSearch {
            handle: Some(StopHandle {
                is_stopped: Arc::clone(&is_stopped),
                stop_sender,
            }),
            task,
        });
        SearchRun {
            is_stopped,
            event_receiver,
        }
    }

    /// - Stops the search that runs, if any, also on the server
    ///
    /// # Example
    /// - Input: a search that still reads files
    /// - Output: its run gives `None`, and the reading ends
    pub fn stop(&self) {
        let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(search) = running.as_mut() {
            search.handle = None;
        }
    }
}

//////////////////////////////////////////////////////////////////////
// RUN SEARCH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Sends one event
///
/// # Arguments
/// - `event_sender`: where the events go
/// - `event`: the event, or why the search failed
///
/// # Returns
/// - `false` once nobody reads any more
///
/// # Example
/// - Input: a run that was dropped
/// - Output: `false`
async fn rs_send(event_sender: &EventSender, event: Result<SearchEvent, Error>) -> bool {
    event_sender.send(event).await.is_ok()
}

/// - Searches the folder and hands on each match, up to the limit
/// - A search over the limit is dropped before `Done` is sent, so nothing runs on
///
/// # Arguments
/// - `source`: the open folder
/// - `query`: what the operator searches for
/// - `event_sender`: where the events go
///
/// # Example
/// - Input: the regular expression `a(`
/// - Output: the event `BadPattern` alone
async fn rs_pass_on(source: &FolderSource, query: &SearchQuery, event_sender: &EventSender) {
    match source.search(query).await {
        Ok(mut search) => {
            let started = SearchEvent::Started {
                uses_extended_patterns: search.uses_extended_patterns(),
            };
            let mut is_read = rs_send(event_sender, Ok(started)).await;
            let mut match_count = 0;
            let mut end = None;
            while is_read && end.is_none() {
                match search.next_match().await {
                    Some(Ok(_)) if match_count == MAX_MATCH_COUNT => {
                        end = Some(Ok(SearchEvent::Done { is_cut: true }));
                    }
                    Some(Ok(line_match)) => {
                        match_count += 1;
                        is_read = rs_send(event_sender, Ok(SearchEvent::Match(line_match))).await;
                    }
                    Some(Err(err)) => {
                        tracing::warn!(error = %err, "search_broken_off");
                        end = Some(Err(err.into()));
                    }
                    None => end = Some(Ok(SearchEvent::Done { is_cut: false })),
                }
            }
            drop(search);
            if let Some(end) = end {
                tracing::info!(match_count, "search_ended");
                rs_send(event_sender, end).await;
            }
        }
        Err(folder_source::Error::BadPattern { reason }) => {
            rs_send(event_sender, Ok(SearchEvent::BadPattern { reason })).await;
        }
        Err(err) => {
            tracing::warn!(error = %err, "search_not_started");
            rs_send(event_sender, Err(err.into())).await;
        }
    }
}

/// - Waits for the search before to end, then searches until done or stopped
/// - The top of the task of one search
///
/// # Arguments
/// - `source`: the open folder
/// - `query`: what the operator searches for
/// - `earlier`: the task of the search before, which was told to stop
/// - `stop_receiver`: answers once this search is stopped
/// - `event_sender`: where the events go
///
/// # Example
/// - Input: a search that is stopped while it reads
/// - Output: the task ends, and the folder's search is dropped
async fn run_search(
    source: FolderSource,
    query: SearchQuery,
    earlier: Option<JoinHandle<()>>,
    stop_receiver: oneshot::Receiver<()>,
    event_sender: EventSender,
) {
    // also waited for when this search is stopped already, so the one after it waits for both
    if let Some(earlier) = earlier
        && let Err(err) = earlier.await
    {
        tracing::error!(error = %err, "search_task_failed");
    }
    tokio::select! {
        biased;
        _ = stop_receiver => {}
        () = event_sender.closed() => {}
        () = rs_pass_on(&source, &query, &event_sender) => {}
    }
}
