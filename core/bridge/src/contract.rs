//! contract.rs — the contract between the core and the front end, written once
//! - The table at the end makes both the way each call runs and its TypeScript form
//! - A call that is not in the table does not exist

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use ts_rs::TS;

use crate::{
    bridge::Bridge,
    call_error::CallError,
    packet::{Payload, SecretText, decode_packet, encode_packet},
    requests,
    streams::StreamSink,
    typescript::ContractWriter,
    window::Window,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Where the window page finds its secret, once
pub(crate) const SECRET_GLOBAL: &str = "__FOLIO_SECRET__";

/// Header that carries the secret of the window
pub(crate) const SECRET_HEADER: &str = "Folio-Secret";

/// Header that carries the channel of a stream
pub(crate) const CHANNEL_HEADER: &str = "Folio-Channel";

/// Messages of terminal output that the core pushes before the page confirms one; with 5,700 bytes
/// each, the page holds at most 182 KB that it has not drawn
pub(crate) const MAX_UNCONFIRMED_OUTPUT_COUNT: u32 = 32;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A folder of this computer that was opened before
#[derive(Debug, Deserialize, TS)]
pub(crate) struct RecentFolderArgs {
    pub(crate) path: String,
}

/// A row of the recent list to take off, which holds the folder's name and nothing else
#[derive(Debug, Deserialize, TS)]
pub(crate) struct RecentRemoveArgs {
    pub(crate) path: String,
    /// The server, or `null` for this computer
    pub(crate) host: Option<String>,
}

/// The open folder
#[derive(Debug, Deserialize, TS)]
pub(crate) struct FolderArgs {
    pub(crate) folder_number: u32,
}

/// One entry of the open folder
#[derive(Debug, Deserialize, TS)]
pub(crate) struct EntryArgs {
    pub(crate) folder_number: u32,
    /// Names with `/` between them; empty for the folder itself
    pub(crate) path: String,
}

/// A shell to start in the open folder
#[derive(Debug, Deserialize, TS)]
pub(crate) struct TerminalStartArgs {
    pub(crate) folder_number: u32,
    pub(crate) row_count: u16,
    pub(crate) column_count: u16,
}

/// The shell of the window
#[derive(Debug, Deserialize, TS)]
pub(crate) struct TerminalArgs {
    /// The number that `started` gave
    pub(crate) terminal_number: u32,
}

/// The new size of the terminal screen
#[derive(Debug, Deserialize, TS)]
pub(crate) struct TerminalSizeArgs {
    pub(crate) terminal_number: u32,
    pub(crate) row_count: u16,
    pub(crate) column_count: u16,
}

/// Output that the page has drawn
#[derive(Debug, Deserialize, TS)]
pub(crate) struct ConfirmArgs {
    pub(crate) terminal_number: u32,
    /// How many `output` messages, since the last confirmation
    pub(crate) message_count: u32,
}

/// A text search of the open folder
#[derive(Debug, Deserialize, TS)]
pub(crate) struct SearchArgs {
    pub(crate) folder_number: u32,
    pub(crate) pattern: String,
    pub(crate) is_case_sensitive: bool,
    pub(crate) is_regex: bool,
}

/// What the operator typed into the quick open box
#[derive(Debug, Deserialize, TS)]
pub(crate) struct FileQueryArgs {
    pub(crate) folder_number: u32,
    pub(crate) text: String,
}

/// A link inside a file of the open folder
#[derive(Debug, Deserialize, TS)]
pub(crate) struct LinkArgs {
    pub(crate) folder_number: u32,
    /// The file that holds the link
    pub(crate) path: String,
    /// The link with its percent signs decoded, and with no `#` or `?` part
    pub(crate) link: String,
}

/// An edit of an open file, whose text is the payload
#[derive(Debug, Deserialize, TS)]
pub(crate) struct EditArgs {
    pub(crate) folder_number: u32,
    pub(crate) path: String,
    /// The number of the load that the text grew from
    pub(crate) load_number: u32,
    /// Starts at 1 and grows with each text handed over
    pub(crate) edit_number: u32,
}

/// The stream to close
#[derive(Debug, Deserialize, TS)]
pub(crate) struct StreamArgs {
    /// The `id` of the page's channel
    pub(crate) stream_number: u32,
}

/// The page for the web browser, whose body is the payload
#[derive(Debug, Deserialize, TS)]
pub(crate) struct PageArgs {
    /// The name that the browser tab shows
    pub(crate) title: String,
    /// The body is the light page, so the head sets the light background
    pub(crate) page_light: bool,
}

/// The target of a link that leaves Folio
#[derive(Debug, Deserialize, TS)]
pub(crate) struct AddressArgs {
    pub(crate) address: String,
}

/// A server to log in to
#[derive(Debug, Deserialize, TS)]
pub(crate) struct LoginArgs {
    /// A host of the operator's SSH settings, or a typed address such as `folio@web-01:2222`
    pub(crate) address: String,
}

/// A question of the login under way
#[derive(Debug, Deserialize, TS)]
pub(crate) struct QuestionArgs {
    /// The number that the question came with
    pub(crate) question_number: u32,
}

/// A folder on the server of the window's connection
#[derive(Debug, Deserialize, TS)]
pub(crate) struct RemotePathArgs {
    /// A full path, or one from the home folder with or without `~/`; empty for the home folder
    pub(crate) path: String,
}

/// An entry that gets a new name in its own folder
#[derive(Debug, Deserialize, TS)]
pub(crate) struct RenameArgs {
    pub(crate) folder_number: u32,
    pub(crate) path: String,
    /// One name, not a path
    pub(crate) new_name: String,
}

/// An entry that goes into another folder under the same name
#[derive(Debug, Deserialize, TS)]
pub(crate) struct MoveArgs {
    pub(crate) folder_number: u32,
    pub(crate) path: String,
    /// The folder that should hold it; empty for the open folder itself
    pub(crate) target_path: String,
}

/// A PDF that is loading
#[derive(Debug, Deserialize, TS)]
pub(crate) struct PdfArgs {
    /// The number that `started` gave
    pub(crate) pdf_number: u32,
}

/// One notebook that the window has open
#[derive(Debug, Deserialize, TS)]
pub(crate) struct NotebookArgs {
    /// The number that `started` of `open_notebook` gave
    pub(crate) notebook_number: u32,
}

/// The environment that the operator picked for a notebook
#[derive(Debug, Deserialize, TS)]
pub(crate) struct NotebookPickArgs {
    pub(crate) notebook_number: u32,
    /// A folder of the last search, relative to the opened folder; empty for the opened folder itself
    pub(crate) environment_folder: String,
}

/// One cell to run, whose code is the payload
#[derive(Debug, Deserialize, TS)]
pub(crate) struct NotebookCellArgs {
    pub(crate) notebook_number: u32,
    /// The id of the cell in the file, or the page's own key for a cell without one; every event of its run names it
    pub(crate) cell_id: String,
}

/// The font of the editor, the terminal, and code
#[derive(Debug, Deserialize, TS)]
pub(crate) struct FontArgs {
    pub(crate) font: String,
}

/// The font size of the editor, the terminal, and the rendered page
#[derive(Debug, Deserialize, TS)]
pub(crate) struct FontSizeArgs {
    /// In px
    pub(crate) font_size: u8,
}

/// The mode of the rendered Markdown view in every window
#[derive(Debug, Deserialize, TS)]
pub(crate) struct PageLightArgs {
    /// The light page when true, the dark page when false
    pub(crate) page_light: bool,
}

/// Whether the contents stand beside the Markdown page in every window
#[derive(Debug, Deserialize, TS)]
pub(crate) struct ContentsShownArgs {
    /// Beside the page when there is room, when true; behind the toolbar button only, when false
    pub(crate) contents_shown: bool,
}

/// The window to open
#[derive(Debug, Deserialize, TS)]
pub(crate) struct NewWindowArgs {
    pub(crate) first_screen: FirstScreen,
}

/// What a window with no folder shows first
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FirstScreen {
    Start,
    Connect,
}

/// What a page needs before it draws its first screen
#[derive(Debug, Serialize, TS)]
pub(crate) struct WindowStart {
    /// The open folder of the window, which stays open when its page is loaded again
    pub(crate) folder: Option<OpenedFolder>,
    /// The connection of the window, which also outlives its page
    pub(crate) connection: Option<ConnectionInfo>,
    /// What the window shows while it has no folder
    pub(crate) first_screen: FirstScreen,
    pub(crate) font: String,
    /// In px
    pub(crate) font_size: u8,
    /// The rendered Markdown view shows the light page
    pub(crate) page_light: bool,
    /// The contents stand beside the Markdown page when there is room
    pub(crate) contents_shown: bool,
    /// Newest first
    pub(crate) recent_folder_list: Vec<RecentFolder>,
}

/// A folder in the list of the first screen
#[derive(Debug, Clone, Serialize, TS)]
pub struct RecentFolder {
    pub(crate) path: String,
    /// The server, or `null` for this computer
    pub(crate) host: Option<String>,
}

/// The folder that a window has open
#[derive(Debug, Serialize, TS)]
pub(crate) struct OpenedFolder {
    /// Names the folder in every later request
    pub(crate) folder_number: u32,
    /// The full path on its own machine
    pub(crate) path: String,
    /// The server, or `null` for this computer
    pub(crate) host: Option<String>,
}

/// The entries of one folder
#[derive(Debug, Serialize, TS)]
pub(crate) struct FolderListing {
    pub(crate) entry_list: Vec<Entry>,
    /// Names left out because they are unsafe or cannot be shown
    pub(crate) skipped_count: u32,
    /// Whether the folder holds more entries than Folio lists
    pub(crate) is_cut: bool,
}

/// One name in a folder
#[derive(Debug, Serialize, TS)]
pub(crate) struct Entry {
    pub(crate) name: String,
    pub(crate) kind: EntryKind,
    pub(crate) is_link: bool,
}

/// What an entry is; a link counts as what it leads to
#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EntryKind {
    Folder,
    File,
    /// A device, or a link that leads nowhere
    Other,
}

