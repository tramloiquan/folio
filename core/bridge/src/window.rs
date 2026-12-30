//! window.rs — what the bridge knows of one window: its secret, its folder, its connection, and
//! its streams
//! - Everything a window has is kept here and nowhere else, so another window finds none of it

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeMap,
    fmt::{self, Debug, Formatter},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};

use subtle::ConstantTimeEq;
use tokio::{
    sync::{Mutex as AsyncMutex, mpsc},
    task::JoinSet,
};

use documents::{Documents, RecoveryStore};
use folder_source::{FolderChange, FolderSource};
use notebook_runner::NotebookRunner;
use search::{FileIndex, TextSearcher};
use shells::Shell;

use crate::{
    call_error::CallError,
    contract::{FirstScreen, Notice, OpenedFolder, SECRET_GLOBAL},
    login::{LoginTask, QuestionDesk, WindowConnection},
    notebook::NotebookSession,
    pdf_load::{PdfLoad, PdfPiece},
    streams::NoticeStreams,
    terminal::Terminal,
    text_search::Search,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// 256 random bits, which nobody guesses
const SECRET_BYTE_COUNT: usize = 32;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The secret of one window, which only its own page may hold
#[derive(Clone)]
pub struct WindowSecret(String);

impl WindowSecret {
    /// - Makes a secret from random bytes of the operating system
    ///
    /// # Returns
    /// - the secret, as 64 digits and letters
    ///
    /// # Errors
    /// - the error of the operating system, and then no window may open
    ///
    /// # Example
    /// - Input: two calls
    /// - Output: two secrets with nothing in common
    pub(crate) fn random() -> Result<Self, getrandom::Error> {
        let mut byte_list = [0_u8; SECRET_BYTE_COUNT];
        getrandom::fill(&mut byte_list)?;
        Ok(Self(
            byte_list.iter().map(|byte| format!("{byte:02x}")).collect(),
        ))
    }

    /// - Compares a text with the secret, in the same time for every wrong text of its length
    ///
    /// # Arguments
    /// - `text`: what a call carries
    ///
    /// # Returns
    /// - whether it is the secret
    ///
    /// # Example
    /// - Input: the empty text
    /// - Output: `false`
    pub(crate) fn matches(&self, text: &str) -> bool {
        self.0.as_bytes().ct_eq(text.as_bytes()).into()
    }

    /// - Writes the script that hands the secret to the window page
    /// - It runs before the page's own scripts, and does nothing inside a frame
    /// - `core/desktop` gives it to the window builder as a script of the main frame only
    ///
    /// # Returns
    /// - the script
    ///
    /// # Example
    /// - Input: a new secret
    /// - Output: a script that sets `window.__FOLIO_SECRET__`, which the page may delete
    pub fn page_script(&self) -> String {
        format!(
            "if (window === window.top) {{ Object.defineProperty(window, \"{SECRET_GLOBAL}\", \
             {{ value: \"{}\", configurable: true }}); }}",
            self.0
        )
    }
}

impl Debug for WindowSecret {
    /// - Writes the name of the type only, so no log line can hold a secret
    ///
    /// # Arguments
    /// - `formatter`: where the text goes
    ///
    /// # Returns
    /// - whether the text was written
    ///
    /// # Errors
    /// - the error of the formatter
    ///
    /// # Example
    /// - Input: any secret
    /// - Output: `WindowSecret(..)`
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str("WindowSecret(..)")
    }
}

/// What a new window shows first
#[derive(Debug)]
pub enum FirstView {
    /// The first screen
    Start,
    /// The steps to a server
    Connect,
    /// A folder that is open already
    Folder(FolderSource),
}

/// The folder that a window has open; dropping it ends its watch
pub(crate) struct OpenFolder {
    number: u32,
    pub(crate) source: FolderSource,
    pub(crate) documents: Documents,
    /// Runs the one text search of the folder
    pub(crate) searcher: TextSearcher,
    /// The file names of the folder, for quick open
    pub(crate) file_index: Arc<FileIndex>,
    is_unwatched: Arc<AtomicBool>,
    #[expect(dead_code, reason = "held only because dropping it ends the watch")]
    watch_task: JoinSet<()>,
}

