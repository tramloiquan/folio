//! call_error.rs — every named error that a call of a window page can end with
//! - The one place that turns the errors of the other crates into the form of the contract
//! - No error holds a text of a file, the arguments of a call, or a password
//! - Words of a server stay out of the log, through `log_form`

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::error::Error as StdError;

use serde::Serialize;
use tokio::task::JoinError;
use ts_rs::TS;

use browser_copies::Error as CopyError;
use documents::Error as TextError;
use folder_source::Error as FolderError;
use notebook_runner::{Error as NotebookError, Machine};
use search::Error as SearchError;
use settings::Error as SettingsError;
use shells::Error as ShellError;
use ssh_connection::Error as SshError;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why a call failed; the page picks its words by `kind`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS, thiserror::Error)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum CallError {
    /// The secret of the window is missing or wrong
    #[error("the call does not carry the secret of its window")]
    NotAllowed,
    /// The call does not fit the contract, which is a bug
    #[error("the call does not fit the contract: {reason}")]
    BadCall { reason: String },
    /// The folder number is not the one of this window's folder
    #[error("this window does not have that folder open")]
    FolderNotOpen,
    /// The folder is not in the recent list
    #[error("the folder is not in the recent list")]
    NotARecentFolder,
    /// The text is no path inside a folder
    #[error("the path is not usable")]
    BadPath,
    /// The path or link leads out of the open folder
    #[error("the path leads outside the open folder")]
    OutsideFolder,
    /// Nothing has that path
    #[error("nothing has that path")]
    NotFound,
    /// The operating system refuses
    #[error("the operating system gives no permission")]
    NoPermission,
    /// The entry is no folder
    #[error("the entry is not a folder")]
    NotAFolder,
    /// The entry is a folder or a device
    #[error("the entry is not a file")]
    NotAFile,
    /// The file is no picture that Folio shows
    #[error("the file is not a picture")]
    NotAnImage,
    /// The file is no text
    #[error("the file is not a text")]
    NotText,
    /// The file holds no PDF, whatever its name says
    #[error("the file is not a PDF")]
    NotAPdf,
    /// The name is taken, and nothing was replaced
    #[error("something has that name already")]
    AlreadyExists,
    /// A folder cannot move into itself
    #[error("a folder cannot move into itself")]
    IntoItself,
    /// The system trash did not take the entry, which is still there
    #[error("the entry did not go to the trash: {reason}")]
    TrashFailed { reason: String },
    /// Another program changed the file while it was read
    #[error("the file changed while it was read")]
    ChangedWhileRead,
    /// The window loads no PDF of that number, or the load was closed
    #[error("this window loads no such PDF")]
    PdfGone,
    /// The name of the file does not end in `.ipynb`
    #[error("the file is not a notebook")]
    NotANotebook,
    /// The window has no notebook of that number, or it was closed
    #[error("this window has no such notebook open")]
    NotebookGone,
    /// No environment of the last search can run; that search named the command that makes one
    #[error("no uv environment of the notebook can run")]
    NoEnvironment,
    /// The last search found no environment in the folder, relative to the opened folder
    #[error("the search found no environment in {folder:?}")]
    EnvironmentGone { folder: String },
    /// The environment has no Python that runs
    #[error("the environment in {folder:?} has no Python")]
    EnvironmentBroken { folder: String },
    /// The environment has no ipykernel, and its machine has no uv; `host` is `null` for this
    /// computer
    #[error("uv is not installed on the machine of the notebook")]
    UvMissing { host: Option<String> },
    /// The window already runs `limit` Pythons
    #[error("{limit} notebooks already run Python in this window")]
    TooManyPythons { limit: u32 },
    /// The Python of the notebook ended while the request was on its way
    #[error("the Python of the notebook has ended")]
    PythonEnded,
    /// The text cannot be the name of a font
    #[error("the text is not the name of a font")]
    BadFont,
    /// The font size is out of range
    #[error("a font size is {min} to {max}")]
    BadFontSize { min: u8, max: u8 },
    /// The file or page is over its limit
    #[error("{byte_count} bytes are over the limit of {max_byte_count}")]
    TooLarge {
        byte_count: u64,
        max_byte_count: u64,
    },
    /// The file is not UTF-8 text, so it takes no edit
    #[error("the file is read-only")]
    ReadOnly,
    /// The file takes no edit or check before it is opened
    #[error("the file is not open")]
    FileNotOpen,
    /// An edit of the file is not saved yet
    #[error("an edit of the file is not saved yet")]
    EditWaiting,
    /// The address is neither a web nor a mail address
    #[error("the address may not leave Folio")]
    AddressRefused,
    /// The text is no address of a server, or could pass as an option of the SSH program
    #[error("the text is not the address of a server")]
    BadAddress,
    /// The SSH program cannot use the operator's settings
    #[error("the SSH settings cannot be used: {message}")]
    BadSettings { message: String },
    /// No address was found for a machine of the login
    #[error("no address was found for {machine}")]
    HostNotFound { machine: String },
    /// On macOS, a machine of the local network was out of reach at once
    #[error(
        "{machine} could not be reached on port {port}: macOS may have kept Folio off the local \
         network"
    )]
    LocalNetworkBlocked { machine: String, port: u16 },
    /// A machine sent nothing back, so it may be switched off or not on this network
    #[error(
        "{machine} did not answer on port {port}: it may be switched off or not on this network"
    )]
    MachineAway { machine: String, port: u16 },
    /// A machine is on, but runs no SSH server on that port
    #[error("{machine} is on, but runs no SSH server on port {port}")]
    NoSshServer { machine: String, port: u16 },
    /// A machine of the login was out of reach for any other reason; `reason` can hold words of a
    /// server
    #[error("{machine} did not answer on port {port}: {reason}")]
    NoAnswer {
        machine: String,
        port: u16,
        reason: String,
    },
    /// The host key is not the recorded one, and nothing goes on from here
    #[error("the host key of {machine} is not the recorded one")]
    HostKeyChanged {
        machine: String,
        sent_fingerprint: String,
        /// The known hosts file that holds the old key, when the SSH program named it
        recorded_file: Option<String>,
        recorded_line_number: Option<u32>,
        /// Missing when the file could not be read
        recorded_fingerprint: Option<String>,
    },
    /// The machine did not accept any way to log in as `user`, the user the SSH program tried
    #[error("{machine} did not accept the login of {user}")]
    LoginRefused { machine: String, user: String },
    /// Any other end of a login, in the words of the SSH program, which a server can write into
    #[error("the login to {machine} failed: {message}")]
    LoginFailed { machine: String, message: String },
    /// The page closed the login, or the window left its connection
    #[error("the login was cancelled")]
    LoginCancelled,
    /// The password holds a line break, or is longer than the SSH program reads
    #[error("a password cannot hold a line break or be longer than {max_byte_count} bytes")]
    BadSecret { max_byte_count: u32 },
    /// The question was answered already, or its login has ended
    #[error("the question of the login is gone")]
    QuestionGone,
    /// The window has no shell of that number, or the shell has ended
    #[error("this window has no such terminal")]
    TerminalGone,
    /// The shell did not take its input in time
    #[error("the shell does not take input now")]
    TerminalBusy,
    /// The window has no login to its server
    #[error("the window is not connected to a server")]
    NotConnected,
    /// The connection was lost; whether the last request was carried out is unknown
    #[error("the connection to the server is lost")]
    ConnectionLost,
    /// The connection stands, but the server does not do what Folio needs
    #[error("the server did not {action}")]
    ServerRefused { action: String },
    /// Anything else, such as a full disk, with the cause in words
    #[error("{reason}")]
    Failed { reason: String },
}