/// What comes with the text of a file
#[derive(Debug, Serialize, TS)]
pub(crate) struct DocumentHead {
    /// Names this load, for the edits that grow from it
    pub(crate) load_number: u32,
    pub(crate) is_read_only: bool,
}

/// What comes with the start of a text that is too large to open
#[derive(Debug, Serialize, TS)]
pub(crate) struct TextStartHead {
    /// The size of the whole file
    pub(crate) byte_count: u64,
    /// The most that the text holds
    pub(crate) max_byte_count: u64,
}

/// The edits that came back, whose texts are the payload in the same order
#[derive(Debug, Serialize, TS)]
pub(crate) struct RestoredEdits {
    pub(crate) document_list: Vec<RestoredDocument>,
    pub(crate) unreadable_list: Vec<UnreadableCopy>,
}

/// One edit that came back, to be shown as an unsaved tab
#[derive(Debug, Serialize, TS)]
pub(crate) struct RestoredDocument {
    pub(crate) path: String,
    pub(crate) load_number: u32,
    pub(crate) is_read_only: bool,
    /// Length of its text in the payload
    pub(crate) byte_count: u64,
}

/// A recovery copy that could not be read
#[derive(Debug, Serialize, TS)]
pub(crate) struct UnreadableCopy {
    /// The file it belongs to, when the copy still says so
    pub(crate) path: Option<String>,
    /// The copy itself, by its full path on this computer
    pub(crate) copy_path: String,
}

