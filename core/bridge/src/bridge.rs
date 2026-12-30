//! bridge.rs — the windows of the program, and the one door that every call passes
//! - A call is answered only after its secret was checked, whatever it asks for
//! - No call runs on the thread of the window

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    borrow::Cow,
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU32, Ordering},
    },
};

use tauri::{
    Runtime,
    async_runtime::{self, JoinHandle},
    ipc::{Invoke, InvokeBody, InvokeMessage, JavaScriptChannelId, Response},
};
use tokio::{
    sync::{Mutex as AsyncMutex, MutexGuard as AsyncMutexGuard, RwLock, RwLockReadGuard, oneshot},
    task::JoinSet,
};

use browser_copies::{BrowserCopies, Opener};
use documents::RecoveryStore;
use notebook_runner::NotebookRunner;
use settings::SettingsStore;
use ssh_connection::{SshConnection, SshFiles, SshOptions};

use crate::{
    Error,
    call_error::CallError,
    contract::{CHANNEL_HEADER, Notice, SECRET_HEADER, run_call},
    window::{FirstView, LeftWork, Window, WindowSecret},
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What the program does for the bridge, since only the program owns its windows
pub trait WindowHost: Send + Sync + 'static {
    /// - Shows the folder dialog of the system over a window
    ///
    /// # Arguments
    /// - `window_label`: the window
    /// - `answer`: takes the picked folder, or `None` when the operator cancels; dropping it cancels
    ///
    /// # Example
    /// - Input: `main`
    /// - Output: the dialog shows, and `answer` gets `/srv/site` later
    fn pick_folder(&self, window_label: &str, answer: oneshot::Sender<Option<PathBuf>>);

    /// - Opens a new window with a label that no window of this run has had
    /// - Calls `Bridge::add_window` with the view, which only the bridge reads
    ///
    /// # Arguments
    /// - `first_view`: what the window shows first
    /// - `answer`: told once the window is there; dropping it says that it could not be opened
    ///
    /// # Example
    /// - Input: `FirstView::Connect`
    /// - Output: a second window with the steps to a server
    fn open_window(&self, first_view: FirstView, answer: oneshot::Sender<()>);

    /// - Shows a title on a window
    ///
    /// # Arguments
    /// - `window_label`: the window
    /// - `title`: plain text, which can hold any name of a folder
    ///
    /// # Example
    /// - Input: `main` and `site — Folio`
    /// - Output: the window list of the system names the folder
    fn set_title(&self, window_label: &str, title: &str);

    /// - Closes a window without asking its page again
    ///
    /// # Arguments
    /// - `window_label`: the window
    ///
    /// # Example
    /// - Input: `main`
    /// - Output: the window is gone
    fn close_window(&self, window_label: &str);
}

/// Which program a terminal of a folder on this computer starts
#[derive(Debug, Clone, Default)]
pub enum LocalShell {
    /// The operator's own shell
    #[default]
    Operator,
    /// A program of a test's choice, so no test reads or writes the operator's shell files
    Program {
        program: PathBuf,
        argument_list: Vec<String>,
        environment_list: Vec<(String, String)>,
    },
}

/// Everything the bridge passes calls on to
pub struct BridgeParts {
    pub settings: SettingsStore,
    pub recovery: RecoveryStore,
    pub browser_copies: BrowserCopies,
    /// Opens web and mail addresses
    pub opener: Opener,
    /// The password helper and the SSH files that every login of the program uses
    pub ssh: SshOptions,
    /// Set by the program and its tests only; no call of a page reaches it
    pub local_shell: LocalShell,
    /// Takes the place of the system trash; set by a test only, so none fills the operator's trash
    pub trash_folder: Option<PathBuf>,
    /// Where the notebook Pythons of this computer write their bytecode, inside a cache folder
    pub bytecode_folder: PathBuf,
    pub host: Box<dyn WindowHost>,
}

