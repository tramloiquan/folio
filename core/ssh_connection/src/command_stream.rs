//! command_stream.rs — a command whose output is read while it runs, and whose input can be written
//! - A server sends no signal to a command that has no terminal, so closing its input is how such a
//!   command is stopped
//! - A script that runs long therefore reads its input, and ends all it started when that closes

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{path::Path, process::Stdio};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, sink},
    process::{Child, ChildStdin, ChildStdout},
    sync::OwnedSemaphorePermit,
    task::JoinSet,
    time::timeout,
};

use crate::{
    Error, REQUEST_TIME_LIMIT, SshConnection,
    session::{
        END_TIME_LIMIT, MAX_GREETING_BYTE_COUNT, SSH_FAILURE_CODE, pick_reason, read_error_text,
        rs_after_marker, session_command,
    },
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The room of one read, so a fast command is read in large pieces
const READ_BYTE_COUNT: usize = 32 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The running SSH program of a stream, and the place it holds
#[derive(Debug)]
pub(crate) struct StreamRun {
    pub(crate) child: Child,
    pub(crate) stdin: ChildStdin,
    pub(crate) stdout: ChildStdout,
    pub(crate) error_reader: JoinSet<Vec<u8>>,
    pub(crate) place: OwnedSemaphorePermit,
}

/// A command that runs on the server while its output is read; dropping it closes its input
#[derive(Debug)]
pub struct CommandStream {
    /// Missing once the command has been ended
    run: Option<StreamRun>,
    /// Output that arrived with the marker
    head: Vec<u8>,
    login_id: u64,
    connection: SshConnection,
}

impl CommandStream {
    /// - Adds the next piece of output to the buffer, as soon as there is one
    /// - There is no time limit, since a search may find nothing for a long time; a silent network
    ///   ends the login by itself
    /// - Dropping the wait loses nothing
    ///
    /// # Arguments
    /// - `buffer`: where the bytes are added
    ///
    /// # Returns
    /// - how many bytes were added; `0` is the end of the output
    ///
    /// # Errors
    /// - `Error::Io` when the stream fails
    ///
    /// # Example
    /// - Input: a script that printed `a\n`
    /// - Output: `2`, and `0` once the script has ended
    pub async fn read(&mut self, buffer: &mut Vec<u8>) -> Result<usize, Error> {
        let count = if self.head.is_empty() {
            match self.run.as_mut() {
                Some(run) => {
                    buffer.reserve(READ_BYTE_COUNT);
                    run.stdout
                        .read_buf(buffer)
                        .await
                        .map_err(Error::io("read the answer of the server"))?
                }
                None => 0,
            }
        } else {
            let count = self.head.len();
            buffer.append(&mut self.head);
            count
        };
        Ok(count)
    }

    /// - Writes bytes to the input of the command
    ///
    /// # Arguments
    /// - `bytes`: what the script reads
    ///
    /// # Errors
    /// - `Error::ConnectionLost` or `Error::NotConnected` when the login ended under the command,
    ///   also when the server takes nothing for `REQUEST_TIME_LIMIT`
    /// - `Error::SessionRefused` when the command alone has ended
    ///
    /// # Example
    /// - Input: `a\n` for the script `cat`
    /// - Output: `Ok(())`, and `read` gives `a\n` back
    pub async fn write(&mut self, bytes: &[u8]) -> Result<(), Error> {
        let written = match self.run.as_mut() {
            Some(run) => {
                timeout(REQUEST_TIME_LIMIT, async {
                    run.stdin.write_all(bytes).await?;
                    run.stdin.flush().await
                })
                .await
            }
            None => Ok(Err(std::io::ErrorKind::BrokenPipe.into())),
        };
        match written {
            Ok(Ok(())) => Ok(()),
            Ok(Err(err)) => Err(self
                .connection
                .explain_session_end(self.login_id, err.to_string())
                .await),
            Err(_) => {
                self.connection.report_lost();
                Err(self
                    .connection
                    .explain_session_end(self.login_id, "the server takes no input".to_owned())
                    .await)
            }
        }
    }

    /// - Closes the input, reads what is left, and gives the exit code
    ///
    /// # Returns
    /// - the exit code of the script, or `None` when the SSH program had to be killed
    ///
    /// # Errors
    /// - `Error::ConnectionLost` or `Error::NotConnected` when the login ended under the command
    ///
    /// # Example
    /// - Input: a script that ends with `exit 3`
    /// - Output: `Some(3)`
    pub async fn finish(self) -> Result<Option<i32>, Error> {
        self.finish_with_error_text()
            .await
            .map(|(exit_code, _)| exit_code)
    }

    /// - Closes the input, reads what is left, and gives the exit code with the error text
    ///
    /// # Returns
    /// - the exit code of the script, or `None` when the SSH program had to be killed
    /// - the first 64 KiB of what the script wrote as errors
    ///
    /// # Errors
    /// - `Error::ConnectionLost` or `Error::NotConnected` when the login ended under the command
    ///
    /// # Example
    /// - Input: a script that ends with `echo no >&2; exit 3`
    /// - Output: `(Some(3), b"no\n")`
    pub async fn finish_with_error_text(mut self) -> Result<(Option<i32>, Vec<u8>), Error> {
        let (exit_code, error_text) = match self.run.take() {
            Some(run) => end_run(run).await,
            None => (None, Vec::new()),
        };
        // a login that ends cuts its commands, and looks like a failure of the SSH program
        let lost = if exit_code.is_none_or(|code| code == SSH_FAILURE_CODE) {
            Some(
                self.connection
                    .explain_session_end(self.login_id, String::new())
                    .await,
            )
        } else {
            None
        };
        match lost {
            Some(err @ (Error::ConnectionLost { .. } | Error::NotConnected { .. })) => Err(err),
            _ => Ok((exit_code, error_text)),
        }
    }
}

impl Drop for CommandStream {
    /// - Closes the input of a command that still runs, which tells its script to stop
    /// - The command keeps its place until it has ended, so commands cannot pile up on the server
    fn drop(&mut self) {
        if let Some(run) = self.run.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            // without a runtime the program is ending, and the dropped child is killed
            runtime.spawn(end_run(run));
        }
    }
}

