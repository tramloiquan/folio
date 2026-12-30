//! notebook.rs — the notebooks of a window, their Python, their events, and the requests about them
//! - Opening a notebook starts no Python: only a run and a restart do, and only the window page can
//!   ask for them
//! - The page asks for each batch of events, so a slow page holds the Python back and never fills
//!   the memory
//! - No log line holds the code of a cell, an output, or the words of an end

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use tokio::{
    sync::{Mutex as AsyncMutex, mpsc},
    task::JoinSet,
};

use notebook_runner::{
    Environment, EnvironmentSearch, Error as NotebookError, KernelEnd, KernelEvent, KernelOutput,
    KernelState, KernelWatch, NotebookKernel, NotebookPlace, NotebookRunner, RunStatus,
    SetupCommand, SetupFix, StartProblem,
};
use settings::NotebookChoice;

use crate::{
    bridge::Bridge,
    call_error::CallError,
    contract::{
        EntryArgs, FixCommand, NotebookArgs, NotebookCellArgs, NotebookEnvironment,
        NotebookEnvironments, NotebookEvent, NotebookFix, NotebookMessage, NotebookPickArgs,
        NotebookPythonState, Notice, PythonEnd, RunOutcome,
    },
    requests::{Reply, find_entry},
    streams::{NoticeStreams, StreamSink},
    window::{LeftWork, OpenFolder, Window},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - Events of one notebook that wait for the page; one answer takes them all
/// - The Python is not read further while the room is full
const NOTEBOOK_EVENT_ROOM: usize = 32;

/// Pythons whose events still wait behind those of the one before
const PYTHON_FEED_ROOM: usize = 8;

/// The code of one cell; more is no code that a person wrote
const MAX_CELL_CODE_BYTE_COUNT: usize = 4 * 1024 * 1024;

/// The longest cell id of notebook format 4.5
const MAX_CELL_ID_CHARS: usize = 64;

/// Compared in any letter case
const NOTEBOOK_EXTENSION: &str = ".ipynb";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

impl From<&Environment> for NotebookEnvironment {
    /// - Puts an environment of the search into the form of the contract
    ///
    /// # Arguments
    /// - `environment`: the environment
    ///
    /// # Returns
    /// - the same facts
    ///
    /// # Example
    /// - Input: the environment `research` of the opened folder
    /// - Output: `folder: ""` and `name: "research"`
    fn from(environment: &Environment) -> Self {
        Self {
            folder: environment.folder.clone(),
            name: environment.name.clone(),
            python_version: environment.python_version.clone(),
            has_ipykernel: environment.has_ipykernel,
            is_broken: environment.is_broken,
        }
    }
}

impl From<&SetupFix> for NotebookFix {
    /// - Puts the command that makes an environment into the form of the contract
    ///
    /// # Arguments
    /// - `fix`: the command and its folder
    ///
    /// # Returns
    /// - the same facts
    ///
    /// # Example
    /// - Input: `uv sync` in the opened folder
    /// - Output: `command: "uv_sync"` and `folder: ""`
    fn from(fix: &SetupFix) -> Self {
        Self {
            command: match fix.command {
                SetupCommand::UvSync => FixCommand::UvSync,
                SetupCommand::UvVenv => FixCommand::UvVenv,
            },
            folder: fix.folder.clone(),
        }
    }
}

impl From<KernelState> for NotebookPythonState {
    /// - Puts the state of a Python into the form of the contract
    ///
    /// # Arguments
    /// - `state`: the state
    ///
    /// # Returns
    /// - the same state
    ///
    /// # Example
    /// - Input: `KernelState::Busy`
    /// - Output: `Busy`, which the page reads as `"busy"`
    fn from(state: KernelState) -> Self {
        match state {
            KernelState::Starting => Self::Starting,
            KernelState::FetchingIpykernel => Self::FetchingIpykernel,
            KernelState::Idle => Self::Idle,
            KernelState::Busy => Self::Busy,
            KernelState::Stopped => Self::Stopped,
        }
    }
}

impl From<RunStatus> for RunOutcome {
    /// - Puts how a run ended into the form of the contract
    ///
    /// # Arguments
    /// - `status`: how it ended
    ///
    /// # Returns
    /// - the same outcome
    ///
    /// # Example
    /// - Input: `RunStatus::Aborted`
    /// - Output: `Aborted`, which the page reads as `"aborted"`
    fn from(status: RunStatus) -> Self {
        match status {
            RunStatus::Ok => Self::Ok,
            RunStatus::Error => Self::Error,
            RunStatus::Aborted => Self::Aborted,
        }
    }
}

impl From<KernelEnd> for PythonEnd {
    /// - Puts how a Python ended into the form of the contract
    /// - Each problem of a start becomes an end of its own, so the page reads one list
    ///
    /// # Arguments
    /// - `end`: how it ended
    ///
    /// # Returns
    /// - the same end
    ///
    /// # Example
    /// - Input: `KernelEnd::StartFailed(StartProblem::NoInternet)`
    /// - Output: `NoInternet`
    fn from(end: KernelEnd) -> Self {
        match end {
            KernelEnd::Stopped => Self::Stopped,
            KernelEnd::Died { cell_id } => Self::Died { cell_id },
            KernelEnd::QuietStop => Self::QuietStop,
            KernelEnd::ConnectionLost => Self::ConnectionLost,
            KernelEnd::HelperFailed { message } => Self::HelperFailed { message },
            KernelEnd::StartFailed(StartProblem::NoInternet) => Self::NoInternet,
            KernelEnd::StartFailed(StartProblem::UvFailed { message }) => {
                Self::UvFailed { message }
            }
            KernelEnd::StartFailed(StartProblem::PythonFailed { message }) => {
                Self::PythonFailed { message }
            }
            KernelEnd::StartFailed(StartProblem::FolderMissing) => Self::FolderMissing,
            KernelEnd::StartFailed(StartProblem::TimedOut) => Self::TimedOut,
        }
    }
}

/// One Python of a notebook, handed to the task that carries its events
struct PythonFeed {
    /// Relative to the opened folder, for the event `ready`
    environment_folder: String,
    output: KernelOutput,
    watch: KernelWatch,
}

/// What a notebook knows between its requests
#[derive(Default)]
struct NotebookPython {
    /// The last search, which a run, a pick, and a restart read
    search: Option<EnvironmentSearch>,
    /// The Python that runs or starts; one that has ended counts as none
    kernel: Option<NotebookKernel>,
}

/// One notebook of a window; dropping it ends the carrying task, whose dropped output stops the
/// Python
pub(crate) struct NotebookSession {
    pub(crate) number: u32,
    /// The stream that `close_stream` names to close the notebook
    pub(crate) stream_number: u32,
    /// The notebook's path in the folder, which a second `open_notebook` of the same path finds
    pub(crate) path: String,
    place: NotebookPlace,
    /// The server as the settings keep it, or none for this computer
    host: Option<String>,
    /// Held by each request of the notebook, so two requests never start two Pythons
    python: AsyncMutex<NotebookPython>,
    /// Set once, so a run that was on its way when the notebook closed starts nothing
    is_closed: AtomicBool,
    feed_sender: mpsc::Sender<PythonFeed>,
    event_receiver: Arc<AsyncMutex<mpsc::Receiver<NotebookEvent>>>,
    #[expect(dead_code, reason = "held only because dropping it ends the carrying")]
    carry_task: JoinSet<()>,
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK SESSION MANAGER
//////////////////////////////////////////////////////////////////////

impl NotebookSession {
    /// - Keeps a notebook of the open folder, and starts the task that carries its events
    /// - Starts no Python
    ///
    /// # Arguments
    /// - `number`: the number that every request of the page names
    /// - `stream_number`: the stream whose end closes the notebook
    /// - `path`: the notebook inside the opened folder
    /// - `place`: the same for the runner, with the connection of a remote folder
    /// - `host`: the server, or `None` for this computer
    /// - `streams`: where the changes of the Python's state go
    ///
    /// # Returns
    /// - the notebook
    ///
    /// # Example
    /// - Input: `notebooks/prices.ipynb` as number 1
    /// - Output: a notebook with no search and no Python
    pub(crate) fn new(
        number: u32,
        stream_number: u32,
        path: String,
        place: NotebookPlace,
        host: Option<String>,
        streams: Arc<NoticeStreams>,
    ) -> Self {
        let (feed_sender, feed_receiver) = mpsc::channel(PYTHON_FEED_ROOM);
        let (event_sender, event_receiver) = mpsc::channel(NOTEBOOK_EVENT_ROOM);
        let mut carry_task = JoinSet::new();
        carry_task.spawn(carry_notebook_events(
            number,
            feed_receiver,
            event_sender,
            streams,
        ));
        Self {
            number,
            stream_number,
            path,
            place,
            host,
            python: AsyncMutex::default(),
            is_closed: AtomicBool::new(false),
            feed_sender,
            event_receiver: Arc::new(AsyncMutex::new(event_receiver)),
            carry_task,
        }
    }

    /// - Searches the environments of the notebook, and keeps the search for its runs
    ///
    /// # Arguments
    /// - `bridge`: the bridge, whose settings hold the operator's pick
    /// - `runner`: the runner of the window
    ///
    /// # Returns
    /// - the environments, with the folder that a run would use
    ///
    /// # Errors
    /// - `CallError::ConnectionLost` or `CallError::NotConnected` for a server that is away
    /// - the errors of a search
    ///
    /// # Example
    /// - Input: a notebook in a project after `uv sync`
    /// - Output: one environment, and its folder as the used one
    pub(crate) async fn search(
        &self,
        bridge: &Bridge,
        runner: &NotebookRunner,
    ) -> Result<NotebookEnvironments, CallError> {
        let mut python = self.python.lock().await;
        self.search_held(&mut python, bridge, runner).await
    }

    /// - Keeps the operator's pick in the settings, and stops a Python that runs in another
    ///   environment
    ///
    /// # Arguments
    /// - `bridge`: the bridge
    /// - `environment_folder`: a folder of the last search
    ///
    /// # Errors
    /// - `CallError::EnvironmentGone` for a folder that the last search does not list
    /// - `CallError::EnvironmentBroken` for one with no Python
    /// - `CallError::Failed` when the settings cannot be saved
    ///
    /// # Example
    /// - Input: the opened folder, while Python runs in `notebooks`
    /// - Output: no Python, and the next run in the environment of the opened folder
    pub(crate) async fn pick(
        &self,
        bridge: &Bridge,
        environment_folder: &str,
    ) -> Result<(), CallError> {
        let mut python = self.python.lock().await;
        let environment = python
            .search
            .iter()
            .flat_map(|search| &search.environment_list)
            .find(|environment| environment.folder == environment_folder)
            .ok_or_else(|| CallError::EnvironmentGone {
                folder: environment_folder.to_owned(),
            })?;
        if environment.is_broken {
            return Err(CallError::EnvironmentBroken {
                folder: environment_folder.to_owned(),
            });
        }
        let choice = NotebookChoice {
            host: self.host.clone(),
            notebook_path: full_path(&self.place.root_path, &self.path),
            environment_folder: full_path(&self.place.root_path, environment_folder),
        };
        bridge
            .with_settings(move |settings| settings.set_notebook_choice(choice))
            .await??;
        if let Some(kernel) = python
            .kernel
            .take_if(|kernel| kernel.environment_folder() != environment_folder)
        {
            kernel.stop().await;
        }
        Ok(())
    }

    /// - Queues one cell, and starts the Python first when none runs
    ///
    /// # Arguments
    /// - `bridge`: the bridge
    /// - `runner`: the runner of the window
    /// - `cell_id`: names the cell in every event of its run
    /// - `code`: the code of the cell
    ///
    /// # Errors
    /// - `CallError::NoEnvironment`, `CallError::UvMissing`, or `CallError::TooManyPythons` when no
    ///   Python can start
    /// - `CallError::NotebookGone` when the notebook has closed
    /// - `CallError::PythonEnded` when the Python ended while the cell was on its way
    ///
    /// # Example
    /// - Input: the cell `a1` in a notebook that has not run yet
    /// - Output: a Python that starts, and then runs `a1`
    pub(crate) async fn run(
        &self,
        bridge: &Bridge,
        runner: &NotebookRunner,
        cell_id: &str,
        code: &str,
    ) -> Result<(), CallError> {
        let mut python = self.python.lock().await;
        let present = python.kernel.clone().filter(NotebookKernel::is_running);
        let outcome = match present {
            Some(kernel) => kernel.run(cell_id, code).await,
            None => Err(NotebookError::KernelEnded),
        };
        // a Python that has just ended is replaced, as if the run had come a moment later
        match outcome {
            Err(NotebookError::KernelEnded) => {
                let kernel = self.start_held(&mut python, bridge, runner).await?;
                Ok(kernel.run(cell_id, code).await?)
            }
            outcome => Ok(outcome?),
        }
    }

    /// - Interrupts the running cell, when a Python runs
    ///
    /// # Errors
    /// - none, since a Python that has ended runs no cell
    ///
    /// # Example
    /// - Input: a notebook whose cell sleeps
    /// - Output: the cell ends with an error output
    pub(crate) async fn interrupt(&self) -> Result<(), CallError> {
        let kernel = self.python.lock().await.kernel.clone();
        match kernel {
            Some(kernel) => match kernel.interrupt().await {
                Err(NotebookError::KernelEnded) | Ok(()) => Ok(()),
                Err(err) => Err(err.into()),
            },
            None => Ok(()),
        }
    }

    /// - Searches again, then restarts the Python in the same environment or starts a fresh one
    ///
    /// # Arguments
    /// - `bridge`: the bridge
    /// - `runner`: the runner of the window
    ///
    /// # Returns
    /// - the new search
    ///
    /// # Errors
    /// - the errors of a search and of a start
    ///
    /// # Example
    /// - Input: a notebook whose Python died
    /// - Output: a fresh Python with no variables
    pub(crate) async fn restart(
        &self,
        bridge: &Bridge,
        runner: &NotebookRunner,
    ) -> Result<NotebookEnvironments, CallError> {
        let mut python = self.python.lock().await;
        let environments = self.search_held(&mut python, bridge, runner).await?;
        let present = python.kernel.clone().filter(NotebookKernel::is_running);
        let is_restarted = match present {
            Some(kernel)
                if Some(kernel.environment_folder()) == environments.used_folder.as_deref() =>
            {
                kernel.restart().await.is_ok()
            }
            Some(kernel) => {
                kernel.stop().await;
                false
            }
            None => false,
        };
        if !is_restarted {
            self.start_held(&mut python, bridge, runner).await?;
        }
        Ok(environments)
    }

    /// - Ends the Python, and returns once it has ended
    ///
    /// # Example
    /// - Input: a notebook whose Python is still starting
    /// - Output: no Python; the next run starts one
    pub(crate) async fn stop_python(&self) {
        if let Some(kernel) = self.python.lock().await.kernel.take() {
            kernel.stop().await;
        }
    }

    /// - Closes the notebook for good: ends its Python, and lets no late run start another
    ///
    /// # Example
    /// - Input: a notebook whose tab closes while its first run is on its way
    /// - Output: no Python left
    pub(crate) async fn close(&self) {
        self.is_closed.store(true, Ordering::SeqCst);
        self.stop_python().await;
    }

    /// - Gives the place where the events arrive, which outlives a lock of the window
    ///
    /// # Returns
    /// - the receiver, which ends once the notebook is dropped
    ///
    /// # Example
    /// - Input: a notebook whose cell printed a line
    /// - Output: a receiver that holds `RunStarted` and `Output`
    pub(crate) fn events(&self) -> Arc<AsyncMutex<mpsc::Receiver<NotebookEvent>>> {
        Arc::clone(&self.event_receiver)
    }

    /// - Runs a search and keeps it, under the lock that the caller holds
    ///
    /// # Arguments
    /// - `python`: what the notebook knows
    /// - `bridge`: the bridge
    /// - `runner`: the runner of the window
    ///
    /// # Returns
    /// - the search for the page
    ///
    /// # Errors
    /// - the errors of a search
    ///
    /// # Example
    /// - Input: a project whose environment was made since the last search
    /// - Output: that environment as the used one
    async fn search_held(
        &self,
        python: &mut NotebookPython,
        bridge: &Bridge,
        runner: &NotebookRunner,
    ) -> Result<NotebookEnvironments, CallError> {
        let search = runner.search_environments(&self.place).await?;
        let used_folder = self.used_folder(bridge, &search).await?;
        let environments = NotebookEnvironments {
            host: self.host.clone(),
            environment_list: search.environment_list.iter().map(Into::into).collect(),
            used_folder,
            fix: search.fix.as_ref().map(Into::into),
            first_folder: search.first_folder.clone(),
            has_uv: search.uv_path.is_some(),
        };
        python.search = Some(search);
        Ok(environments)
    }

    /// - Starts a Python in the folder that a run uses, under the lock that the caller holds
    /// - Searches first when the notebook was never searched
    ///
    /// # Arguments
    /// - `python`: what the notebook knows
    /// - `bridge`: the bridge
    /// - `runner`: the runner of the window
    ///
    /// # Returns
    /// - the Python, whose events the carrying task passes on
    ///
    /// # Errors
    /// - `CallError::NoEnvironment` when none can run
    /// - `CallError::NotebookGone` when the notebook has closed
    /// - the errors of a start
    ///
    /// # Example
    /// - Input: a notebook with one environment
    /// - Output: a Python that starts there
    async fn start_held(
        &self,
        python: &mut NotebookPython,
        bridge: &Bridge,
        runner: &NotebookRunner,
    ) -> Result<NotebookKernel, CallError> {
        if self.is_closed.load(Ordering::SeqCst) {
            return Err(CallError::NotebookGone);
        }
        if python.search.is_none() {
            self.search_held(python, bridge, runner).await?;
        }
        let search = python.search.as_ref().ok_or(CallError::NoEnvironment)?;
        let folder = self
            .used_folder(bridge, search)
            .await?
            .ok_or(CallError::NoEnvironment)?;
        let (kernel, output) = runner
            .start_kernel(self.place.clone(), search, &folder)
            .await?;
        let feed = PythonFeed {
            environment_folder: folder,
            output,
            watch: kernel.watch(),
        };
        self.feed_sender
            .send(feed)
            .await
            .map_err(|_| CallError::NotebookGone)?;
        tracing::info!(notebook_number = self.number, "notebook_python_started");
        python.kernel = Some(kernel.clone());
        Ok(kernel)
    }

    /// - Finds the folder that a run uses: the operator's pick while it can run, else the nearest
    ///   environment that can
    ///
    /// # Arguments
    /// - `bridge`: the bridge, whose settings hold the pick
    /// - `search`: the search
    ///
    /// # Returns
    /// - the folder relative to the opened folder, or `None` when no environment can run
    ///
    /// # Errors
    /// - `CallError::Failed` when the program is ending
    ///
    /// # Example
    /// - Input: a pick whose `.venv` was deleted since, and an environment above it
    /// - Output: the folder of the one above
    async fn used_folder(
        &self,
        bridge: &Bridge,
        search: &EnvironmentSearch,
    ) -> Result<Option<String>, CallError> {
        let host = self.host.clone();
        let notebook_path = full_path(&self.place.root_path, &self.path);
        let picked = bridge
            .with_settings(move |settings| {
                settings.notebook_choice(host.as_deref(), &notebook_path)
            })
            .await?;
        let usable = || {
            search
                .environment_list
                .iter()
                .filter(|environment| !environment.is_broken)
        };
        Ok(usable()
            .find(|environment| {
                let folder = full_path(&self.place.root_path, &environment.folder);
                picked.as_ref() == Some(&folder)
            })
            .or_else(|| usable().next())
            .map(|environment| environment.folder.clone()))
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the full path of something inside the opened folder, as the settings keep it
///
/// # Arguments
/// - `root_path`: the full path of the opened folder
/// - `path`: the path inside it; empty for the opened folder itself
///
/// # Returns
/// - the full path
///
/// # Example
/// - Input: `/srv/research` and `notebooks`
/// - Output: `/srv/research/notebooks`
fn full_path(root_path: &str, path: &str) -> String {
    if path.is_empty() {
        root_path.to_owned()
    } else {
        format!("{}/{path}", root_path.trim_end_matches('/'))
    }
}

/// - Tells whether a text can be the id of a cell
///
/// # Arguments
/// - `cell_id`: the text
///
/// # Returns
/// - whether it has 1 to 64 letters, digits, `-`, or `_`
///
/// # Example
/// - Input: `a1b2c3d4`, and then `a b`
/// - Output: `true`, and then `false`
fn is_cell_id(cell_id: &str) -> bool {
    (1..=MAX_CELL_ID_CHARS).contains(&cell_id.len())
        && cell_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

//////////////////////////////////////////////////////////////////////
// CARRY NOTEBOOK EVENTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Puts an event of the runner into the form of the contract
///
/// # Arguments
/// - `event`: the event
/// - `environment_folder`: the environment of its Python, which `Ready` names
///
/// # Returns
/// - the event for the page
///
/// # Example
/// - Input: `Done` of the cell `a1` with run number 3
/// - Output: `RunDone` with `outcome: "ok"`
fn to_notebook_event(event: KernelEvent, environment_folder: &str) -> NotebookEvent {
    match event {
        KernelEvent::Ready { python_version } => NotebookEvent::Ready {
            python_version,
            environment_folder: environment_folder.to_owned(),
        },
        KernelEvent::Started {
            cell_id,
            run_number,
        } => NotebookEvent::RunStarted {
            cell_id,
            run_number,
        },
        KernelEvent::Output { cell_id, output } => NotebookEvent::Output { cell_id, output },
        KernelEvent::Cleared { cell_id } => NotebookEvent::Cleared { cell_id },
        KernelEvent::Done {
            cell_id,
            run_number,
            status,
        } => NotebookEvent::RunDone {
            cell_id,
            run_number,
            outcome: status.into(),
        },
        KernelEvent::StopIgnored { cell_id } => NotebookEvent::StopIgnored { cell_id },
        KernelEvent::Restarted => NotebookEvent::Restarted,
        KernelEvent::Ended(end) => NotebookEvent::Ended { end: end.into() },
    }
}

/// - Passes the events of each Python of a notebook on in order, and its state at once
/// - Takes the next Python only after the end of the one before, so their events never mix
///
/// # Arguments
/// - `notebook_number`: names the notebook in each notice
/// - `feed_receiver`: the Pythons, one after another
/// - `event_sender`: takes the events for the page
/// - `streams`: takes the notices
///
/// # Example
/// - Input: a Python that runs a cell while the page reads nothing
/// - Output: the notices `starting`, `idle`, and `busy`, and events that wait
async fn carry_notebook_events(
    notebook_number: u32,
    mut feed_receiver: mpsc::Receiver<PythonFeed>,
    event_sender: mpsc::Sender<NotebookEvent>,
    streams: Arc<NoticeStreams>,
) {
    let tell_state = |state: KernelState| {
        streams.send(&Notice::NotebookPythonChanged {
            notebook_number,
            state: state.into(),
        });
    };
    while let Some(mut feed) = feed_receiver.recv().await {
        // the watch reports changes only, and each Python begins with its start
        tell_state(KernelState::Starting);
        let mut held_event = None;
        let mut is_watching = true;
        loop {
            tokio::select! {
                permit = event_sender.reserve(), if held_event.is_some() => {
                    match (permit, held_event.take()) {
                        (Ok(permit), Some(event)) => permit.send(event),
                        _ => return,
                    }
                }
                event = feed.output.next_event(), if held_event.is_none() => match event {
                    Some(event) => {
                        held_event = Some(to_notebook_event(event, &feed.environment_folder));
                    }
                    None => break,
                },
                state = feed.watch.next_change(), if is_watching => match state {
                    Some(state) => tell_state(state),
                    None => is_watching = false,
                },
            }
        }
        while let Some(state) = feed.watch.next_change().await {
            tell_state(state);
        }
    }
}

//////////////////////////////////////////////////////////////////////
// OPEN NOTEBOOK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Finds the place of a notebook in the window's own folder
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the folder and the path
///
/// # Returns
/// - the folder, and the place with the window's connection for a remote folder
///
/// # Errors
/// - `CallError::NotANotebook` for a name that does not end in `.ipynb`
/// - `CallError::FolderNotOpen` or `CallError::BadPath`
///
/// # Example
/// - Input: `notebooks/prices.ipynb` of the open folder
/// - Output: the place of that notebook
fn on_find_place(
    window: &Window,
    args: &EntryArgs,
) -> Result<(Arc<OpenFolder>, NotebookPlace), CallError> {
    let (folder, path) = find_entry(window, args)?;
    if !path
        .as_str()
        .to_ascii_lowercase()
        .ends_with(NOTEBOOK_EXTENSION)
    {
        return Err(CallError::NotANotebook);
    }
    let connection = match folder.source.host() {
        Some(_) => Some(
            window
                .connection()
                .ok_or(CallError::NotConnected)?
                .connection
                .clone(),
        ),
        None => None,
    };
    let place = NotebookPlace {
        root_path: folder.source.root_path().to_owned(),
        notebook_path: path.as_str().to_owned(),
        connection,
    };
    Ok((folder, place))
}

/// - Opens a notebook of the window's folder, and starts no Python
/// - The one that the window had open at the same path closes, as when its tab loads again
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the folder and the path
/// - `sink`: the stream, whose end closes the notebook
///
/// # Errors
/// - the errors of `on_find_place`
///
/// # Example
/// - Input: `notebooks/prices.ipynb`
/// - Output: the message `started` with the number of the notebook
pub(crate) async fn open_notebook(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    sink: StreamSink<NotebookMessage>,
) -> Result<(), CallError> {
    let (folder, place) = on_find_place(window, &args)?;
    let notebook_number = bridge.next_notebook_number();
    let notebook = Arc::new(NotebookSession::new(
        notebook_number,
        sink.number(),
        place.notebook_path.clone(),
        place,
        folder.source.host().map(str::to_owned),
        Arc::clone(&window.streams),
    ));
    if let Some(old_notebook) = window.add_notebook(args.folder_number, notebook)? {
        bridge.close_later(
            LeftWork {
                notebook_list: vec![old_notebook],
                ..LeftWork::default()
            },
            None,
        );
    }
    sink.send(&NotebookMessage::Started { notebook_number });
    Ok(())
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Lists the environments of a notebook, and keeps the search for its runs
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the number of the notebook
///
/// # Returns
/// - the environments, nearest first
///
/// # Errors
/// - `CallError::NotebookGone` for a notebook that this window does not have
/// - the errors of a search
///
/// # Example
/// - Input: a notebook in a project after `uv sync`
/// - Output: one environment with its name and Python version
pub(crate) async fn search_notebook_environments(
    bridge: &Bridge,
    window: &Window,
    args: NotebookArgs,
    (): (),
) -> Reply<NotebookEnvironments> {
    let notebook = window.notebook(args.notebook_number)?;
    let environments = notebook.search(bridge, &window.notebook_runner).await?;
    Ok((environments, ()))
}

/// - Keeps the environment picked for a notebook
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the notebook, and a folder of its last search
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::NotebookGone`, and the errors of `NotebookSession::pick`
///
/// # Example
/// - Input: the environment of the opened folder
/// - Output: the next run starts there
pub(crate) async fn pick_notebook_environment(
    bridge: &Bridge,
    window: &Window,
    args: NotebookPickArgs,
    (): (),
) -> Reply<()> {
    let notebook = window.notebook(args.notebook_number)?;
    notebook.pick(bridge, &args.environment_folder).await?;
    Ok(((), ()))
}

/// - Queues one cell, and starts the Python of its notebook first when none runs
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the notebook and the cell
/// - `code`: the code of the cell
///
/// # Returns
/// - nothing, once the cell is queued
///
/// # Errors
/// - `CallError::BadCall` for a text that is no cell id
/// - `CallError::TooLarge` for code over `MAX_CELL_CODE_BYTE_COUNT`
/// - `CallError::NotebookGone`, and the errors of `NotebookSession::run`
///
/// # Example
/// - Input: the cell `a1` with `1 + 2`
/// - Output: the events of its run
pub(crate) async fn run_notebook_cell(
    bridge: &Bridge,
    window: &Window,
    args: NotebookCellArgs,
    code: String,
) -> Reply<()> {
    if !is_cell_id(&args.cell_id) {
        return Err(CallError::bad_call("the text is no id of a cell"));
    }
    if code.len() > MAX_CELL_CODE_BYTE_COUNT {
        return Err(CallError::TooLarge {
            byte_count: code.len() as u64,
            max_byte_count: MAX_CELL_CODE_BYTE_COUNT as u64,
        });
    }
    let notebook = window.notebook(args.notebook_number)?;
    notebook
        .run(bridge, &window.notebook_runner, &args.cell_id, &code)
        .await?;
    Ok(((), ()))
}

/// - Interrupts the running cell of a notebook
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the number of the notebook
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::NotebookGone` for a notebook that this window does not have
///
/// # Example
/// - Input: a notebook whose cell sleeps
/// - Output: `RunDone` with `outcome: "error"`
pub(crate) async fn stop_notebook_cell(
    _: &Bridge,
    window: &Window,
    args: NotebookArgs,
    (): (),
) -> Reply<()> {
    window
        .notebook(args.notebook_number)?
        .interrupt()
        .await
        .map(|()| ((), ()))
}

/// - Searches again, and starts the Python of a notebook afresh
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the number of the notebook
///
/// # Returns
/// - the new search
///
/// # Errors
/// - `CallError::NotebookGone`, and the errors of `NotebookSession::restart`
///
/// # Example
/// - Input: a notebook whose cell ignores Stop
/// - Output: a fresh Python, whose run numbers start from 1
pub(crate) async fn restart_notebook_python(
    bridge: &Bridge,
    window: &Window,
    args: NotebookArgs,
    (): (),
) -> Reply<NotebookEnvironments> {
    let notebook = window.notebook(args.notebook_number)?;
    let environments = notebook.restart(bridge, &window.notebook_runner).await?;
    Ok((environments, ()))
}

/// - Ends the Python of a notebook, and keeps the notebook open
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the number of the notebook
///
/// # Returns
/// - nothing, once the Python has ended
///
/// # Errors
/// - `CallError::NotebookGone` for a notebook that this window does not have
///
/// # Example
/// - Input: a notebook whose Python is still starting
/// - Output: no Python
pub(crate) async fn close_notebook_python(
    _: &Bridge,
    window: &Window,
    args: NotebookArgs,
    (): (),
) -> Reply<()> {
    let notebook = window.notebook(args.notebook_number)?;
    notebook.stop_python().await;
    Ok(((), ()))
}

/// - Waits for the first event of a notebook, and hands over every event that waits
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the number of the notebook
///
/// # Returns
/// - the events in their order, at least one
///
/// # Errors
/// - `CallError::NotebookGone` for a notebook that this window does not have, also when it closes
///   during the wait
///
/// # Example
/// - Input: a notebook whose cell printed a line
/// - Output: `RunStarted` and `Output`
pub(crate) async fn read_notebook_events(
    _: &Bridge,
    window: &Window,
    args: NotebookArgs,
    (): (),
) -> Reply<Vec<NotebookEvent>> {
    let events = window.notebook(args.notebook_number)?.events();
    let mut receiver = events.lock().await;
    let mut event_list = Vec::new();
    receiver
        .recv_many(&mut event_list, NOTEBOOK_EVENT_ROOM)
        .await;
    if event_list.is_empty() {
        Err(CallError::NotebookGone)
    } else {
        Ok((event_list, ()))
    }
}