impl OpenFolder {
    /// - Serves a folder in one window, and starts to report its changes
    /// - The watch starts in the background, since a large folder takes a while on Linux
    ///
    /// # Arguments
    /// - `number`: the number that no other folder of this run has
    /// - `source`: the folder
    /// - `recovery`: the store of the recovery copies
    /// - `streams`: where the changes go
    ///
    /// # Returns
    /// - the open folder, with no text open yet
    ///
    /// # Example
    /// - Input: number `1` and the folder `/srv/site`
    /// - Output: a folder whose changes reach the page
    pub(crate) fn new(
        number: u32,
        source: FolderSource,
        recovery: RecoveryStore,
        streams: Arc<NoticeStreams>,
    ) -> Self {
        let is_unwatched = Arc::new(AtomicBool::new(false));
        let file_index = Arc::new(FileIndex::new(source.clone()));
        let mut watch_task = JoinSet::new();
        watch_task.spawn(watch_folder(
            number,
            source.clone(),
            Arc::clone(&file_index),
            streams,
            Arc::clone(&is_unwatched),
        ));
        Self {
            number,
            documents: Documents::new(source.clone(), recovery),
            searcher: TextSearcher::new(source.clone()),
            file_index,
            source,
            is_unwatched,
            watch_task,
        }
    }

    /// - Describes the folder for the page
    ///
    /// # Returns
    /// - its number, its full path on its own machine, and its server, or none for this computer
    ///
    /// # Example
    /// - Input: the folder `/srv/site` of this computer
    /// - Output: `folder_number: 1`, `path: "/srv/site"`, and `host: None`
    pub(crate) fn describe(&self) -> OpenedFolder {
        OpenedFolder {
            folder_number: self.number,
            path: self.source.root_path().to_owned(),
            host: self.source.host().map(str::to_owned),
        }
    }

    /// - Tells whether the operating system refused to report changes of the folder
    ///
    /// # Returns
    /// - whether the page has to check files by itself
    ///
    /// # Example
    /// - Input: a folder on macOS
    /// - Output: `false`
    pub(crate) fn is_unwatched(&self) -> bool {
        self.is_unwatched.load(Ordering::SeqCst)
    }
}

/// What a window leaves behind when its page starts anew, it goes to another folder, or it closes
#[derive(Default)]
pub(crate) struct LeftWork {
    pub(crate) terminal: Option<Terminal>,
    pub(crate) notebook_list: Vec<Arc<NotebookSession>>,
    /// The runner whose every Python ends, when the window itself goes
    pub(crate) runner: Option<NotebookRunner>,
}

//////////////////////////////////////////////////////////////////////
// WINDOW MANAGER
//////////////////////////////////////////////////////////////////////

/// One window of the program
pub(crate) struct Window {
    pub(crate) label: String,
    pub(crate) secret: WindowSecret,
    pub(crate) streams: Arc<NoticeStreams>,
    /// Held by a listing of the server, so the window opens one folder there at a time
    pub(crate) browse_lock: AsyncMutex<()>,
    /// Held while a shell starts or the page starts anew, so no shell is left behind
    pub(crate) terminal_lock: AsyncMutex<()>,
    /// What the window shows while it has no folder
    pub(crate) first_screen: FirstScreen,
    /// The folder the window was opened for, until its page starts
    first_folder: Mutex<Option<FolderSource>>,
    folder: Mutex<Option<Arc<OpenFolder>>>,
    terminal: Mutex<Option<Terminal>>,
    search: Mutex<Option<Search>>,
    /// The PDF files that are loading, by their number
    pdf_map: Mutex<BTreeMap<u32, PdfLoad>>,
    /// The Pythons of the window's notebooks
    pub(crate) notebook_runner: NotebookRunner,
    /// The open notebooks, by their number
    notebook_map: Mutex<BTreeMap<u32, Arc<NotebookSession>>>,
    connection: Mutex<Option<Arc<WindowConnection>>>,
    login: Mutex<Option<LoginTask>>,
}

impl Window {
    /// - Starts a window with no stream, and with no folder open yet
    ///
    /// # Arguments
    /// - `label`: the name that Tauri knows the window by
    /// - `secret`: the secret of its page
    /// - `first_view`: what it shows first
    ///
    /// # Returns
    /// - the window
    ///
    /// # Example
    /// - Input: `window-1`, a new secret, and `FirstView::Start`
    /// - Output: a window that shows the first screen
    pub(crate) fn new(
        label: &str,
        secret: WindowSecret,
        first_view: FirstView,
        notebook_runner: NotebookRunner,
    ) -> Self {
        let (first_screen, first_folder) = match first_view {
            FirstView::Start => (FirstScreen::Start, None),
            FirstView::Connect => (FirstScreen::Connect, None),
            FirstView::Folder(source) => (FirstScreen::Start, Some(source)),
        };
        Self {
            label: label.to_owned(),
            secret,
            streams: Arc::default(),
            browse_lock: AsyncMutex::default(),
            terminal_lock: AsyncMutex::default(),
            first_screen,
            first_folder: Mutex::new(first_folder),
            folder: Mutex::default(),
            terminal: Mutex::default(),
            search: Mutex::default(),
            pdf_map: Mutex::default(),
            notebook_runner,
            notebook_map: Mutex::default(),
            connection: Mutex::default(),
            login: Mutex::default(),
        }
    }