impl CallError {
    /// - Names a call that does not fit the contract
    /// - Takes fixed words only, so nothing the page sent can reach a log line
    ///
    /// # Arguments
    /// - `reason`: what is wrong with the call
    ///
    /// # Returns
    /// - the error
    ///
    /// # Example
    /// - Input: `the arguments do not fit`
    /// - Output: `CallError::BadCall` with that reason
    pub(crate) fn bad_call(reason: &'static str) -> Self {
        Self::BadCall {
            reason: reason.to_owned(),
        }
    }

    /// - Gives the error in words that a log line may hold
    /// - Leaves out the words of a server, since a server can repeat a password in them
    ///
    /// # Returns
    /// - the message, without the part that came from a server
    ///
    /// # Example
    /// - Input: `LoginFailed` for `web-01` with the message `Password: hunter2`
    /// - Output: `the login to web-01 failed`
    pub(crate) fn log_form(&self) -> String {
        match self {
            Self::NoAnswer { machine, port, .. } => {
                format!("{machine} did not answer on port {port}")
            }
            Self::LoginFailed { machine, .. } => format!("the login to {machine} failed"),
            Self::EnvironmentGone { .. } => "the search found no such environment".to_owned(),
            Self::EnvironmentBroken { .. } => "the environment has no Python".to_owned(),
            _ => self.to_string(),
        }
    }

