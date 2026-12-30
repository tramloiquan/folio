//! kernel.rs — one Python: its handle, its output, and the task that owns its process
//! - The task alone touches the process: it writes the requests and signs of life, reads the
//!   messages, keeps the state, and ends the process
//! - It reads on only while an event has room, so a slow reader holds back the output and never a
//!   stop

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::VecDeque,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use tokio::{
    sync::{OwnedSemaphorePermit, mpsc, watch},
    time::{Instant, MissedTickBehavior, interval_at, sleep_until, timeout},
};

use crate::{
    Error, KernelEnd, KernelEvent, KernelState, NotebookPlace, RunStatus, StartProblem,
    helper_message::{
        HelperCommand, HelperEvent, MAX_MESSAGE_BYTE_COUNT, decode_event, encode_command,
    },
    python_process::{END_GRACE, ProcessEnd, PythonProcess, is_lost_login},
    start_command::{
        LocalStart, StartCase, StartFailure, build_local_command, build_remote_command,
        list_program_words, pick_last_line, read_start_failure,
    },
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// One sign of life this often, so the quiet limit of the helper holds five missed ones
const PING_INTERVAL: Duration = Duration::from_secs(10);

/// A cell that is still busy this long after Stop gets the offer to restart
const STOP_OFFER_DELAY: Duration = Duration::from_secs(5);

/// Holds a first fetch of `ipykernel` on a slow line
const READY_TIME_LIMIT: Duration = Duration::from_secs(300);

/// Events that wait for the caller before the task stops reading the pipe
const MAX_WAITING_EVENT_COUNT: usize = 64;

/// Requests that wait for the task, such as the runs of a long notebook
const REQUEST_ROOM: usize = 1024;

/// `stop` waits this long for the end, which holds the grace time, the force, and the clean-up
const STOP_WAIT_LIMIT: Duration = Duration::from_secs(10);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Everything the task needs to start one Python
#[derive(Debug)]
pub(crate) struct KernelStart {
    pub(crate) place: NotebookPlace,
    /// Full path of the notebook's folder on its machine, where Python runs
    pub(crate) work_folder: String,
    /// The folder of the environment, relative to the opened folder
    pub(crate) environment_folder: String,
    pub(crate) case: StartCase,
    /// Full path of `.venv/bin/python` on its machine
    pub(crate) python_path: String,
    pub(crate) uv_path: Option<String>,
    pub(crate) bytecode_folder: PathBuf,
    pub(crate) quiet_limit: Duration,
    pub(crate) is_pinging: bool,
    pub(crate) variable_list: Vec<(OsString, OsString)>,
    /// One of the window's places, given back when the process has ended
    pub(crate) place_permit: OwnedSemaphorePermit,
}

/// One request for the task
#[derive(Debug)]
enum KernelRequest {
    Run { cell_id: String, code: String },
    Interrupt,
    Restart,
    Stop,
}

/// What the task knows about the runs of its Python
#[derive(Debug, Default)]
struct RunTable {
    /// Runs that came before `ready`, each with its cell and code
    held_list: Vec<(String, String)>,
    /// Events that wait for room at the caller, in their order
    event_list: VecDeque<KernelEvent>,
    /// Cells sent to the helper that are not done, in their order
    sent_list: VecDeque<String>,
    running_cell: Option<String>,
    /// When Stop was sent, until the cell is done or the offer was made
    stop_time: Option<Instant>,
    is_stop_asked: bool,
    /// What the helper said about its own end
    end_hint: Option<KernelEnd>,
}

/// What every clone of a handle shares
#[derive(Debug)]
struct KernelShared {
    environment_folder: String,
    request_sender: mpsc::Sender<KernelRequest>,
    state_receiver: watch::Receiver<KernelState>,
}

/// A handle to one running Python; a clone is the same Python
#[derive(Debug, Clone)]
pub struct NotebookKernel {
    shared: Arc<KernelShared>,
}

impl NotebookKernel {
    /// - Gives the folder of the environment that the Python runs in
    ///
    /// # Returns
    /// - the folder relative to the opened folder; empty for the opened folder itself
    ///
    /// # Example
    /// - Input: a Python in the `.venv` of the opened folder
    /// - Output: an empty text
    pub fn environment_folder(&self) -> &str {
        &self.shared.environment_folder
    }

    /// - Gives the present state
    ///
    /// # Returns
    /// - the state
    ///
    /// # Example
    /// - Input: a Python that runs a cell
    /// - Output: `KernelState::Busy`
    pub fn state(&self) -> KernelState {
        *self.shared.state_receiver.borrow()
    }

    /// - Gives a watch that reports each change of state from now on
    ///
    /// # Returns
    /// - the watch, which does not keep the Python running
    ///
    /// # Example
    /// - Input: a Python that starts
    /// - Output: a watch whose next change is `Idle`
    pub fn watch(&self) -> KernelWatch {
        KernelWatch {
            state_receiver: self.shared.state_receiver.clone(),
        }
    }

    /// - Tells whether the Python still runs or starts
    ///
    /// # Returns
    /// - `false` once it has ended, for whatever reason
    ///
    /// # Example
    /// - Input: a Python whose cell called `os._exit(1)`
    /// - Output: `false`
    pub fn is_running(&self) -> bool {
        self.state() != KernelState::Stopped
    }

    /// - Queues one cell; it runs after the cells before it, and after the start
    ///
    /// # Arguments
    /// - `cell_id`: names the cell in every event about it
    /// - `code`: the code of the cell
    ///
    /// # Errors
    /// - `Error::KernelEnded` when the Python has ended
    ///
    /// # Example
    /// - Input: the cell `a1` with `1 + 2`
    /// - Output: `Started`, an output with `3`, and `Done` for `a1`
    pub async fn run(&self, cell_id: &str, code: &str) -> Result<(), Error> {
        self.send_request(KernelRequest::Run {
            cell_id: cell_id.to_owned(),
            code: code.to_owned(),
        })
        .await
    }

    /// - Interrupts the running cell; the waiting ones are taken off
    ///
    /// # Errors
    /// - `Error::KernelEnded` when the Python has ended
    ///
    /// # Example
    /// - Input: a cell that sleeps for an hour
    /// - Output: an error output with `KeyboardInterrupt`, and `Done`
    pub async fn interrupt(&self) -> Result<(), Error> {
        self.send_request(KernelRequest::Interrupt).await
    }

    /// - Ends the kernel and starts a fresh one in the same environment
    ///
    /// # Errors
    /// - `Error::KernelEnded` when the Python has ended
    ///
    /// # Example
    /// - Input: a cell that ignores the interrupt
    /// - Output: `Restarted`, and run numbers that start again from 1
    pub async fn restart(&self) -> Result<(), Error> {
        self.send_request(KernelRequest::Restart).await
    }

    /// - Ends the Python, and returns once it has ended, within `STOP_WAIT_LIMIT`
    ///
    /// # Example
    /// - Input: a Python that runs a cell
    /// - Output: no process and no private folder left
    pub async fn stop(&self) {
        let mut state_receiver = self.shared.state_receiver.clone();
        let is_ended = timeout(STOP_WAIT_LIMIT, async {
            // an error means that the task has ended, and that is all a stop asks for
            let _ = self.send_request(KernelRequest::Stop).await;
            let _ = state_receiver
                .wait_for(|state| *state == KernelState::Stopped)
                .await;
        })
        .await
        .is_ok();
        if !is_ended {
            tracing::warn!("python_stop_slow");
        }
    }

    /// - Sends one request to the task
    ///
    /// # Arguments
    /// - `request`: the request
    ///
    /// # Errors
    /// - `Error::KernelEnded` when the task is gone
    ///
    /// # Example
    /// - Input: `KernelRequest::Interrupt` for a Python that has died
    /// - Output: `Err(Error::KernelEnded)`
    async fn send_request(&self, request: KernelRequest) -> Result<(), Error> {
        self.shared
            .request_sender
            .send(request)
            .await
            .map_err(|_| Error::KernelEnded)
    }
}

/// The reader of the events of one Python; dropping it stops the Python
#[derive(Debug)]
pub struct KernelOutput {
    event_receiver: mpsc::Receiver<KernelEvent>,
}

impl KernelOutput {
    /// - Waits for the next event; dropping the wait loses nothing
    ///
    /// # Returns
    /// - the event, or `None` after `Ended`
    ///
    /// # Example
    /// - Input: a Python that has just started
    /// - Output: `Some(KernelEvent::Ready { .. })`
    pub async fn next_event(&mut self) -> Option<KernelEvent> {
        self.event_receiver.recv().await
    }
}

/// Reports each change of a Python's state
#[derive(Debug, Clone)]
pub struct KernelWatch {
    state_receiver: watch::Receiver<KernelState>,
}

impl KernelWatch {
    /// - Waits for the next change
    ///
    /// # Returns
    /// - the new state, or `None` once the Python has ended and its last state was read
    ///
    /// # Example
    /// - Input: a cell that begins to run
    /// - Output: `Some(KernelState::Busy)`
    pub async fn next_change(&mut self) -> Option<KernelState> {
        self.state_receiver
            .changed()
            .await
            .ok()
            .map(|()| *self.state_receiver.borrow_and_update())
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Changes the state, and tells the watchers only when it is another one
///
/// # Arguments
/// - `state_sender`: the state of the Python
/// - `state`: the new state
///
/// # Example
/// - Input: `Idle` while it is `Idle` already
/// - Output: no change for the watchers
fn change_state(state_sender: &watch::Sender<KernelState>, state: KernelState) {
    state_sender.send_if_modified(|present| {
        let is_other = *present != state;
        *present = state;
        is_other
    });
}

//////////////////////////////////////////////////////////////////////
// START KERNEL TASK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts the task of one Python, and gives its handle and its output at once
///
/// # Arguments
/// - `start`: everything the start needs
///
/// # Returns
/// - the handle for the requests, and the reader of the events
///
/// # Example
/// - Input: the start of a notebook's environment
/// - Output: a handle whose state is `Starting`
pub(crate) fn start_kernel_task(start: KernelStart) -> (NotebookKernel, KernelOutput) {
    let (request_sender, request_receiver) = mpsc::channel(REQUEST_ROOM);
    let (event_sender, event_receiver) = mpsc::channel(MAX_WAITING_EVENT_COUNT);
    let (state_sender, state_receiver) = watch::channel(KernelState::Starting);
    let kernel = NotebookKernel {
        shared: Arc::new(KernelShared {
            environment_folder: start.environment_folder.clone(),
            request_sender,
            state_receiver,
        }),
    };
    tokio::spawn(run_kernel_task(
        start,
        request_receiver,
        event_sender,
        state_sender,
    ));
    (kernel, KernelOutput { event_receiver })
}

//////////////////////////////////////////////////////////////////////
// RUN KERNEL TASK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts the process of one case, here or on the server
///
/// # Arguments
/// - `start`: everything the start needs
/// - `case`: the case, which can be another one than the first
///
/// # Returns
/// - the process, which has the helper's text
///
/// # Errors
/// - how the start ended, when no process came of it
///
/// # Example
/// - Input: `StartCase::UvOffline` for a local notebook
/// - Output: a uv that starts Python
async fn rkt_start_process(
    start: &KernelStart,
    case: StartCase,
) -> Result<PythonProcess, KernelEnd> {
    let word_list = list_program_words(case, &start.python_path, start.uv_path.as_deref());
    let process = match &start.place.connection {
        Some(connection) => {
            let command = build_remote_command(&word_list, &start.work_folder, start.quiet_limit);
            PythonProcess::start_remote(connection, &command).await
        }
        None if !Path::new(&start.work_folder).is_dir() => {
            return Err(KernelEnd::StartFailed(StartProblem::FolderMissing));
        }
        None => match PythonProcess::make_private_folder() {
            Ok(private_folder) => {
                let command = build_local_command(
                    &word_list,
                    &LocalStart {
                        folder: Path::new(&start.work_folder),
                        bytecode_folder: &start.bytecode_folder,
                        private_folder: private_folder.path(),
                        quiet_limit: start.quiet_limit,
                        variable_list: &start.variable_list,
                    },
                );
                PythonProcess::start_local(command, private_folder).await
            }
            Err(err) => Err(err),
        },
    };
    process.map_err(|err| match err {
        Error::Ssh(err) if is_lost_login(&err) => KernelEnd::ConnectionLost,
        Error::Io { action, source } => KernelEnd::StartFailed(StartProblem::PythonFailed {
            message: format!("cannot {action}: {source}"),
        }),
        err => KernelEnd::StartFailed(StartProblem::PythonFailed {
            message: err.to_string(),
        }),
    })
}

/// - Waits for the first message of a Python, which says that its kernel answers
///
/// # Arguments
/// - `process`: the process
/// - `buffer`: keeps what comes after that message
///
/// # Returns
/// - the version of its Python, or `None` when it ended or wrote something else
///
/// # Example
/// - Input: a helper that wrote `{"ev":"ready","python":"3.12.8"}`
/// - Output: `Some("3.12.8")`
async fn rkt_wait_ready(process: &mut PythonProcess, buffer: &mut Vec<u8>) -> Option<String> {
    while !buffer.contains(&b'\n') {
        let count = process.read(buffer).await.unwrap_or(0);
        if count == 0 || buffer.len() > MAX_MESSAGE_BYTE_COUNT {
            return None;
        }
    }
    let line_end = buffer.iter().position(|byte| *byte == b'\n')?;
    let line: Vec<u8> = buffer.drain(..=line_end).collect();
    match decode_event(&line) {
        Ok(HelperEvent::Ready { python }) => Some(python),
        _ => None,
    }
}

/// - Starts a Python and waits until it is ready, with the fetch from the internet as second try
/// - The process stands in the slot from its start on, so a caller that stops waiting can end it
///
/// # Arguments
/// - `start`: everything the start needs
/// - `state_sender`: learns that uv fetches `ipykernel`
/// - `slot`: where the process stands
/// - `buffer`: keeps what comes after the first message
///
/// # Returns
/// - the version of the running Python
///
/// # Errors
/// - how the start ended
///
/// # Example
/// - Input: an environment without `ipykernel`, and a uv whose cache is empty
/// - Output: the state `FetchingIpykernel`, and then the version
async fn rkt_open(
    start: &KernelStart,
    state_sender: &watch::Sender<KernelState>,
    slot: &mut Option<PythonProcess>,
    buffer: &mut Vec<u8>,
) -> Result<String, KernelEnd> {
    let mut case = start.case;
    loop {
        if case == StartCase::UvOnline {
            change_state(state_sender, KernelState::FetchingIpykernel);
        }
        let process = slot.insert(rkt_start_process(start, case).await?);
        let answer = timeout(READY_TIME_LIMIT, rkt_wait_ready(process, buffer)).await;
        if let Ok(Some(python_version)) = answer {
            return Ok(python_version);
        }
        let Some(process) = slot.take() else {
            return Err(KernelEnd::Stopped);
        };
        let process_end = process.end(END_GRACE).await;
        if answer.is_err() {
            return Err(KernelEnd::StartFailed(StartProblem::TimedOut));
        }
        if process_end.is_connection_lost {
            return Err(KernelEnd::ConnectionLost);
        }
        match read_start_failure(case, process_end.exit_code, &process_end.error_text) {
            StartFailure::NeedsFetch => {
                tracing::info!("ipykernel_fetch_started");
                case = StartCase::UvOnline;
                buffer.clear();
            }
            StartFailure::Final(problem) => return Err(KernelEnd::StartFailed(problem)),
        }
    }
}

/// - Waits for a start while requests come in: runs are held, and a stop ends the wait
///
/// # Arguments
/// - `start`: everything the start needs
/// - `table`: holds the runs
/// - `request_receiver`: the requests
/// - `event_sender`: its reader going away counts as a stop
/// - `state_sender`: the state of the Python
/// - `slot`: where the process stands
/// - `buffer`: keeps what comes after the first message
///
/// # Returns
/// - the version of the running Python
///
/// # Errors
/// - how the start ended; `KernelEnd::Stopped` after a stop
///
/// # Example
/// - Input: a run of the cell `a1` while uv fetches `ipykernel`
/// - Output: the version, with the run of `a1` held in the table
async fn rkt_open_held(
    start: &KernelStart,
    table: &mut RunTable,
    request_receiver: &mut mpsc::Receiver<KernelRequest>,
    event_sender: &mpsc::Sender<KernelEvent>,
    state_sender: &watch::Sender<KernelState>,
    slot: &mut Option<PythonProcess>,
    buffer: &mut Vec<u8>,
) -> Result<String, KernelEnd> {
    let open = rkt_open(start, state_sender, slot, buffer);
    tokio::pin!(open);
    loop {
        tokio::select! {
            opened = &mut open => break opened,
            () = event_sender.closed() => break Err(KernelEnd::Stopped),
            request = request_receiver.recv() => match request {
                Some(KernelRequest::Run { cell_id, code }) => {
                    table.held_list.push((cell_id, code));
                }
                Some(KernelRequest::Interrupt | KernelRequest::Restart) => {
                    // nothing runs yet, and the start under way is already a fresh one
                    let aborted_iter = table.held_list.drain(..).map(|(cell_id, _)| {
                        KernelEvent::Done {
                            cell_id,
                            run_number: None,
                            status: RunStatus::Aborted,
                        }
                    });
                    table.event_list.extend(aborted_iter);
                }
                Some(KernelRequest::Stop) | None => break Err(KernelEnd::Stopped),
            },
        }
    }
}

/// - Takes one event of the helper into the table and the state, and queues it for the caller
///
/// # Arguments
/// - `event`: the event
/// - `table`: the runs, and the events that wait
/// - `state_sender`: the state of the Python
///
/// # Example
/// - Input: `Started` of the cell `a1`
/// - Output: `a1` as the running cell, and `KernelEvent::Started` at the end of the queue
fn rkt_take_event(
    event: HelperEvent,
    table: &mut RunTable,
    state_sender: &watch::Sender<KernelState>,
) {
    let kernel_event = match event {
        HelperEvent::Busy => {
            change_state(state_sender, KernelState::Busy);
            None
        }
        HelperEvent::Idle => {
            change_state(state_sender, KernelState::Idle);
            None
        }
        HelperEvent::Ready { python } => Some(KernelEvent::Ready {
            python_version: python,
        }),
        HelperEvent::Started { id, count } => {
            table.running_cell = Some(id.clone());
            Some(KernelEvent::Started {
                cell_id: id,
                run_number: count,
            })
        }
        HelperEvent::Output { id, output } => Some(KernelEvent::Output {
            cell_id: id,
            output,
        }),
        HelperEvent::Cleared { id } => Some(KernelEvent::Cleared { cell_id: id }),
        HelperEvent::Done { id, count, status } => {
            if let Some(place) = table.sent_list.iter().position(|sent| *sent == id) {
                table.sent_list.remove(place);
            }
            table.running_cell = None;
            table.stop_time = None;
            Some(KernelEvent::Done {
                cell_id: id,
                run_number: count.filter(|_| status != RunStatus::Aborted),
                status,
            })
        }
        HelperEvent::Restarted => {
            table.running_cell = None;
            table.stop_time = None;
            change_state(state_sender, KernelState::Idle);
            Some(KernelEvent::Restarted)
        }
        HelperEvent::Died => {
            // a cell can end Python before the kernel has said that it took the cell
            let cell_id = table.running_cell.take().or(table.sent_list.pop_front());
            table.end_hint = Some(KernelEnd::Died { cell_id });
            None
        }
        HelperEvent::QuietStop => {
            table.end_hint = Some(KernelEnd::QuietStop);
            None
        }
    };
    table.event_list.extend(kernel_event);
}

/// - Carries out one request on a Python that is ready
///
/// # Arguments
/// - `request`: the request
/// - `process`: the process
/// - `table`: the runs
/// - `state_sender`: the state of the Python
///
/// # Errors
/// - `Error::Io` or `Error::Ssh` when the helper or the login has ended
///
/// # Example
/// - Input: `KernelRequest::Interrupt` while a cell runs
/// - Output: the interrupt on its way, and the time from which the offer to restart counts
async fn rkt_take_request(
    request: KernelRequest,
    process: &mut PythonProcess,
    table: &mut RunTable,
    state_sender: &watch::Sender<KernelState>,
) -> Result<(), Error> {
    let command = match request {
        KernelRequest::Run { cell_id, code } => {
            table.sent_list.push_back(cell_id.clone());
            HelperCommand::Run { id: cell_id, code }
        }
        KernelRequest::Interrupt => {
            if !table.sent_list.is_empty() && table.stop_time.is_none() {
                table.stop_time = Some(Instant::now());
            }
            HelperCommand::Interrupt
        }
        KernelRequest::Restart => {
            // the runs before the restart are forgotten, and those after it count anew
            table.sent_list.clear();
            table.stop_time = None;
            change_state(state_sender, KernelState::Starting);
            HelperCommand::Restart
        }
        KernelRequest::Stop => {
            table.is_stop_asked = true;
            HelperCommand::Stop
        }
    };
    process.write(&encode_command(&command)).await
}

/// - Serves a Python that is ready until its process ends or a stop is asked
/// - Reads the pipe only while no event waits, and carries out requests at any time
///
/// # Arguments
/// - `process`: the process
/// - `table`: the runs, and the events that wait
/// - `is_pinging`: whether signs of life are sent, which only a test turns off
/// - `buffer`: what was read and not yet taken
/// - `request_receiver`: the requests
/// - `event_sender`: takes the events
/// - `state_sender`: the state of the Python
///
/// # Errors
/// - `Error::Io` or `Error::Ssh` when the process or the login ended under a read or a write
/// - `Error::BadMessage` for a line that is no message
///
/// # Example
/// - Input: a run, and later a stop
/// - Output: the events of the run, and then `Ok(())`
async fn rkt_serve(
    process: &mut PythonProcess,
    table: &mut RunTable,
    is_pinging: bool,
    buffer: &mut Vec<u8>,
    request_receiver: &mut mpsc::Receiver<KernelRequest>,
    event_sender: &mpsc::Sender<KernelEvent>,
    state_sender: &watch::Sender<KernelState>,
) -> Result<(), Error> {
    let mut ping = interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // where the search for the next line end goes on, so a long line is searched once
    let mut searched_count = 0;
    while !table.is_stop_asked {
        while let Some(offset) = buffer
            .iter()
            .skip(searched_count)
            .position(|byte| *byte == b'\n')
        {
            let line: Vec<u8> = buffer.drain(..=searched_count + offset).collect();
            searched_count = 0;
            rkt_take_event(decode_event(&line)?, table, state_sender);
        }
        searched_count = buffer.len();
        if buffer.len() > MAX_MESSAGE_BYTE_COUNT {
            return Err(Error::BadMessage);
        }
        let offer_time = table.stop_time.map(|time| time + STOP_OFFER_DELAY);
        tokio::select! {
            request = request_receiver.recv() => {
                let request = request.unwrap_or(KernelRequest::Stop);
                rkt_take_request(request, process, table, state_sender).await?;
            }
            _ = ping.tick(), if is_pinging => {
                process.write(&encode_command(&HelperCommand::Ping)).await?;
            }
            () = sleep_until(offer_time.unwrap_or_else(Instant::now)), if offer_time.is_some() => {
                table.stop_time = None;
                if let Some(cell_id) = table.running_cell.clone() {
                    table.event_list.push_back(KernelEvent::StopIgnored { cell_id });
                }
            }
            permit = event_sender.reserve(), if !table.event_list.is_empty() => {
                match (permit, table.event_list.pop_front()) {
                    (Ok(permit), Some(event)) => permit.send(event),
                    _ => table.is_stop_asked = true,
                }
            }
            () = event_sender.closed() => table.is_stop_asked = true,
            count = process.read(buffer), if table.event_list.is_empty() => {
                if count? == 0 {
                    return Ok(());
                }
            }
        }
    }
    Ok(())
}

/// - Says how a Python that was ready ended
///
/// # Arguments
/// - `table`: whether a stop was asked, and what the helper said
/// - `process_end`: how its process ended
/// - `error`: what broke off its service, when something did
///
/// # Returns
/// - the end that the caller hears
///
/// # Example
/// - Input: a helper that said `died` while the cell `a1` ran
/// - Output: `KernelEnd::Died { cell_id: Some("a1") }`
fn rkt_end_of(table: &RunTable, process_end: &ProcessEnd, error: Option<&Error>) -> KernelEnd {
    let is_connection_lost = process_end.is_connection_lost
        || matches!(error, Some(Error::Ssh(err)) if is_lost_login(err));
    if table.is_stop_asked {
        KernelEnd::Stopped
    } else if let Some(end) = &table.end_hint {
        end.clone()
    } else if is_connection_lost {
        KernelEnd::ConnectionLost
    } else {
        let last_line = pick_last_line(&process_end.error_text);
        let message = match error {
            Some(err @ Error::BadMessage) => err.to_string(),
            _ => last_line,
        };
        KernelEnd::HelperFailed { message }
    }
}

/// - Runs one Python from its start to its end, and sends `Ended` last
/// - The place of the window is free again as soon as the process has ended, also while the caller
///   still reads its last events
///
/// # Arguments
/// - `start`: everything the start needs
/// - `request_receiver`: the requests of the handles
/// - `event_sender`: takes the events
/// - `state_sender`: the state of the Python
///
/// # Example
/// - Input: a start, a run, and a stop
/// - Output: `Ready`, the events of the run, and `Ended(KernelEnd::Stopped)`
async fn run_kernel_task(
    start: KernelStart,
    mut request_receiver: mpsc::Receiver<KernelRequest>,
    event_sender: mpsc::Sender<KernelEvent>,
    state_sender: watch::Sender<KernelState>,
) {
    let begin_time = Instant::now();
    let mut table = RunTable::default();
    let mut slot = None;
    let mut buffer = Vec::new();
    let opened = rkt_open_held(
        &start,
        &mut table,
        &mut request_receiver,
        &event_sender,
        &state_sender,
        &mut slot,
        &mut buffer,
    )
    .await;
    let kernel_end = match (opened, slot.take()) {
        (Ok(python_version), Some(mut process)) => {
            tracing::info!(
                case = ?start.case,
                is_remote = start.place.connection.is_some(),
                start_ms = begin_time.elapsed().as_millis(),
                "kernel_ready"
            );
            change_state(&state_sender, KernelState::Idle);
            table
                .event_list
                .push_back(KernelEvent::Ready { python_version });
            let served = async {
                for (cell_id, code) in std::mem::take(&mut table.held_list) {
                    let request = KernelRequest::Run { cell_id, code };
                    rkt_take_request(request, &mut process, &mut table, &state_sender).await?;
                }
                rkt_serve(
                    &mut process,
                    &mut table,
                    start.is_pinging,
                    &mut buffer,
                    &mut request_receiver,
                    &event_sender,
                    &state_sender,
                )
                .await
            }
            .await;
            let process_end = process.end(END_GRACE).await;
            rkt_end_of(&table, &process_end, served.as_ref().err())
        }
        (Err(kernel_end), left_process) => {
            if let Some(process) = left_process {
                process.end(END_GRACE).await;
            }
            kernel_end
        }
        (Ok(_), None) => KernelEnd::Stopped,
    };
    tracing::info!(end = kernel_end.log_name(), "kernel_ended");
    drop(start.place_permit);
    drop(request_receiver);
    change_state(&state_sender, KernelState::Stopped);
    table.event_list.push_back(KernelEvent::Ended(kernel_end));
    for event in table.event_list {
        if event_sender.send(event).await.is_err() {
            // nobody reads any more, so the rest has no reader either
            break;
        }
    }
}