    /// - Takes the folder that the window was opened for
    ///
    /// # Returns
    /// - the folder at the first call, and `None` from then on
    ///
    /// # Example
    /// - Input: a window that was opened for `/srv/site`, whose page starts
    /// - Output: the folder `/srv/site`
    pub(crate) fn take_first_folder(&self) -> Option<FolderSource> {
        lock_whole(&self.first_folder).take()
    }

    /// - Gives the window another folder, in place of the one it may have
    /// - Stops the search and the PDF loads of the folder it leaves
    ///
    /// # Arguments
    /// - `folder`: the folder
    ///
    /// # Returns
    /// - the shell and the notebooks of the folder it left, which the caller closes
    ///
    /// # Example
    /// - Input: folder `2`, while folder `1` is open
    /// - Output: a call that names folder `1` is refused from now on
    pub(crate) fn set_folder(&self, folder: Arc<OpenFolder>) -> LeftWork {
        let old_folder = self.lock_folder().replace(folder);
        if let Some(old_folder) = old_folder {
            old_folder.searcher.stop();
        }
        self.end_search(None);
        self.end_pdf_loads(None);
        self.take_folder_work()
    }

    /// - Takes the shell and the notebooks of the folder that goes
    ///
    /// # Returns
    /// - the work that is left, for the caller to close
    ///
    /// # Example
    /// - Input: a window with a shell and two notebooks
    /// - Output: the three of them, and a window with none
    fn take_folder_work(&self) -> LeftWork {
        LeftWork {
            terminal: self.take_terminal(None),
            notebook_list: self.take_notebooks(None),
            runner: None,
        }
    }

    /// - Gives the folder of the window, whatever its number
    ///
    /// # Returns
    /// - the folder, or `None` while the first screen shows
    ///
    /// # Example
    /// - Input: a new window
    /// - Output: `None`
    pub(crate) fn open_folder(&self) -> Option<Arc<OpenFolder>> {
        self.lock_folder().clone()
    }

    /// - Gives the folder that a call names, when this window has it open
    ///
    /// # Arguments
    /// - `folder_number`: the number in the call
    ///
    /// # Returns
    /// - the folder
    ///
    /// # Errors
    /// - `CallError::FolderNotOpen` for the folder of another window, or one this window left
    ///
    /// # Example
    /// - Input: the number of another window's folder
    /// - Output: `CallError::FolderNotOpen`
    pub(crate) fn folder(&self, folder_number: u32) -> Result<Arc<OpenFolder>, CallError> {
        self.open_folder()
            .filter(|folder| folder.number == folder_number)
            .ok_or(CallError::FolderNotOpen)
    }

    /// - Closes the folder of the window when it is on a server, because its connection goes
    ///
    /// # Returns
    /// - the shell and the notebooks of that folder, which the caller closes
    ///
    /// # Example
    /// - Input: a window with a folder on `web-01`
    /// - Output: a call that names that folder is refused from now on
    pub(crate) fn leave_remote_folder(&self) -> LeftWork {
        let old_folder = self
            .lock_folder()
            .take_if(|folder| folder.source.host().is_some());
        match old_folder {
            Some(old_folder) => {
                old_folder.searcher.stop();
                self.end_search(None);
                self.end_pdf_loads(None);
                self.take_folder_work()
            }
            None => LeftWork::default(),
        }
    }

    /// - Keeps the shell of the window, unless the window has left its folder meanwhile
    ///
    /// # Arguments
    /// - `folder_number`: the folder the shell started in
    /// - `terminal`: the shell
    ///
    /// # Errors
    /// - the shell itself, for the caller to close
    ///
    /// # Example
    /// - Input: a shell of the open folder
    /// - Output: `Ok(())`, and requests reach the shell
    pub(crate) fn set_terminal(
        &self,
        folder_number: u32,
        terminal: Terminal,
    ) -> Result<(), Terminal> {
        let mut kept = lock_whole(&self.terminal);
        if self.folder(folder_number).is_ok() {
            *kept = Some(terminal);
            Ok(())
        } else {
            Err(terminal)
        }
    }