    /// - Turns an error with no name of its own into words, its causes included
    ///
    /// # Arguments
    /// - `err`: the error of another crate
    ///
    /// # Returns
    /// - `CallError::Failed` with the message of each cause, from the outside in
    ///
    /// # Example
    /// - Input: a write of `a.md` on a full disk
    /// - Output: the reason `cannot write a.md: No space left on device (os error 28)`
    fn failed(err: &dyn StdError) -> Self {
        Self::Failed {
            reason: cause_text(err),
        }
    }
}

impl From<FolderError> for CallError {
    /// - Names an error of the open folder
    ///
    /// # Arguments
    /// - `err`: the error of the folder source
    ///
    /// # Returns
    /// - the error of the contract
    ///
    /// # Example
    /// - Input: `folder_source::Error::NotFound`
    /// - Output: `CallError::NotFound`
    fn from(err: FolderError) -> Self {
        match err {
            FolderError::BadPath { .. } => Self::BadPath,
            FolderError::OutsideFolder { .. } => Self::OutsideFolder,
            FolderError::NotFound { .. } => Self::NotFound,
            FolderError::NoPermission { .. } => Self::NoPermission,
            FolderError::NotAFolder { .. } => Self::NotAFolder,
            FolderError::NotAFile { .. } => Self::NotAFile,
            FolderError::NotAnImage { .. } => Self::NotAnImage,
            FolderError::TooLarge {
                byte_count,
                max_byte_count,
                ..
            } => Self::TooLarge {
                byte_count,
                max_byte_count,
            },
            FolderError::ConnectionLost { .. } => Self::ConnectionLost,
            FolderError::ServerRefused { action, .. } => Self::ServerRefused {
                action: action.to_owned(),
            },
            FolderError::Changed { .. } => Self::ChangedWhileRead,
            FolderError::AlreadyExists { .. } => Self::AlreadyExists,
            FolderError::IntoItself { .. } => Self::IntoItself,
            FolderError::Trash { source, .. } => Self::TrashFailed {
                reason: cause_text(&source),
            },
            FolderError::Watch { .. }
            | FolderError::Io { .. }
            | FolderError::Stopped(_)
            | FolderError::BadPattern { .. } => Self::failed(&err),
        }
    }
}

impl From<TextError> for CallError {
    /// - Names an error of the open texts
    ///
    /// # Arguments
    /// - `err`: the error of the documents
    ///
    /// # Returns
    /// - the error of the contract
    ///
    /// # Example
    /// - Input: `documents::Error::EditWaiting`
    /// - Output: `CallError::EditWaiting`
    fn from(err: TextError) -> Self {
        match err {
            TextError::Folder(err) => err.into(),
            TextError::NotText { .. } => Self::NotText,
            TextError::ReadOnly { .. } => Self::ReadOnly,
            TextError::NotOpen { .. } => Self::FileNotOpen,
            TextError::EditWaiting { .. } => Self::EditWaiting,
            TextError::NotProven { .. }
            | TextError::NoDataFolder
            | TextError::Recovery { .. }
            | TextError::Stopped(_) => Self::failed(&err),
        }
    }
}