/// How a save ended when nothing failed
#[derive(Debug, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum SaveOutcome {
    /// The file holds the text
    Saved,
    /// A newer text of the same file was already handled
    Superseded,
    /// Nothing was written, and the operator has to pick a version
    Conflict { change: OutsideChange },
}

/// What another program did to an open file
#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OutsideChange {
    Changed,
    Deleted,
}

/// What comes with the bytes of a picture
#[derive(Debug, Serialize, TS)]
pub(crate) struct ImageHead {
    /// Such as `image/png`
    pub(crate) media_type: String,
}

/// The connection of a window to its server
#[derive(Debug, Clone, Serialize, TS)]
pub(crate) struct ConnectionInfo {
    /// The address as the operator wrote it, which names the server on every screen
    pub(crate) host: String,
    pub(crate) state: ConnectionState,
}

/// Where the connection of a window stands
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    /// Not logged in yet, or closed on purpose
    NotConnected,
    LoggingIn,
    Connected,
    /// The login ended without being asked to; the open folder waits for a new login
    Lost,
}

/// The folders inside one folder of the server
#[derive(Debug, Serialize, TS)]
pub(crate) struct RemoteFolderListing {
    /// The full path of the listed folder, with links resolved
    pub(crate) path: String,
    /// The names of its folders, sorted by their bytes
    pub(crate) folder_list: Vec<String>,
    /// Whether the folder holds more entries than Folio lists
    pub(crate) is_cut: bool,
}