    /// - Takes the shell of the window away, for the caller to close
    ///
    /// # Arguments
    /// - `stream_number`: take only the shell of this stream, or `None` for any shell
    ///
    /// # Returns
    /// - the shell, or `None` when there is no such one
    ///
    /// # Example
    /// - Input: the number of the stream of the shell
    /// - Output: the shell, and no request reaches it any more
    pub(crate) fn take_terminal(&self, stream_number: Option<u32>) -> Option<Terminal> {
        lock_whole(&self.terminal)
            .take_if(|terminal| stream_number.is_none_or(|number| number == terminal.stream_number))
    }

    /// - Gives the shell that a call names, when this window has it
    ///
    /// # Arguments
    /// - `terminal_number`: the number in the call
    ///
    /// # Returns
    /// - a handle to the shell
    ///
    /// # Errors
    /// - `CallError::TerminalGone` for the shell of another window, or one that was closed
    ///
    /// # Example
    /// - Input: the number of another window's shell
    /// - Output: `CallError::TerminalGone`
    pub(crate) fn shell(&self, terminal_number: u32) -> Result<Shell, CallError> {
        lock_whole(&self.terminal)
            .as_ref()
            .filter(|terminal| terminal.number == terminal_number)
            .map(|terminal| terminal.shell.clone())
            .ok_or(CallError::TerminalGone)
    }

    /// - Passes a confirmation of output to the shell it names, if this window still has it
    ///
    /// # Arguments
    /// - `terminal_number`: the number in the call
    /// - `message_count`: the messages that the page has drawn
    ///
    /// # Example
    /// - Input: `8` for a shell that was closed
    /// - Output: nothing changes
    pub(crate) fn confirm_output(&self, terminal_number: u32, message_count: u32) {
        if let Some(terminal) = lock_whole(&self.terminal)
            .as_ref()
            .filter(|terminal| terminal.number == terminal_number)
        {
            terminal.confirm(message_count);
        }
    }

    /// - Keeps the search of the window, in place of the one before, which stops
    ///
    /// # Arguments
    /// - `folder_number`: the folder that is searched
    /// - `search`: the search
    ///
    /// # Errors
    /// - `CallError::FolderNotOpen` when the window has left that folder, and then the search stops
    ///
    /// # Example
    /// - Input: a search of the open folder
    /// - Output: closing its stream stops it
    pub(crate) fn set_search(&self, folder_number: u32, search: Search) -> Result<(), CallError> {
        let mut kept = lock_whole(&self.search);
        self.folder(folder_number).map(|_| *kept = Some(search))
    }

    /// - Stops the search of the window
    ///
    /// # Arguments
    /// - `stream_number`: stop only the search of this stream, or `None` for any search
    ///
    /// # Example
    /// - Input: the number of the stream of the search under way
    /// - Output: the search stops, on the server too
    pub(crate) fn end_search(&self, stream_number: Option<u32>) {
        lock_whole(&self.search)
            .take_if(|search| stream_number.is_none_or(|number| number == search.stream_number));
    }

    /// - Keeps the load of a PDF beside the others, unless the window has left its folder meanwhile
    ///
    /// # Arguments
    /// - `folder_number`: the folder that holds the PDF
    /// - `pdf`: the load
    ///
    /// # Errors
    /// - `CallError::FolderNotOpen` when the window has left that folder, and then the load stops
    ///
    /// # Example
    /// - Input: a PDF of the open folder
    /// - Output: closing its stream stops the load
    pub(crate) fn add_pdf(&self, folder_number: u32, pdf: PdfLoad) -> Result<(), CallError> {
        let mut pdf_map = lock_whole(&self.pdf_map);
        self.folder(folder_number).map(|_| {
            pdf_map.insert(pdf.number, pdf);
        })
    }

    /// - Gives the place where the pieces of a PDF arrive, when this window loads it
    ///
    /// # Arguments
    /// - `pdf_number`: the number in the call
    ///
    /// # Returns
    /// - the receiver of the pieces
    ///
    /// # Errors
    /// - `CallError::PdfGone` for the load of another window, or one that has ended
    ///
    /// # Example
    /// - Input: the number of another window's load
    /// - Output: `CallError::PdfGone`
    pub(crate) fn pdf_pieces(
        &self,
        pdf_number: u32,
    ) -> Result<Arc<AsyncMutex<mpsc::Receiver<PdfPiece>>>, CallError> {
        lock_whole(&self.pdf_map)
            .get(&pdf_number)
            .map(PdfLoad::pieces)
            .ok_or(CallError::PdfGone)
    }