impl BridgeParts {
    /// - Opens the parts that the program runs with, on Folio's own folders and the operator's
    ///   SSH files
    /// - The running program is the password helper of every login
    ///
    /// # Arguments
    /// - `host`: what the program does for its windows
    /// - `bytecode_folder`: where the notebook Pythons of this computer write their bytecode
    ///
    /// # Returns
    /// - the parts, which the program may change for a test before it makes the bridge
    ///
    /// # Errors
    /// - `Error::Settings`, `Error::Documents`, or `Error::BrowserCopies` when the operating
    ///   system names no folder for them
    /// - `Error::ProgramPath` when the path of the running program cannot be found
    ///
    /// # Example
    /// - Input: the host of the program
    /// - Output: parts on the settings, recovery, and copies folders of the operator
    pub fn open_default(
        host: Box<dyn WindowHost>,
        bytecode_folder: PathBuf,
    ) -> Result<Self, Error> {
        Ok(Self {
            settings: SettingsStore::open_default()?,
            recovery: RecoveryStore::open_default()?,
            browser_copies: BrowserCopies::open_default()?,
            opener: Opener::system(),
            ssh: SshOptions {
                helper_program: std::env::current_exe().map_err(Error::ProgramPath)?,
                files: SshFiles::operator(),
            },
            local_shell: LocalShell::Operator,
            trash_folder: None,
            bytecode_folder,
            host,
        })
    }
}

/// What the clones of one `Bridge` share
struct SharedBridge {
    parts: BridgeParts,
    window_map: Mutex<BTreeMap<String, Arc<Window>>>,
    folder_count: AtomicU32,
    terminal_count: AtomicU32,
    pdf_count: AtomicU32,
    notebook_count: AtomicU32,
    /// Held from a change of the settings to the last notice about it
    settings_turn: AsyncMutex<()>,
    /// Held for reading by each call that may write a file
    save_lock: RwLock<()>,
    /// Shells and connections that are closing, which the program waits for before it ends
    closing_list: Mutex<Vec<JoinHandle<()>>>,
}

//////////////////////////////////////////////////////////////////////
// BRIDGE MANAGER
//////////////////////////////////////////////////////////////////////

/// The one bridge of the program; a clone is cheap and means the same bridge
#[derive(Clone)]
pub struct Bridge {
    shared: Arc<SharedBridge>,
}

impl Bridge {
    /// - Makes a bridge with no window
    ///
    /// # Arguments
    /// - `parts`: what the calls are passed on to
    ///
    /// # Returns
    /// - the bridge
    ///
    /// # Example
    /// - Input: stores in a temporary folder
    /// - Output: a bridge that never touches the operator's own files
    pub fn new(parts: BridgeParts) -> Self {
        Self {
            shared: Arc::new(SharedBridge {
                parts,
                window_map: Mutex::default(),
                folder_count: AtomicU32::new(0),
                terminal_count: AtomicU32::new(0),
                pdf_count: AtomicU32::new(0),
                notebook_count: AtomicU32::new(0),
                settings_turn: AsyncMutex::default(),
                save_lock: RwLock::default(),
                closing_list: Mutex::default(),
            }),
        }
    }

    /// - Lets a window call, from now on and only with its new secret
    /// - Comes before the window is built, because its page calls at once
    ///
    /// # Arguments
    /// - `window_label`: the name that Tauri knows the window by, which no window of this run has had
    /// - `first_view`: what the window shows first
    ///
    /// # Returns
    /// - the secret, whose script goes into the window
    ///
    /// # Errors
    /// - `Error::NoRandomBytes` when the operating system gives no random bytes
    ///
    /// # Example
    /// - Input: `main` and `FirstView::Start`
    /// - Output: a secret that works for `main` alone
    pub fn add_window(
        &self,
        window_label: &str,
        first_view: FirstView,
    ) -> Result<WindowSecret, Error> {
        let secret = WindowSecret::random()?;
        let window = Arc::new(Window::new(
            window_label,
            secret.clone(),
            first_view,
            NotebookRunner::new(self.shared.parts.bytecode_folder.clone()),
        ));
        self.lock_windows().insert(window_label.to_owned(), window);
        Ok(secret)
    }