/// One step or question of a login, in the order the SSH program makes them
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum LoginMessage {
    /// The login runs; every later message names a machine by its place in this list
    Started {
        /// Each machine the login passes, the jump hosts first and the server last
        machine_list: Vec<String>,
    },
    /// One machine reached a new step
    Progress { machine_index: u32, step: LoginStep },
    /// The server shows a host key that is not recorded; the operator compares and trusts it
    HostKey {
        question_number: u32,
        machine: String,
        key_type: String,
        fingerprint: String,
    },
    /// Someone needs a password or passphrase
    Secret {
        question_number: u32,
        asker: SecretAsker,
        /// The answer before this one was wrong
        is_retry: bool,
    },
    /// The login is open; no message follows
    Connected,
    /// The login ended without a connection; no message follows
    Failed { error: CallError },
}

/// How far the login to one machine is
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LoginStep {
    ReachingServer,
    CheckingHostKey,
    LoggingIn,
    Done,
}

/// Who wants the password or passphrase
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum SecretAsker {
    /// A private key on this computer needs its passphrase
    KeyFile { path: String },
    /// An account on a server or a jump host needs its password
    Account {
        machine: String,
        user: String,
        host: String,
    },
    /// The server wrote the question itself, so its text is shown as the server's words
    Server {
        machine: String,
        user: String,
        host: String,
        text: String,
    },
    /// The SSH program asks something else, such as the PIN of a security key
    Program { text: String },
}

/// What the shell of a window reports
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum TerminalMessage {
    /// The shell runs; `host` is its server, or `null` for this computer
    Started {
        terminal_number: u32,
        host: Option<String>,
    },
    /// A piece of output as base64, which the page confirms once it is drawn
    Output { data: String },
    /// The shell ended on its own; the code is `null` when a signal ended it
    Exited { exit_code: Option<i32> },
    /// The connection under a remote shell ended
    ConnectionLost,
}

/// What a search reports
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum SearchMessage {
    /// The search runs; `true` when the server reads the pattern as an extended one
    Started { uses_extended_patterns: bool },
    /// One matching line
    Found {
        path: String,
        /// The first line of a file is `1`
        line_number: u64,
        line_text: String,
        /// Where `line_text` matches; empty when only the server understands the pattern
        range_list: Vec<TextRange>,
        is_cut_before: bool,
        is_cut_after: bool,
    },
    /// The pattern cannot be used; no message follows
    BadPattern { reason: String },
    /// The search ended; `is_cut` when there are more matches than it gives
    Done { is_cut: bool },
    /// The search broke off; no message follows
    Failed { error: CallError },
}

/// A part of a text, counted as a JavaScript string counts, in UTF-16 units
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
pub(crate) struct TextRange {
    pub(crate) start: u32,
    pub(crate) end: u32,
}

/// The files of the quick open box
#[derive(Debug, Serialize, TS)]
pub(crate) struct FoundFileList {
    pub(crate) file_list: Vec<FoundPath>,
    /// Whether the folder holds more files than Folio lists, so one can be missing
    pub(crate) is_list_cut: bool,
}

/// One file of the quick open box
#[derive(Debug, Serialize, TS)]
pub(crate) struct FoundPath {
    pub(crate) path: String,
    /// Where the typed text stands in the path
    pub(crate) range: TextRange,
}

/// What a delete would take with it
#[derive(Debug, Serialize, TS)]
pub(crate) struct EntryMeasure {
    pub(crate) kind: EntryKind,
    /// A link goes alone, so it counts no item
    pub(crate) is_link: bool,
    /// Everything below a folder, at any depth
    pub(crate) item_count: u64,
    /// Whether the count stopped early, so there are more
    pub(crate) is_cut: bool,
}

/// Where a deleted entry went
#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Removal {
    /// To the trash of this computer
    Trashed,
    /// For good, on a server
    Erased,
}