impl From<CopyError> for CallError {
    /// - Names an error of the web browser
    ///
    /// # Arguments
    /// - `err`: the error of the browser copies
    ///
    /// # Returns
    /// - the error of the contract
    ///
    /// # Example
    /// - Input: a program that cannot start
    /// - Output: `CallError::Failed` with the name of the program
    fn from(err: CopyError) -> Self {
        match err {
            CopyError::TooLarge {
                byte_count,
                max_byte_count,
            } => Self::TooLarge {
                byte_count,
                max_byte_count,
            },
            CopyError::Folder(err) => err.into(),
            CopyError::NotPdf { .. } => Self::NotAPdf,
            CopyError::NoCopyFolder
            | CopyError::Write { .. }
            | CopyError::Start { .. }
            | CopyError::Refused { .. }
            | CopyError::Stopped(_) => Self::failed(&err),
        }
    }
}

impl From<SshError> for CallError {
    /// - Names an error of a login or of the connection
    /// - A server's own words reach the page only as plain fields, which it shows as text
    ///
    /// # Arguments
    /// - `err`: the error of the SSH connection
    ///
    /// # Returns
    /// - the error of the contract
    ///
    /// # Example
    /// - Input: `ssh_connection::Error::HostKeyChanged` for `web-01`
    /// - Output: `CallError::HostKeyChanged` with both fingerprints
    fn from(err: SshError) -> Self {
        match err {
            SshError::BadAddress { .. } => Self::BadAddress,
            SshError::BadSettings { message } => Self::BadSettings { message },
            SshError::HostNotFound { machine } => Self::HostNotFound { machine },
            SshError::LocalNetworkBlocked { machine, port } => {
                Self::LocalNetworkBlocked { machine, port }
            }
            SshError::MachineAway { machine, port } => Self::MachineAway { machine, port },
            SshError::NoSshServer { machine, port } => Self::NoSshServer { machine, port },
            SshError::NoAnswer {
                machine,
                port,
                reason,
            } => Self::NoAnswer {
                machine,
                port,
                reason,
            },
            SshError::HostKeyChanged(change) => {
                let recorded_key = change.recorded_key;
                Self::HostKeyChanged {
                    machine: change.machine,
                    sent_fingerprint: change.sent_fingerprint,
                    recorded_file: recorded_key.as_ref().map(|key| key.file.clone()),
                    recorded_line_number: recorded_key
                        .as_ref()
                        .map(|key| u32::try_from(key.line_number).unwrap_or(u32::MAX)),
                    recorded_fingerprint: recorded_key.and_then(|key| key.fingerprint),
                }
            }
            SshError::LoginRefused { machine, user } => Self::LoginRefused { machine, user },
            SshError::LoginFailed { machine, message } => Self::LoginFailed { machine, message },
            SshError::LoginCancelled => Self::LoginCancelled,
            SshError::BadSecret { max_byte_count } => Self::BadSecret {
                max_byte_count: u32::try_from(max_byte_count).unwrap_or(u32::MAX),
            },
            SshError::NotConnected { .. } => Self::NotConnected,
            SshError::ConnectionLost { .. } => Self::ConnectionLost,
            // The server's reason is left out, so the page can name the step without its words
            SshError::SessionRefused { .. } => Self::ServerRefused {
                action: "open a session".to_owned(),
            },
            SshError::CommandRefused { .. } => Self::ServerRefused {
                action: "run a command".to_owned(),
            },
            // Only the Python of a notebook opens a session of this kind
            SshError::TooManySessions { limit, .. } => Self::TooManyPythons {
                limit: u32::try_from(limit).unwrap_or(u32::MAX),
            },
            SshError::AlreadyConnected { .. }
            | SshError::BadCommand { .. }
            | SshError::Io { .. } => Self::failed(&err),
        }
    }
}