    /// - Forgets a window that is closed, with everything it holds: its secret, folder, streams,
    ///   shell, and connection; every other window goes on as before
    /// - The shell and the connection close in the background, and `close_connections` waits for
    ///   them
    ///
    /// # Arguments
    /// - `window_label`: the window
    ///
    /// # Example
    /// - Input: `main`
    /// - Output: no call for `main` is answered any more
    pub fn remove_window(&self, window_label: &str) {
        let window = self.lock_windows().remove(window_label);
        if let Some(window) = window {
            self.close_window_work(&window);
        }
    }

    /// - Sends a notice to the page of a window
    ///
    /// # Arguments
    /// - `window_label`: the window
    /// - `notice`: the notice
    ///
    /// # Returns
    /// - whether a page listens; when none does, nobody will answer `Notice::CloseRequested`
    ///
    /// # Example
    /// - Input: `main` and `Notice::CloseRequested`
    /// - Output: `true`, and the page saves its edits
    pub fn send_notice(&self, window_label: &str, notice: &Notice) -> bool {
        let window = self.lock_windows().get(window_label).cloned();
        window.is_some_and(|window| window.streams.send(notice))
    }

    /// - Waits until no call is writing a file, which the program does before it ends
    /// - Called once every window is closed, since a later save has to wait for it
    ///
    /// # Example
    /// - Input: a save that is halfway
    /// - Output: returns when the save has ended
    pub async fn wait_for_saves(&self) {
        drop(self.shared.save_lock.write().await);
    }

    /// - Closes the shell and the connection of every window, and waits until each has ended
    /// - Called once when the program ends, after `wait_for_saves`
    ///
    /// # Example
    /// - Input: one window logged in to `web-01`, and one closed window whose shell is ending
    /// - Output: returns once the shells and the SSH programs have ended
    pub async fn close_connections(&self) {
        let window_list: Vec<Arc<Window>> = self.lock_windows().values().cloned().collect();
        for window in window_list {
            self.close_window_work(&window);
        }
        let closing_list = std::mem::take(&mut *lock_whole(&self.shared.closing_list));
        for closing in closing_list {
            if let Err(err) = closing.await {
                tracing::warn!(error = %err, "connection_not_closed");
            }
        }
    }

    /// - Deletes old browser copies, which the program does once when it starts
    /// - A failure is logged, since nothing depends on it
    ///
    /// # Example
    /// - Input: a folder with one copy from last week
    /// - Output: the copy is gone
    pub async fn delete_old_copies(&self) {
        match self.shared.parts.browser_copies.delete_old_copies().await {
            Ok(deleted_count) => tracing::info!(deleted_count, "old_copies_deleted"),
            Err(err) => tracing::warn!(error = %err, "old_copies_not_deleted"),
        }
    }

