//! python_process.rs — one running Python with its helper, here or on the server
//! - Gives the task of a Python one way to write, read, and end it on either machine
//! - Dropping it ends it too: the input closes, and the helper cleans up

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::Permissions,
    os::unix::fs::PermissionsExt,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use rustix::process::{Pid, Signal, kill_process_group};
use ssh_connection::{CommandStream, Error as SshError, ServerCommand, SshConnection};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, sink},
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command},
    task::JoinHandle,
    time::timeout,
};

use crate::{
    Error,
    start_command::{HELPER_TEXT, PRIVATE_FOLDER_PREFIX},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// After a stop, a Python that still runs this long gets its process group ended
pub(crate) const END_GRACE: Duration = Duration::from_secs(3);

/// - The last part of a local error text is kept, since uv and Python write their reason at the end
const MAX_ERROR_TEXT_BYTE_COUNT: usize = 64 * 1024;

/// The room of one read, so a fast cell is read in large pieces
const READ_BYTE_COUNT: usize = 64 * 1024;

/// The end of the error text comes this soon after the end of the process
const ERROR_TEXT_TIME_LIMIT: Duration = Duration::from_millis(500);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// How a Python process ended
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProcessEnd {
    /// Missing when a signal ended it, or when the session was cut
    pub(crate) exit_code: Option<i32>,
    pub(crate) error_text: Vec<u8>,
    /// The login under a remote Python ended
    pub(crate) is_connection_lost: bool,
}

/// The running program of a local Python
#[derive(Debug)]
pub(crate) struct LocalProcess {
    child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
    /// The last `MAX_ERROR_TEXT_BYTE_COUNT` bytes of its error text, which a task keeps
    error_tail: Arc<Mutex<Vec<u8>>>,
    error_reader: JoinHandle<()>,
    /// Goes away with the process, also when the helper could not remove it
    private_folder: TempDir,
}

/// One running Python with its helper, here or on the server
#[derive(Debug)]
pub(crate) enum PythonProcess {
    Local(Box<LocalProcess>),
    Remote(Box<CommandStream>),
}

impl PythonProcess {
    /// - Makes the private folder of a local Python, which only the operator's account can enter
    ///
    /// # Returns
    /// - the folder, which goes away with its value
    ///
    /// # Errors
    /// - `Error::Io` when the temporary folder takes no folder
    ///
    /// # Example
    /// - Input: a call before a start
    /// - Output: a folder such as `/tmp/folio-k-ab12cd` with mode `0700`
    pub(crate) fn make_private_folder() -> Result<TempDir, Error> {
        tempfile::Builder::new()
            .prefix(PRIVATE_FOLDER_PREFIX)
            // without a mode, other accounts could read the cell history that IPython keeps inside
            .permissions(Permissions::from_mode(0o700))
            .tempdir()
            .map_err(Error::io("make the private folder of Python"))
    }

    /// - Starts a Python on this computer, and sends it the helper
    ///
    /// # Arguments
    /// - `command`: the command from `build_local_command`
    /// - `private_folder`: the folder that the command names
    ///
    /// # Returns
    /// - the running process
    ///
    /// # Errors
    /// - `Error::Io` when the program cannot be started
    ///
    /// # Example
    /// - Input: the command of an environment's own Python
    /// - Output: a process whose first message will be `ready`
    pub(crate) async fn start_local(
        mut command: Command,
        private_folder: TempDir,
    ) -> Result<Self, Error> {
        let action = "start Python";
        let mut child = command.spawn().map_err(Error::io(action))?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(Error::io(action)(std::io::Error::other(
                "a stream is missing",
            )));
        };
        let error_tail = Arc::new(Mutex::new(Vec::new()));
        let error_reader = tokio::spawn(keep_error_tail(stderr, Arc::clone(&error_tail)));
        let mut process = Self::Local(Box::new(LocalProcess {
            child,
            stdin,
            stdout,
            error_tail,
            error_reader,
            private_folder,
        }));
        process.send_helper().await?;
        Ok(process)
    }

    /// - Starts a Python on the server inside the window's login, and sends it the helper
    ///
    /// # Arguments
    /// - `connection`: the open login
    /// - `command`: the command from `build_remote_command`
    ///
    /// # Returns
    /// - the running process
    ///
    /// # Errors
    /// - `Error::Ssh` when the server does not run it, or the login has ended
    ///
    /// # Example
    /// - Input: an open login, and the command of a notebook
    /// - Output: a process on the server, with no second login
    pub(crate) async fn start_remote(
        connection: &SshConnection,
        command: &ServerCommand,
    ) -> Result<Self, Error> {
        let stream = connection.open_input_command(command).await?;
        let mut process = Self::Remote(Box::new(stream));
        process.send_helper().await?;
        Ok(process)
    }

    /// - Sends the helper's text, which the loader waits for
    /// - A program that ended before it read anything is no fault here: its end says why
    ///
    /// # Errors
    /// - `Error::Ssh` when the login has ended
    ///
    /// # Example
    /// - Input: a uv that ends at once, since its cache lacks `ipykernel`
    /// - Output: `Ok(())`, and the reason in the end of the process
    async fn send_helper(&mut self) -> Result<(), Error> {
        match self.write(HELPER_TEXT.as_bytes()).await {
            Err(Error::Io { .. } | Error::Ssh(SshError::SessionRefused { .. })) => Ok(()),
            outcome => outcome,
        }
    }

    /// - Writes bytes to the helper's input
    ///
    /// # Arguments
    /// - `bytes`: the helper's text, or a line of `encode_command`
    ///
    /// # Errors
    /// - `Error::Io` or `Error::Ssh` when the helper or the login has ended
    ///
    /// # Example
    /// - Input: the line `{"op":"ping"}`
    /// - Output: `Ok(())`
    pub(crate) async fn write(&mut self, bytes: &[u8]) -> Result<(), Error> {
        match self {
            Self::Local(process) => process
                .stdin
                .write_all(bytes)
                .await
                .map_err(Error::io("write to Python")),
            Self::Remote(stream) => Ok(stream.write(bytes).await?),
        }
    }

    /// - Adds the next piece of the helper's output to the buffer; dropping the wait loses nothing
    ///
    /// # Arguments
    /// - `buffer`: where the bytes are added
    ///
    /// # Returns
    /// - how many bytes were added; `0` is the end
    ///
    /// # Errors
    /// - `Error::Io` or `Error::Ssh` when the stream fails
    ///
    /// # Example
    /// - Input: a helper that wrote `{"ev":"idle"}`
    /// - Output: the length of that line
    pub(crate) async fn read(&mut self, buffer: &mut Vec<u8>) -> Result<usize, Error> {
        match self {
            Self::Local(process) => {
                buffer.reserve(READ_BYTE_COUNT);
                process
                    .stdout
                    .read_buf(buffer)
                    .await
                    .map_err(Error::io("read from Python"))
            }
            Self::Remote(stream) => Ok(stream.read(buffer).await?),
        }
    }

    /// - Closes the input, which makes the helper end the kernel, and waits for the end
    /// - A local Python that runs on after the grace time is ended by force
    /// - A remote one is ended by its server: the helper there ends itself within the same time
    ///
    /// # Arguments
    /// - `grace`: how long a local Python may take
    ///
    /// # Returns
    /// - how the process ended, with the last words of uv, Python, or the helper
    ///
    /// # Example
    /// - Input: an idle Python
    /// - Output: exit code `0`, and no process and no private folder left
    pub(crate) async fn end(self, grace: Duration) -> ProcessEnd {
        match self {
            Self::Local(process) => end_local(*process, grace).await,
            Self::Remote(stream) => match stream.finish_with_error_text().await {
                Ok((exit_code, error_text)) => ProcessEnd {
                    exit_code,
                    error_text,
                    is_connection_lost: false,
                },
                Err(err) => ProcessEnd {
                    exit_code: None,
                    error_text: Vec::new(),
                    is_connection_lost: is_lost_login(&err),
                },
            },
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether an error of the connection means that the login is gone
///
/// # Arguments
/// - `err`: the error
///
/// # Returns
/// - whether the login was lost or closed
///
/// # Example
/// - Input: `SshError::ConnectionLost`
/// - Output: `true`
pub(crate) fn is_lost_login(err: &SshError) -> bool {
    matches!(
        err,
        SshError::ConnectionLost { .. } | SshError::NotConnected { .. }
    )
}

/// - Reads the error text of a local Python to its end, and keeps its last part
///
/// # Arguments
/// - `stderr`: the stream
/// - `error_tail`: where the last part is kept
///
/// # Example
/// - Input: a Python that warns about a package a thousand times
/// - Output: the last warnings
async fn keep_error_tail(mut stderr: ChildStderr, error_tail: Arc<Mutex<Vec<u8>>>) {
    let mut chunk = Vec::with_capacity(READ_BYTE_COUNT);
    // a stream that fails has nothing more to say, just as one that ends
    while stderr
        .read_buf(&mut chunk)
        .await
        .is_ok_and(|count| count > 0)
    {
        let mut tail = error_tail.lock().unwrap_or_else(PoisonError::into_inner);
        tail.append(&mut chunk);
        let extra_count = tail.len().saturating_sub(MAX_ERROR_TEXT_BYTE_COUNT);
        tail.drain(..extra_count);
    }
}

/// - Ends a Python of this computer, first by its closed input and then by force
///
/// # Arguments
/// - `process`: the running program
/// - `grace`: how long it may take by itself
///
/// # Returns
/// - how it ended
///
/// # Example
/// - Input: a uv that is still fetching packages, which reads no input
/// - Output: no exit code, after the grace time
async fn end_local(process: LocalProcess, grace: Duration) -> ProcessEnd {
    let LocalProcess {
        mut child,
        stdin,
        mut stdout,
        error_tail,
        mut error_reader,
        private_folder,
    } = process;
    let group = child
        .id()
        .and_then(|id| i32::try_from(id).ok())
        .and_then(Pid::from_raw);
    drop(stdin);
    let status = timeout(grace, async {
        // a helper that still has events to write would wait for a reader
        let _ = tokio::io::copy(&mut stdout, &mut sink()).await;
        child.wait().await
    })
    .await;
    let exit_code = match status {
        Ok(status) => status.ok().and_then(|status| status.code()),
        Err(_) => {
            tracing::warn!("python_ended_by_force");
            // the group may have ended meanwhile, and then there is nothing to end
            if let Some(group) = group {
                let _ = kill_process_group(group, Signal::KILL);
            }
            let _ = child.wait().await;
            None
        }
    };
    // a program that a cell left behind can hold the stream open, so the wait is short
    if timeout(ERROR_TEXT_TIME_LIMIT, &mut error_reader)
        .await
        .is_err()
    {
        error_reader.abort();
    }
    let error_text = error_tail
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    // the helper removes the folder itself, and a folder that is gone is what is wanted
    let _ = private_folder.close();
    ProcessEnd {
        exit_code,
        error_text,
        is_connection_lost: false,
    }
}
