//! ssh_process.rs — the running SSH program, together with everything it started
//! - A jump host's login and the password helper are programs of their own, so all of them share
//!   one process group and end together

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{path::Path, process::Stdio, time::Duration};

use rustix::process::{Pid, Signal, kill_process_group};
use tokio::{
    io::AsyncReadExt,
    process::{Child, ChildStderr, Command},
    time::{Instant, sleep_until, timeout},
};

use crate::{
    Error,
    password_helper::{ASKPASS_REQUIRE_VAR, ASKPASS_VAR},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The SSH program of the operating system, so another program named `ssh` cannot take its place
pub(crate) const SSH_PROGRAM: &str = "/usr/bin/ssh";

/// The SSH program closes its connections and ends well within this time
const STOP_TIME_LIMIT: Duration = Duration::from_secs(2);

/// What the program wrote before its end is read well within this time
const LAST_WORDS_TIME_LIMIT: Duration = Duration::from_millis(300);

/// A line of the SSH program is far shorter; a longer one is a banner of the server
const MAX_LINE_BYTE_COUNT: usize = 8 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A login in progress or an open connection; dropping it kills the whole process group
#[derive(Debug)]
pub(crate) struct SshProcess {
    child: Child,
    stderr: Option<ChildStderr>,
    unread: Vec<u8>,
    /// Set when the program has ended, while something it started may still hold the pipe
    last_words_end: Option<Instant>,
}

impl SshProcess {
    /// - Starts the SSH program with its messages on a pipe and nothing else to read or write
    ///
    /// # Arguments
    /// - `command`: a command from `ssh_command`
    ///
    /// # Returns
    /// - the running program
    ///
    /// # Errors
    /// - `Error::Io` when it cannot be started
    ///
    /// # Example
    /// - Input: a login command
    /// - Output: a program whose first message is its version
    pub(crate) fn start(mut command: Command) -> Result<Self, Error> {
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(Error::io("start the SSH program"))?;
        Ok(Self {
            stderr: child.stderr.take(),
            child,
            unread: Vec::new(),
            last_words_end: None,
        })
    }

    /// - Waits for the next message; dropping the wait loses nothing
    ///
    /// # Returns
    /// - one line, or `None` once the program has ended and its last words are read
    ///
    /// # Example
    /// - Input: the program starts to log in
    /// - Output: `debug1: Connecting to web-01 port 22.`
    pub(crate) async fn next_message(&mut self) -> Option<String> {
        loop {
            let line_end = self.unread.iter().position(|byte| *byte == b'\n');
            let line_length = line_end.map_or(self.unread.len(), |line_end| line_end + 1);
            let is_whole = line_end.is_some() || line_length >= MAX_LINE_BYTE_COUNT;
            match &mut self.stderr {
                Some(stderr) if !is_whole => {
                    let last_words_end = self.last_words_end;
                    tokio::select! {
                        biased;
                        read = stderr.read_buf(&mut self.unread) => {
                            if !matches!(read, Ok(byte_count) if byte_count > 0) {
                                self.stderr = None;
                            }
                        }
                        _ = self.child.wait(), if last_words_end.is_none() => {
                            self.last_words_end = Some(Instant::now() + LAST_WORDS_TIME_LIMIT);
                        }
                        () = sleep_until(last_words_end.unwrap_or_else(Instant::now)),
                            if last_words_end.is_some() =>
                        {
                            self.stderr = None;
                        }
                    }
                }
                None if self.unread.is_empty() => {
                    // the answer is the same as the one read above, or comes when the program ends
                    let _ = self.child.wait().await;
                    break None;
                }
                _ => {
                    let line = self.unread.drain(..line_length).collect::<Vec<_>>();
                    break Some(String::from_utf8_lossy(&line).trim_end().to_owned());
                }
            }
        }
    }

    /// - Gives the number of the program, which a question of its own carries
    ///
    /// # Returns
    /// - the number, or `None` once the program has ended
    ///
    /// # Example
    /// - Input: a running login
    /// - Output: `23067`
    pub(crate) fn id(&self) -> Option<u32> {
        self.child.id()
    }

    /// - Ends the program and everything it started, first with a request and then by force
    ///
    /// # Example
    /// - Input: an open connection
    /// - Output: the server sees the login close, and no process is left
    pub(crate) async fn stop(mut self) {
        self.signal_group(Signal::TERM);
        if timeout(STOP_TIME_LIMIT, self.child.wait()).await.is_err() {
            self.signal_group(Signal::KILL);
            // a killed program always ends
            let _ = self.child.wait().await;
        }
    }

    /// - Sends a signal to the program and everything it started, unless it has ended
    ///
    /// # Arguments
    /// - `signal`: the signal
    ///
    /// # Example
    /// - Input: `Signal::TERM`
    /// - Output: the login of the jump host gets it too
    fn signal_group(&self, signal: Signal) {
        let group = self
            .child
            .id()
            .and_then(|number| i32::try_from(number).ok())
            .and_then(Pid::from_raw);
        if let Some(group) = group
            && let Err(err) = kill_process_group(group, signal)
        {
            tracing::warn!(error = %err, "ssh_program_not_signalled");
        }
    }
}

impl Drop for SshProcess {
    /// - Leaves no SSH program behind when Folio ends before it could close the connection
    ///
    /// # Example
    /// - Input: the runtime stops while a connection is open
    /// - Output: the process group is killed
    fn drop(&mut self) {
        self.signal_group(Signal::KILL);
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts the arguments of any run of the SSH program
/// - The run gets no way to ask a question, a process group of its own, and ends when it is dropped
///
/// # Returns
/// - the command, by its full path
///
/// # Example
/// - Input: Folio started from a terminal that has `SSH_ASKPASS` set
/// - Output: a command without that variable
pub(crate) fn ssh_command() -> Command {
    let mut command = Command::new(SSH_PROGRAM);
    command
        .env_remove(ASKPASS_VAR)
        .env_remove(ASKPASS_REQUIRE_VAR)
        .stdin(Stdio::null())
        .current_dir(Path::new("/"))
        .process_group(0)
        .kill_on_drop(true);
    command
}