/// What the load of a PDF reports
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum PdfMessage {
    /// The file is being read; `read_pdf_chunk` hands it over
    Started { pdf_number: u32, byte_count: u64 },
}

/// What comes with a piece of a PDF
#[derive(Debug, Serialize, TS)]
pub(crate) struct PdfChunk {
    /// How much was handed over, this piece included
    pub(crate) read_byte_count: u64,
    /// Whether that was the whole file, and then the payload is empty
    pub(crate) is_whole: bool,
}

/// What the search of a notebook found, for the Python chip, the picker, and the notice bars
#[derive(Debug, Serialize, TS)]
pub(crate) struct NotebookEnvironments {
    /// The server, or `null` for this computer, which the notice of a missing uv names
    pub(crate) host: Option<String>,
    /// Nearest first; a broken one stays in the list
    pub(crate) environment_list: Vec<NotebookEnvironment>,
    /// The folder of the environment that a run uses; `null` when none can run
    pub(crate) used_folder: Option<String>,
    /// The command that makes an environment; present only when none can run
    pub(crate) fix: Option<NotebookFix>,
    /// Where the search began, relative to the opened folder; it ended at the opened folder
    pub(crate) first_folder: String,
    /// Whether the machine has uv, which an environment without ipykernel needs
    pub(crate) has_uv: bool,
}

/// One environment that the search found
#[derive(Debug, Serialize, TS)]
pub(crate) struct NotebookEnvironment {
    /// Relative to the opened folder; empty for the opened folder itself
    pub(crate) folder: String,
    /// The `prompt` of its `pyvenv.cfg`, or the folder's name
    pub(crate) name: String,
    /// Such as `3.12.8`; `null` when `pyvenv.cfg` names none
    pub(crate) python_version: Option<String>,
    pub(crate) has_ipykernel: bool,
    /// Its Python is missing, so it cannot be picked
    pub(crate) is_broken: bool,
}

/// The command that makes an environment, which the operator runs and Folio never does
#[derive(Debug, Serialize, TS)]
pub(crate) struct NotebookFix {
    pub(crate) command: FixCommand,
    /// Where to run it, relative to the opened folder
    pub(crate) folder: String,
}

/// `uv sync` in a project folder, or `uv venv` in a folder with no project
#[derive(Debug, Clone, Copy, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FixCommand {
    UvSync,
    UvVenv,
}

/// What the stream of a notebook reports
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum NotebookMessage {
    /// The notebook is open; every notebook request names it by this number
    Started { notebook_number: u32 },
}

/// One thing that a Python of the notebook reported, in the order it happened
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum NotebookEvent {
    /// The Python answers; the folder is relative to the opened folder
    Ready {
        python_version: String,
        environment_folder: String,
    },
    /// Python took the cell
    RunStarted { cell_id: String, run_number: u32 },
    /// One output in the form of the notebook file, written in TypeScript as `JsonValue`
    Output {
        cell_id: String,
        output: serde_json::Value,
    },
    /// The cell took its outputs away, as `clear_output` does
    Cleared { cell_id: String },
    /// Every output of the cell came before this; no run number for `aborted`
    RunDone {
        cell_id: String,
        run_number: Option<u32>,
        outcome: RunOutcome,
    },
    /// The cell is still busy 5 seconds after Stop
    StopIgnored { cell_id: String },
    /// A fresh kernel; run numbers start again from 1
    Restarted,
    /// The last event of this Python
    Ended { end: PythonEnd },
}

/// How a run ended
#[derive(Debug, Clone, Copy, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RunOutcome {
    Ok,
    Error,
    /// The cell waited its turn and was taken off by Stop or by an error before it
    Aborted,
}

/// How a Python of the notebook ended
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum PythonEnd {
    /// The page closed it, picked another environment, or closed the notebook or the window
    Stopped,
    /// The kernel ended by itself while this cell ran
    Died {
        cell_id: Option<String>,
    },
    /// The helper heard nothing from the core for 60 seconds
    QuietStop,
    ConnectionLost,
    /// `ipykernel` is not in uv's cache, and the package index cannot be reached
    NoInternet,
    /// uv's own words, the last line of its error text
    UvFailed {
        message: String,
    },
    /// Python's words, the last line of its error text
    PythonFailed {
        message: String,
    },
    /// The helper ended or wrote something unreadable after `ready`
    HelperFailed {
        message: String,
    },
    /// The notebook's folder is gone
    FolderMissing,
    /// Python was not ready within 300 seconds
    TimedOut,
}