/// How the start of a stream went
#[derive(Debug)]
pub(crate) enum StreamOutcome {
    Running(Box<CommandStream>),
    /// The marker never came; `has_ssh_failed` tells a missing session from a missing shell
    Unanswered {
        has_ssh_failed: bool,
        message: String,
    },
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Closes the input, drops the rest of the output, and waits for the end of the program
/// - A program that does not end within `REQUEST_TIME_LIMIT` is killed
///
/// # Arguments
/// - `run`: the running program
///
/// # Returns
/// - the exit code, or `None` when the program was killed
/// - the first part of the error text
///
/// # Example
/// - Input: a search that waits for its input to close
/// - Output: `Some(0)` with no error text, and nothing of the search left on the server
async fn end_run(run: StreamRun) -> (Option<i32>, Vec<u8>) {
    let StreamRun {
        mut child,
        stdin,
        mut stdout,
        mut error_reader,
        place,
    } = run;
    drop(stdin);
    let status = timeout(REQUEST_TIME_LIMIT, async {
        // output that is still on its way would keep the session open
        let _ = tokio::io::copy(&mut stdout, &mut sink()).await;
        child.wait().await
    })
    .await;
    let exit_code = match status {
        Ok(status) => status.ok().and_then(|status| status.code()),
        Err(_) => {
            // the program may have ended meanwhile, and then there is nothing to kill
            let _ = child.kill().await;
            None
        }
    };
    let error_text = timeout(END_TIME_LIMIT, error_reader.join_next())
        .await
        .ok()
        .flatten()
        .and_then(Result::ok)
        .unwrap_or_default();
    drop(place);
    (exit_code, error_text)
}

//////////////////////////////////////////////////////////////////////
// START STREAM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads up to the marker line, which the server prints before the script runs
///
/// # Arguments
/// - `stdout`: the output of the SSH program
/// - `marker`: the digits of the marker
///
/// # Returns
/// - what came after the marker line, or `None` when the output ended or grew too long without it
///
/// # Errors
/// - `Error::Io` when the stream fails
///
/// # Example
/// - Input: `Welcome!\n42\na` and the marker `42`
/// - Output: `a`
async fn ss_read_marker(stdout: &mut ChildStdout, marker: &str) -> Result<Option<Vec<u8>>, Error> {
    let mut content = Vec::new();
    loop {
        let rest = rs_after_marker(&content, marker);
        if rest.is_some() || content.len() > MAX_GREETING_BYTE_COUNT {
            break Ok(rest);
        }
        let count = stdout
            .read_buf(&mut content)
            .await
            .map_err(Error::io("read the answer of the server"))?;
        if count == 0 {
            break Ok(None);
        }
    }
}

/// - Starts one encoded command and waits until the server runs it
///
/// # Arguments
/// - `connection`: the connection, which stays open as long as the stream
/// - `login_id`: the login that the command belongs to
/// - `shared_socket`: the socket of the shared connection
/// - `command_line`: the text from `ServerCommand::encode`
/// - `marker`: the marker in that text
/// - `place`: the place the stream holds until it has ended
///
/// # Returns
/// - the running stream, or what is known when the command never started
///
/// # Errors
/// - `Error::Io` when the SSH program cannot be started or read
///
/// # Example
/// - Input: the command of a search
/// - Output: `Running`, with the matches still to come
pub(crate) async fn start_stream(
    connection: SshConnection,
    login_id: u64,
    shared_socket: &Path,
    command_line: &str,
    marker: &str,
    place: OwnedSemaphorePermit,
) -> Result<StreamOutcome, Error> {
    let action = "start a session";
    let mut child = session_command(shared_socket)
        .args(["--", "folio", command_line])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(Error::io(action))?;
    let (Some(stdin), Some(mut stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        return Err(Error::io(action)(std::io::Error::other(
            "a stream is missing",
        )));
    };
    let mut error_reader = JoinSet::new();
    error_reader.spawn(read_error_text(stderr));
    let outcome = match ss_read_marker(&mut stdout, marker).await? {
        Some(head) => StreamOutcome::Running(Box::new(CommandStream {
            run: Some(StreamRun {
                child,
                stdin,
                stdout,
                error_reader,
                place,
            }),
            head,
            login_id,
            connection,
        })),
        None => {
            drop(stdin);
            let status = timeout(END_TIME_LIMIT, child.wait()).await;
            let error_text = timeout(END_TIME_LIMIT, error_reader.join_next())
                .await
                .ok()
                .flatten()
                .and_then(Result::ok)
                .unwrap_or_default();
            let exit_code = status
                .ok()
                .and_then(Result::ok)
                .and_then(|status| status.code());
            StreamOutcome::Unanswered {
                has_ssh_failed: exit_code.is_none_or(|code| code == SSH_FAILURE_CODE),
                message: pick_reason(&error_text),
            }
        }
    };
    Ok(outcome)
}