    /// - Forgets a load that has ended
    ///
    /// # Arguments
    /// - `pdf_number`: the load; an unknown one is forgotten already
    ///
    /// # Example
    /// - Input: a load whose last piece was handed over
    /// - Output: the next call for it is `CallError::PdfGone`
    pub(crate) fn forget_pdf(&self, pdf_number: u32) {
        lock_whole(&self.pdf_map).remove(&pdf_number);
    }

    /// - Stops the loads of PDF files
    ///
    /// # Arguments
    /// - `stream_number`: stop only the load of this stream, or `None` for every load
    ///
    /// # Example
    /// - Input: the number of the stream of a load
    /// - Output: the file is read no further
    pub(crate) fn end_pdf_loads(&self, stream_number: Option<u32>) {
        lock_whole(&self.pdf_map)
            .retain(|_, pdf| stream_number.is_some_and(|number| number != pdf.stream_number));
    }

    /// - Keeps a notebook, unless the window has left its folder meanwhile
    ///
    /// # Arguments
    /// - `folder_number`: the folder of the notebook
    /// - `notebook`: the notebook
    ///
    /// # Returns
    /// - the notebook that the window had of the same path, which the caller closes
    ///
    /// # Errors
    /// - `CallError::FolderNotOpen` when the window has left the folder
    ///
    /// # Example
    /// - Input: `a.ipynb`, whose tab loads a second time
    /// - Output: the notebook of the first time
    pub(crate) fn add_notebook(
        &self,
        folder_number: u32,
        notebook: Arc<NotebookSession>,
    ) -> Result<Option<Arc<NotebookSession>>, CallError> {
        let mut notebook_map = lock_whole(&self.notebook_map);
        self.folder(folder_number)?;
        let old_number = notebook_map
            .values()
            .find(|old| old.path == notebook.path)
            .map(|old| old.number);
        let old_notebook = old_number.and_then(|number| notebook_map.remove(&number));
        notebook_map.insert(notebook.number, notebook);
        Ok(old_notebook)
    }

    /// - Gives the notebook that a call names, when this window has it open
    ///
    /// # Arguments
    /// - `notebook_number`: the number that the call gave
    ///
    /// # Returns
    /// - the notebook
    ///
    /// # Errors
    /// - `CallError::NotebookGone` for a number that this window does not have
    ///
    /// # Example
    /// - Input: the number of another window's notebook
    /// - Output: `CallError::NotebookGone`
    pub(crate) fn notebook(&self, notebook_number: u32) -> Result<Arc<NotebookSession>, CallError> {
        lock_whole(&self.notebook_map)
            .get(&notebook_number)
            .cloned()
            .ok_or(CallError::NotebookGone)
    }

    /// - Takes the notebooks away, for the caller to close
    ///
    /// # Arguments
    /// - `stream_number`: the stream of the only one to take, or `None` for all of them
    ///
    /// # Returns
    /// - the notebooks, none of which a call can name any more
    ///
    /// # Example
    /// - Input: the stream of a tab that closes
    /// - Output: the notebook of that tab
    pub(crate) fn take_notebooks(&self, stream_number: Option<u32>) -> Vec<Arc<NotebookSession>> {
        lock_whole(&self.notebook_map)
            .extract_if(.., |_, notebook| {
                stream_number.is_none_or(|number| number == notebook.stream_number)
            })
            .map(|(_, notebook)| notebook)
            .collect()
    }

    /// - Gives the connection of the window to its server
    ///
    /// # Returns
    /// - the connection, or `None` when the window never logged in to a server
    ///
    /// # Example
    /// - Input: a window that logged in to `web-01`
    /// - Output: the connection to `web-01`, whatever its state
    pub(crate) fn connection(&self) -> Option<Arc<WindowConnection>> {
        lock_whole(&self.connection).clone()
    }

    /// - Gives the window another connection, or takes its connection away
    ///
    /// # Arguments
    /// - `connection`: the new connection, or `None`
    ///
    /// # Returns
    /// - the connection the window had, which the caller closes
    ///
    /// # Example
    /// - Input: `None`, in a window connected to `web-01`
    /// - Output: the connection to `web-01`
    pub(crate) fn set_connection(
        &self,
        connection: Option<Arc<WindowConnection>>,
    ) -> Option<Arc<WindowConnection>> {
        std::mem::replace(&mut *lock_whole(&self.connection), connection)
    }