/// News that the core sends without being asked
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Notice {
    /// Something changed in the folder, Folio's own saves among it
    FolderChanged {
        folder_number: u32,
        /// `null` when anything may have changed
        path_list: Option<Vec<String>>,
    },
    /// The system reports no changes, so the page checks files on a tab change and on focus
    FolderNotWatched { folder_number: u32 },
    /// The operator chose a command of the menu bar
    MenuCommand { command: MenuCommand },
    /// The operator closes the window; the page saves, then calls `close_window`
    CloseRequested,
    /// The connection of the window changed its state, such as to `lost`
    ConnectionChanged {
        host: String,
        state: ConnectionState,
    },
    /// The Python of a notebook changed its state
    NotebookPythonChanged {
        notebook_number: u32,
        state: NotebookPythonState,
    },
    /// The settings of every window; also comes first on each new stream of notices
    SettingsChanged {
        font: String,
        /// In px
        font_size: u8,
        page_light: bool,
        contents_shown: bool,
        /// Newest first
        recent_folder_list: Vec<RecentFolder>,
    },
}

/// The state of a notebook's Python, which the Python chip shows
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NotebookPythonState {
    Starting,
    /// uv fetches `ipykernel` from the internet once
    FetchingIpykernel,
    Idle,
    Busy,
    /// The event `ended` says how
    Stopped,
}

/// The commands of the menu bar that a screen carries out
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MenuCommand {
    OpenFolder,
    ConnectToServer,
    GoToFile,
    CloseTab,
    OpenSettings,
    Undo,
    Redo,
    Find,
    Replace,
    SearchInFolder,
    ShowFiles,
    ToggleSidebar,
    ToggleTerminal,
    GoToPage,
    ZoomIn,
    ZoomOut,
}

//////////////////////////////////////////////////////////////////////
// CONTRACT TABLE
//////////////////////////////////////////////////////////////////////

/// Makes `run_call` and `describe_calls` from one table
/// - A request reads `name(arguments, payload sent) -> (answer, payload returned)`, and a stream
///   `name(arguments) -> message`
/// - Each name is also the function that does the work, which `requests.rs` holds or passes on, so
///   the compiler checks that the types of the two agree
macro_rules! contract_table {
    (
        requests {
            $( #[doc = $request_doc:literal]
               $request:ident($args:ty, $sent:ty) -> ($answer:ty, $returned:ty); )*
        }
        streams {
            $( #[doc = $stream_doc:literal]
               $stream:ident($stream_args:ty) -> $message:ty; )*
        }
    ) => {
        /// - Runs one call that has passed the check of its secret
        ///
        /// # Arguments
        /// - `bridge`: the bridge
        /// - `window`: the window that called
        /// - `name`: the name of the request or stream
        /// - `packet`: its arguments and payload
        /// - `channel`: where the messages of a stream go
        ///
        /// # Returns
        /// - the packet of the answer
        ///
        /// # Errors
        /// - `CallError::BadCall` when the contract holds no such call, or the packet does not fit
        /// - the error of the request
        ///
        /// # Example
        /// - Input: `load_window` and an empty packet
        /// - Output: the packet of a `WindowStart`
        pub(crate) async fn run_call(
            bridge: &Bridge,
            window: &Arc<Window>,
            name: &str,
            packet: &[u8],
            channel: Option<Channel<InvokeResponseBody>>,
        ) -> Result<Vec<u8>, CallError> {
            match name {
                $( stringify!($request) => {
                    let (args, sent) = decode_packet::<$args, $sent>(packet)?;
                    let (answer, returned): ($answer, $returned) =
                        requests::$request(bridge, window, args, sent).await?;
                    encode_packet(&answer, &returned)
                } )*
                $( stringify!($stream) => {
                    let (args, ()) = decode_packet::<$stream_args, ()>(packet)?;
                    let channel = channel
                        .ok_or_else(|| CallError::bad_call("a stream needs a channel"))?;
                    let sink = StreamSink::<$message>::new(channel);
                    requests::$stream(bridge, window, args, sink).await?;
                    encode_packet(&(), &())
                } )*
                _ => Err(CallError::bad_call("the contract holds no such call")),
            }
        }

        /// - Hands every call of the table to the writer of the front end's types
        ///
        /// # Arguments
        /// - `writer`: collects the TypeScript form
        ///
        /// # Example
        /// - Input: an empty writer
        /// - Output: a writer that knows every request, every stream, and their types
        pub(crate) fn describe_calls(writer: &mut ContractWriter) {
            $( writer.add_request::<$args, $answer>(
                stringify!($request),
                $request_doc,
                <$sent as Payload>::KIND,
                <$returned as Payload>::KIND,
            ); )*
            $( writer.add_stream::<$stream_args, $message>(stringify!($stream), $stream_doc); )*
        }
    };
}