impl From<ShellError> for CallError {
    /// - Names an error of a shell
    ///
    /// # Arguments
    /// - `err`: the error of the shells
    ///
    /// # Returns
    /// - its form in the contract
    ///
    /// # Example
    /// - Input: a shell that has ended
    /// - Output: `terminal_gone`
    fn from(err: ShellError) -> Self {
        match err {
            ShellError::Ssh(err) => err.into(),
            ShellError::NoFolder { .. } => Self::NotAFolder,
            ShellError::BadSize { .. } => Self::bad_call("the screen size is out of range"),
            ShellError::TooMuchInput { .. } => Self::bad_call("one input is too long"),
            ShellError::InputBusy => Self::TerminalBusy,
            ShellError::NotRunning => Self::TerminalGone,
            ShellError::Io { .. } => Self::failed(&err),
        }
    }
}

impl From<SearchError> for CallError {
    /// - Names an error of a search or of a file list, which is one of the open folder
    ///
    /// # Arguments
    /// - `err`: the error of the search
    ///
    /// # Returns
    /// - its form in the contract
    ///
    /// # Example
    /// - Input: a listing over a lost connection
    /// - Output: `connection_lost`
    fn from(err: SearchError) -> Self {
        match err {
            SearchError::Folder(err) => err.into(),
        }
    }
}

impl From<SettingsError> for CallError {
    /// - Names an error of the settings
    ///
    /// # Arguments
    /// - `err`: the error of the settings
    ///
    /// # Returns
    /// - its form in the contract
    ///
    /// # Example
    /// - Input: the font size 40
    /// - Output: `bad_font_size` with `10` and `24`
    fn from(err: SettingsError) -> Self {
        match err {
            SettingsError::BadFont { .. } => Self::BadFont,
            SettingsError::BadFontSize { min, max, .. } => Self::BadFontSize { min, max },
            SettingsError::NoSettingsFolder
            | SettingsError::Read { .. }
            | SettingsError::NewerVersion { .. }
            | SettingsError::Write { .. }
            | SettingsError::BadNotebookChoice { .. } => Self::failed(&err),
        }
    }
}

impl From<NotebookError> for CallError {
    /// - Names an error of a notebook's search or of the start of its Python
    ///
    /// # Arguments
    /// - `err`: the error of the notebook runner
    ///
    /// # Returns
    /// - the named error
    ///
    /// # Example
    /// - Input: a fourth Python in one window
    /// - Output: `CallError::TooManyPythons` with the limit 3
    fn from(err: NotebookError) -> Self {
        match err {
            NotebookError::BadPath { .. } => Self::BadPath,
            NotebookError::EnvironmentGone { folder } => Self::EnvironmentGone { folder },
            NotebookError::EnvironmentBroken { folder } => Self::EnvironmentBroken { folder },
            NotebookError::UvMissing { machine } => Self::UvMissing {
                host: match machine {
                    Machine::ThisComputer => None,
                    Machine::Server { host } => Some(host),
                },
            },
            NotebookError::TooManyRunning { limit } => Self::TooManyPythons {
                limit: u32::try_from(limit).unwrap_or(u32::MAX),
            },
            NotebookError::KernelEnded => Self::PythonEnded,
            NotebookError::Ssh(err) => err.into(),
            NotebookError::BadSearchAnswer
            | NotebookError::BadMessage
            | NotebookError::Io { .. } => Self::failed(&err),
        }
    }
}

impl From<JoinError> for CallError {
    /// - Names work that ended before its answer, because it panicked or Folio is ending
    ///
    /// # Arguments
    /// - `err`: what the runtime says
    ///
    /// # Returns
    /// - `CallError::Failed`
    ///
    /// # Example
    /// - Input: work that was stopped at the end of the program
    /// - Output: the reason `task 7 was cancelled`
    fn from(err: JoinError) -> Self {
        Self::failed(&err)
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Puts an error and each of its causes into one line, from the outside in
///
/// # Arguments
/// - `err`: the error
///
/// # Returns
/// - the messages with `: ` between them
///
/// # Example
/// - Input: a write of `a.md` on a full disk
/// - Output: `cannot write a.md: No space left on device (os error 28)`
fn cause_text(err: &dyn StdError) -> String {
    std::iter::successors(Some(err), |cause| (*cause).source())
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(": ")
}