    /// - Keeps the login that the page leads now
    ///
    /// # Arguments
    /// - `login`: the login and its questions
    ///
    /// # Example
    /// - Input: a login whose stream is number `5`
    /// - Output: closing stream `5` cancels it
    pub(crate) fn set_login(&self, login: LoginTask) {
        *lock_whole(&self.login) = Some(login);
    }

    /// - Cancels the login that the page leads, with every question it still has open
    ///
    /// # Arguments
    /// - `stream_number`: cancel only the login of this stream, or `None` for any login
    ///
    /// # Example
    /// - Input: the number of the stream of the login under way
    /// - Output: the login ends as cancelled
    pub(crate) fn end_login(&self, stream_number: Option<u32>) {
        let mut login = lock_whole(&self.login);
        if login
            .as_ref()
            .is_some_and(|login| stream_number.is_none_or(|number| number == login.stream_number))
        {
            *login = None;
        }
    }

    /// - Gives the questions of the login under way
    ///
    /// # Returns
    /// - the questions
    ///
    /// # Errors
    /// - `CallError::QuestionGone` when no login runs, so no question can wait
    ///
    /// # Example
    /// - Input: a window that never logged in
    /// - Output: `CallError::QuestionGone`
    pub(crate) fn question_desk(&self) -> Result<Arc<QuestionDesk>, CallError> {
        lock_whole(&self.login)
            .as_ref()
            .map(|login| Arc::clone(&login.desk))
            .ok_or(CallError::QuestionGone)
    }

    /// - Locks the folder of the window
    ///
    /// # Returns
    /// - the folder, until the guard is dropped
    ///
    /// # Example
    /// - Input: a new window
    /// - Output: `None`
    fn lock_folder(&self) -> MutexGuard<'_, Option<Arc<OpenFolder>>> {
        lock_whole(&self.folder)
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Locks one part of a window
///
/// # Arguments
/// - `part`: such as the folder, the connection, the login, the shell, or the search of the window
///
/// # Returns
/// - the part, until the guard is dropped
///
/// # Example
/// - Input: the folder of a new window
/// - Output: a guard on `None`
fn lock_whole<T>(part: &Mutex<T>) -> MutexGuard<'_, T> {
    // Each change of a part is one assignment, so a panic elsewhere leaves it whole
    part.lock().unwrap_or_else(PoisonError::into_inner)
}

//////////////////////////////////////////////////////////////////////
// WATCH FOLDER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Passes each change of a folder on to the page, until the folder is dropped
/// - Starts with "anything may have changed", for what happened before the watch was ready
/// - Says at once that a folder on a server is not watched
///
/// # Arguments
/// - `folder_number`: the number of the folder
/// - `source`: the folder
/// - `file_index`: the file names of quick open, which each change marks as out of date
/// - `streams`: where the notices go
/// - `is_unwatched`: set when the operating system refuses the watch
///
/// # Example
/// - Input: another program saves `a.md`
/// - Output: the page gets `folder_changed` with `a.md`
async fn watch_folder(
    folder_number: u32,
    source: FolderSource,
    file_index: Arc<FileIndex>,
    streams: Arc<NoticeStreams>,
    is_unwatched: Arc<AtomicBool>,
) {
    // A folder on a server reports no changes, so the page checks its files itself
    if source.host().is_some() {
        is_unwatched.store(true, Ordering::SeqCst);
        streams.send(&Notice::FolderNotWatched { folder_number });
        return;
    }
    match source.watch().await {
        Ok(mut watch) => {
            let mut path_list = None;
            loop {
                // A list built before the watch began, or before this change, may miss a name
                file_index.mark_outdated();
                streams.send(&Notice::FolderChanged {
                    folder_number,
                    path_list,
                });
                let change = watch.next_change().await;
                path_list = match change {
                    FolderChange::Paths(path_list) => Some(
                        path_list
                            .iter()
                            .map(|path| path.as_str().to_owned())
                            .collect(),
                    ),
                    FolderChange::Everything => None,
                };
            }
        }
        Err(err) => {
            tracing::warn!(error = ?err, "folder_not_watched");
            // The mark comes first, so a page that starts to listen now learns it either way
            is_unwatched.store(true, Ordering::SeqCst);
            streams.send(&Notice::FolderNotWatched { folder_number });
        }
    }
}