contract_table! {
    requests {
        /// The first call of every page; closes the streams of the page before
        load_window((), ()) -> (WindowStart, ());
        /// Closes the window without a question
        close_window((), ()) -> ((), ());
        /// Ends a stream, and the work behind it
        close_stream(StreamArgs, ()) -> ((), ());
        /// Shows the folder dialog and opens the choice; `null` when the operator cancels
        pick_folder((), ()) -> (Option<OpenedFolder>, ());
        /// Opens a folder of this computer that is in the recent list
        open_recent_folder(RecentFolderArgs, ()) -> (OpenedFolder, ());
        /// Takes one folder off the recent list, and touches no folder
        remove_recent_folder(RecentRemoveArgs, ()) -> ((), ());
        /// Takes every folder off the recent list, and touches no folder
        clear_recent_folders((), ()) -> ((), ());
        /// Opens a new window with no folder, on Start or on Connect
        open_window(NewWindowArgs, ()) -> ((), ());
        /// Shows the folder dialog and opens the choice in a new window; `false` when the operator cancels
        pick_folder_in_new_window((), ()) -> (bool, ());
        /// Lists one folder, sorted by the bytes of the names
        list_folder(EntryArgs, ()) -> (FolderListing, ());
        /// Makes a new empty file, and never replaces one
        create_file(EntryArgs, ()) -> ((), ());
        /// Makes a new empty folder
        create_folder(EntryArgs, ()) -> ((), ());
        /// Gives an entry a new name in its own folder, and answers its new path
        rename_entry(RenameArgs, ()) -> (String, ());
        /// Puts an entry into another folder, and answers its new path
        move_entry(MoveArgs, ()) -> (String, ());
        /// Says what a delete would take with it, for the question before it
        measure_entry(EntryArgs, ()) -> (EntryMeasure, ());
        /// Deletes an entry without a question: to the trash on this computer, for good on a server
        delete_entry(EntryArgs, ()) -> (Removal, ());
        /// Brings back edits that wait; comes before the first `open_file` of a page
        restore_edits(FolderArgs, ()) -> (RestoredEdits, Vec<u8>);
        /// Opens a text, or loads it again after an outside change
        open_file(EntryArgs, ()) -> (DocumentHead, String);
        /// Reads the start of a text that is too large to open, to be shown and never saved
        read_file_start(EntryArgs, ()) -> (TextStartHead, String);
        /// Saves an edit, unless another program changed the file
        save_file(EditArgs, String) -> (SaveOutcome, ());
        /// Saves an edit over the outside change that was last reported
        keep_my_version(EditArgs, String) -> (SaveOutcome, ());
        /// Gives the waiting edit up and loads the file as it is
        load_other_version(EntryArgs, ()) -> (DocumentHead, String);
        /// Tells what another program did to an open file; `null` when nothing
        check_file(EntryArgs, ()) -> (Option<OutsideChange>, ());
        /// Forgets a file whose tab closes, and gives up an edit that still waits
        discard_file(EntryArgs, ()) -> ((), ());
        /// Reads the picture that a file of the folder shows
        read_image(LinkArgs, ()) -> (ImageHead, Vec<u8>);
        /// Finds the path in the folder that a link means, which may not exist
        resolve_link(LinkArgs, ()) -> (String, ());
        /// Opens the finished page in the web browser
        open_in_browser(PageArgs, String) -> ((), ());
        /// Hands over the next piece of a PDF that is loading
        read_pdf_chunk(PdfArgs, ()) -> (PdfChunk, Vec<u8>);
        /// Opens a PDF of the folder in the web browser
        open_pdf_in_browser(EntryArgs, ()) -> ((), ());
        /// Opens a web or mail address outside Folio
        open_address(AddressArgs, ()) -> ((), ());
        /// Lists the fixed-width fonts of this computer
        list_fonts((), ()) -> (Vec<String>, ());
        /// Sets the font of every window
        set_font(FontArgs, ()) -> ((), ());
        /// Sets the font size of every window
        set_font_size(FontSizeArgs, ()) -> ((), ());
        /// Sets the light or the dark Markdown page of every window
        set_page_light(PageLightArgs, ()) -> ((), ());
        /// Shows or hides the contents beside the Markdown page of every window
        set_contents_shown(ContentsShownArgs, ()) -> ((), ());
        /// Lists the hosts of the operator's SSH settings, in the order they stand there
        list_hosts((), ()) -> (Vec<String>, ());
        /// Trusts the host key that a question of the login showed, and has it recorded
        trust_host_key(QuestionArgs, ()) -> ((), ());
        /// Answers a question of the login with a password or passphrase, which is not kept
        answer_secret(QuestionArgs, SecretText) -> ((), ());
        /// Lists the folders of one folder on the server, while the operator types its path
        list_remote_folders(RemotePathArgs, ()) -> (RemoteFolderListing, ());
        /// Opens a folder of the server that the window is logged in to
        open_remote_folder(RemotePathArgs, ()) -> (OpenedFolder, ());
        /// Sends keys or a paste to the shell
        send_terminal_keys(TerminalArgs, Vec<u8>) -> ((), ());
        /// Gives the shell the new size of the screen
        resize_terminal(TerminalSizeArgs, ()) -> ((), ());
        /// Says that output was drawn, so the core may push more
        confirm_terminal_output(ConfirmArgs, ()) -> ((), ());
        /// Tells whether a program runs in front of the shell
        is_terminal_busy(TerminalArgs, ()) -> (bool, ());
        /// Lists the files of the folder for quick open, when the list is out of date
        prepare_quick_open(FolderArgs, ()) -> ((), ());
        /// Finds the files whose path holds the typed text, the best first
        find_files(FileQueryArgs, ()) -> (FoundFileList, ());
        /// Lists the uv environments of a notebook, nearest first, and keeps the search for its runs
        search_notebook_environments(NotebookArgs, ()) -> (NotebookEnvironments, ());
        /// Keeps the environment picked for a notebook, and stops its Python when it runs in another
        pick_notebook_environment(NotebookPickArgs, ()) -> ((), ());
        /// Queues one cell, and starts the notebook's Python first when none runs
        run_notebook_cell(NotebookCellArgs, String) -> ((), ());
        /// Interrupts the running cell of a notebook, and takes the waiting ones off
        stop_notebook_cell(NotebookArgs, ()) -> ((), ());
        /// Searches again, and starts the notebook's Python afresh
        restart_notebook_python(NotebookArgs, ()) -> (NotebookEnvironments, ());
        /// Ends the notebook's Python, and keeps the notebook open
        close_notebook_python(NotebookArgs, ()) -> ((), ());
        /// Hands over the events of the notebook's Pythons in order, and waits for the first
        read_notebook_events(NotebookArgs, ()) -> (Vec<NotebookEvent>, ());
    }
    streams {
        /// News of the window, for as long as its page lives
        notices(()) -> Notice;
        /// One login of the window, also after a lost connection; closing it cancels the login
        log_in(LoginArgs) -> LoginMessage;
        /// The shell of the window, in the open folder; closing it ends the shell
        open_terminal(TerminalStartArgs) -> TerminalMessage;
        /// One text search of the open folder; closing it stops the search
        search_text(SearchArgs) -> SearchMessage;
        /// The load of one PDF, whose bytes `read_pdf_chunk` hands over; closing it stops the load
        load_pdf(EntryArgs) -> PdfMessage;
        /// One notebook of the open folder, whose events `read_notebook_events` hands over; closing it stops its Python
        open_notebook(EntryArgs) -> NotebookMessage;
    }
}