    /// - Gives the function that Tauri calls for every call of every window
    /// - It returns at once, and the work goes on away from the window's thread
    ///
    /// # Returns
    /// - the handler, for `tauri::Builder::invoke_handler`
    ///
    /// # Example
    /// - Input: a call of `load_window` with the right secret
    /// - Output: the page gets the packet of a `WindowStart`
    pub fn invoke_handler<R: Runtime>(&self) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
        let bridge = self.clone();
        move |invoke| {
            let bridge = bridge.clone();
            tauri::async_runtime::spawn(async move {
                let Invoke {
                    message, resolver, ..
                } = invoke;
                match bridge.answer(&message).await {
                    Ok(packet) => resolver.resolve(Response::new(packet)),
                    Err(err) => {
                        tracing::warn!(
                            window = %message.webview_ref().label(),
                            call = ?message.command(),
                            error = %err.log_form(),
                            "call_failed"
                        );
                        resolver.reject(err);
                    }
                }
            });
            true
        }
    }

    /// - Checks the secret of a call, and only then reads and runs it
    ///
    /// # Arguments
    /// - `message`: the call as Tauri gives it
    ///
    /// # Returns
    /// - the packet of the answer
    ///
    /// # Errors
    /// - `CallError::NotAllowed` for a wrong or missing secret, or an unknown window
    /// - `CallError::BadCall` when the call does not fit the contract
    /// - the error of the request
    ///
    /// # Example
    /// - Input: a call with the secret of another window
    /// - Output: `CallError::NotAllowed`
    async fn answer<R: Runtime>(&self, message: &InvokeMessage<R>) -> Result<Vec<u8>, CallError> {
        let header = |name| {
            message
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
        };
        let window = self
            .lock_windows()
            .get(message.webview_ref().label())
            .cloned()
            .filter(|window| header(SECRET_HEADER).is_some_and(|text| window.secret.matches(text)))
            .ok_or(CallError::NotAllowed)?;
        // Tauri falls back to a list of numbers when its faster way is blocked
        let packet: Cow<'_, [u8]> = match message.payload() {
            InvokeBody::Raw(packet) => packet.into(),
            InvokeBody::Json(value) => serde_json::from_value::<Vec<u8>>(value.clone())
                .map_err(|_| CallError::bad_call("the call holds no packet"))?
                .into(),
        };
        let channel = header(CHANNEL_HEADER)
            .and_then(|text| text.parse::<JavaScriptChannelId>().ok())
            .map(|id| id.channel_on(message.webview()));
        run_call(self, &window, message.command(), &packet, channel).await
    }

    /// - Gives what the calls are passed on to
    ///
    /// # Returns
    /// - the parts the bridge was made with
    ///
    /// # Example
    /// - Input: a request that opens an address
    /// - Output: the parts, whose `opener` opens it
    pub(crate) fn parts(&self) -> &BridgeParts {
        &self.shared.parts
    }

    /// - Works on the settings file away from the async threads, since that blocks
    ///
    /// # Arguments
    /// - `work`: what to do with the store
    ///
    /// # Returns
    /// - what the work returned
    ///
    /// # Errors
    /// - `CallError::Failed` when the program is ending
    ///
    /// # Example
    /// - Input: `SettingsStore::load`
    /// - Output: the settings
    pub(crate) async fn with_settings<T: Send + 'static>(
        &self,
        work: impl FnOnce(&SettingsStore) -> T + Send + 'static,
    ) -> Result<T, CallError> {
        let bridge = self.clone();
        Ok(tokio::task::spawn_blocking(move || work(&bridge.parts().settings)).await?)
    }

    /// - Gives the number of the next folder, which no other folder of this run has
    ///
    /// # Returns
    /// - a number from 1 upward
    ///
    /// # Example
    /// - Input: the first folder of the run
    /// - Output: `1`
    pub(crate) fn next_folder_number(&self) -> u32 {
        self.shared.folder_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// - Gives the number of the next shell, which no other shell of this run has
    ///
    /// # Returns
    /// - a number from 1 upward
    ///
    /// # Example
    /// - Input: the first shell of the run
    /// - Output: `1`
    pub(crate) fn next_terminal_number(&self) -> u32 {
        self.shared.terminal_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// - Gives the number of the next PDF load, which no other load of this run has
    ///
    /// # Returns
    /// - a number from 1 upward
    ///
    /// # Example
    /// - Input: the first PDF of the run
    /// - Output: `1`
    pub(crate) fn next_pdf_number(&self) -> u32 {
        self.shared.pdf_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// - Gives the number of the next notebook, which no other notebook of this run has
    ///
    /// # Returns
    /// - a number from 1 upward
    ///
    /// # Example
    /// - Input: the first notebook of the run
    /// - Output: `1`
    pub(crate) fn next_notebook_number(&self) -> u32 {
        self.shared.notebook_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// - Waits for the turn to change the settings, or to tell a window about them
    ///
    /// # Returns
    /// - the guard, which the call holds until its last notice is out
    ///
    /// # Example
    /// - Input: two windows that change the font at once
    /// - Output: one waits until every window has heard of the other change
    pub(crate) async fn settings_turn(&self) -> AsyncMutexGuard<'_, ()> {
        self.shared.settings_turn.lock().await
    }

    /// - Sends a notice to the page of every window
    ///
    /// # Arguments
    /// - `notice`: the notice
    ///
    /// # Example
    /// - Input: `Notice::SettingsChanged`, with two windows open
    /// - Output: both pages get it
    pub(crate) fn send_to_all(&self, notice: &Notice) {
        // Sending may take a while, so the map is free again before it starts
        let window_list: Vec<Arc<Window>> = self.lock_windows().values().cloned().collect();
        for window in window_list {
            window.streams.send(notice);
        }
    }

    /// - Shows the folder of a window in its title, and its server when it has one
    ///
    /// # Arguments
    /// - `window`: the window
    ///
    /// # Example
    /// - Input: a window with `/srv/site` of `web-01`
    /// - Output: the title `site on web-01 — Folio`
    pub(crate) fn name_window(&self, window: &Window) {
        let title = match window.open_folder().map(|folder| folder.describe()) {
            Some(folder) => {
                let name = Path::new(&folder.path)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or(&folder.path);
                match &folder.host {
                    Some(host) => format!("{name} on {host} — Folio"),
                    None => format!("{name} — Folio"),
                }
            }
            None => "Folio".to_owned(),
        };
        self.shared.parts.host.set_title(&window.label, &title);
    }

    /// - Keeps the program from ending while a call may write a file
    ///
    /// # Returns
    /// - the guard, which the call holds to its end
    ///
    /// # Example
    /// - Input: a save
    /// - Output: `wait_for_saves` waits for it
    pub(crate) async fn hold_open(&self) -> RwLockReadGuard<'_, ()> {
        self.shared.save_lock.read().await
    }

    /// - Closes a shell and the Pythons of notebooks, and then a connection that no window uses any
    ///   more, in the background
    ///
    /// # Arguments
    /// - `left_work`: the shell, the notebooks, and the runner of a window that goes
    /// - `connection`: the connection that carried them, or `None`
    ///
    /// # Example
    /// - Input: the connection of a window that opened a local folder
    /// - Output: its SSH program ends soon, and `close_connections` waits for it
    pub(crate) fn close_later(&self, left_work: LeftWork, connection: Option<SshConnection>) {
        let closing = async_runtime::spawn(async move {
            // every Python gets its stop at once, so the slowest one sets the time
            let mut close_set: JoinSet<()> = left_work
                .notebook_list
                .into_iter()
                .map(|notebook| async move { notebook.close().await })
                .collect();
            if let Some(terminal) = left_work.terminal {
                terminal.close().await;
            }
            while close_set.join_next().await.is_some() {}
            if let Some(runner) = left_work.runner {
                runner.stop_all().await;
            }
            if let Some(connection) = connection {
                connection.close().await;
            }
        });
        let mut closing_list = lock_whole(&self.shared.closing_list);
        closing_list.retain(|closing| !closing.inner().is_finished());
        closing_list.push(closing);
    }

    /// - Stops the login, the search, and the PDF loads of a window that goes, and closes its shell,
    ///   its notebooks with their Pythons, and its connection
    ///
    /// # Arguments
    /// - `window`: the window
    ///
    /// # Example
    /// - Input: a window with a shell on `web-01`
    /// - Output: the shell closes in the background, and then the connection
    fn close_window_work(&self, window: &Window) {
        window.end_login(None);
        window.end_search(None);
        window.end_pdf_loads(None);
        let connection = window
            .set_connection(None)
            .map(|window_connection| window_connection.connection.clone());
        let left_work = LeftWork {
            terminal: window.take_terminal(None),
            notebook_list: window.take_notebooks(None),
            runner: Some(window.notebook_runner.clone()),
        };
        self.close_later(left_work, connection);
    }

    /// - Locks the map of the windows
    ///
    /// # Returns
    /// - the map, until the guard is dropped
    ///
    /// # Example
    /// - Input: a program with one window
    /// - Output: a map with one entry
    fn lock_windows(&self) -> MutexGuard<'_, BTreeMap<String, Arc<Window>>> {
        lock_whole(&self.shared.window_map)
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Locks one list of the bridge
///
/// # Arguments
/// - `part`: the windows, or the connections that are closing
///
/// # Returns
/// - the list, until the guard is dropped
///
/// # Example
/// - Input: the windows of a program with one window
/// - Output: a guard on a map with one entry
fn lock_whole<T>(part: &Mutex<T>) -> MutexGuard<'_, T> {
    // Each change of a list is one call, so a panic elsewhere leaves it whole
    part.lock().unwrap_or_else(PoisonError::into_inner)
}
