//! session.rs — one session inside the shared connection of a login
//! - A session cannot log in by itself: it reads no settings, and the only way to the network it
//!   knows is a program that ends at once
//! - It works through the shared connection, or not at all

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use tokio::{
    io::{AsyncRead, AsyncReadExt, Join, sink},
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command},
    task::JoinSet,
    time::timeout,
};

use crate::{
    Error, ServerCommand, SshConnection,
    runtime_folder::random_hex,
    ssh_process::{SSH_PROGRAM, ssh_command},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Stands in for the network when the shared connection takes no session, and ends at once
const NO_NETWORK_PROGRAM: &str = "/usr/bin/false";

/// Room for what the start-up files of a server print before a result
pub(crate) const MAX_GREETING_BYTE_COUNT: usize = 64 * 1024;

/// An error text longer than this is cut, and the rest is read and dropped
const MAX_ERROR_TEXT_BYTE_COUNT: u64 = 64 * 1024;

/// A session whose connection or output ended ends itself well within this time
pub(crate) const END_TIME_LIMIT: Duration = Duration::from_secs(1);

/// The exit code with which the SSH program reports a failure of its own
pub(crate) const SSH_FAILURE_CODE: i32 = 255;

/// - Runs in `/bin/sh` on the server: goes to the folder, and falls back to the home folder
/// - Notes its process number in a file named by the random `$2`, made new and readable by the
///   account only; `exec` keeps the number for the account's own shell, started as a login shell
const SHELL_SCRIPT: &str = concat!(
    r#"cd -- "$1" 2>/dev/null; "#,
    r#"(umask 077; set -C; printf %s "$$" > "${TMPDIR:-/tmp}/folio-shell-$2") 2>/dev/null; "#,
    r#"exec "${SHELL:-/bin/sh}" -l"#,
);

/// - Reads the note of `$1`, and prints `front` when the shell's group is the group in front of
///   its terminal and `behind` otherwise, from `/proc` or else from the `+` that `ps` shows
/// - Exits `3` without a note, and `4` when the shell is gone
const FRONT_SCRIPT: &str = concat!(
    r#"f="${TMPDIR:-/tmp}/folio-shell-$1"; [ -r "$f" ] || exit 3; p=$(cat -- "$f"); "#,
    r#"kill -0 "$p" 2>/dev/null || exit 4; "#,
    r#"if [ -r "/proc/$p/stat" ]; then s=$(cat "/proc/$p/stat"); set -- ${s##*) }; "#,
    r#"if [ "$3" = "$6" ]; then echo front; else echo behind; fi; "#,
    r#"elif ps -o stat= -p "$p" | grep -q "+"; then echo front; else echo behind; fi"#,
);

/// Removes the note of `$1`
const FORGET_SCRIPT: &str = r#"rm -f -- "${TMPDIR:-/tmp}/folio-shell-$1""#;

/// The random bytes of the note's name, written as hex, so no other session can guess it
const NOTE_BYTE_COUNT: usize = 16;

/// The exit code of `FRONT_SCRIPT` when the shell is gone
const SHELL_GONE_CODE: i32 = 4;

/// What `FRONT_SCRIPT` prints at most
const MAX_FRONT_BYTE_COUNT: usize = 64;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What a command on the server gave back
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    /// Missing when the output was cut, because the command was stopped then
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// The command had more to say than the caller wanted to read
    pub is_cut: bool,
}

/// How a session with a command ended
#[derive(Debug)]
pub(crate) enum SessionOutcome {
    Answered(CommandOutput),
    /// The marker never came; `has_ssh_failed` tells a missing session from a missing shell
    Unanswered {
        has_ssh_failed: bool,
        message: String,
    },
}

/// Both directions of a file transfer, for any client of the SFTP protocol
pub type TransferStream = Join<ChildStdout, ChildStdin>;

/// An SFTP session: the raw stream, and the session that carries it
#[derive(Debug)]
pub struct FileTransfer {
    pub stream: TransferStream,
    pub session: TransferSession,
}

/// Keeps the session of a file transfer open; dropping it ends the session
#[derive(Debug)]
pub struct TransferSession {
    child: Child,
    stderr: ChildStderr,
    login_id: u64,
    connection: SshConnection,
}

impl TransferSession {
    /// - Tells whether the login that carries the session is still the open one
    /// - A session can still end by itself, which only its stream shows
    ///
    /// # Returns
    /// - `false` once the login has ended, also when a new one is open by now
    ///
    /// # Example
    /// - Input: a session from before the operator reconnected
    /// - Output: `false`
    pub fn is_current(&self) -> bool {
        self.connection
            .present_login()
            .is_ok_and(|(login_id, _)| login_id == self.login_id)
    }

    /// - Says why the stream ended, once it did
    ///
    /// # Returns
    /// - `Error::ConnectionLost` or `Error::NotConnected` when the login is gone
    /// - `Error::SessionRefused` when the server did not allow the session, or ended it
    ///
    /// # Example
    /// - Input: the stream ended before its first byte, on a server that allows no SFTP
    /// - Output: `Error::SessionRefused` with `subsystem request failed`
    pub async fn end_reason(mut self) -> Error {
        // a session that is still open is ended by the kill, and both ways end its messages
        let _ = timeout(END_TIME_LIMIT, self.child.wait()).await;
        let _ = self.child.start_kill();
        let content = timeout(END_TIME_LIMIT, read_error_text(self.stderr))
            .await
            .unwrap_or_default();
        self.connection
            .explain_session_end(self.login_id, pick_reason(&content))
            .await
    }
}

/// - What it takes to run a shell of the server: a program and its arguments, bound to one login
/// - The caller runs it under a terminal of its own; the program can only work inside the login
#[derive(Debug)]
pub struct ShellStart {
    pub program: PathBuf,
    pub argument_list: Vec<OsString>,
    login_id: u64,
    connection: SshConnection,
    /// The random name of the note of the shell's process number on the server
    note_name: String,
}

impl ShellStart {
    /// - Tells whether the login that carries the shell is still the open one
    ///
    /// # Returns
    /// - `false` once the login has ended, also when a new one is open by now
    ///
    /// # Example
    /// - Input: a shell from before the operator reconnected
    /// - Output: `false`
    pub fn is_current(&self) -> bool {
        self.connection
            .present_login()
            .is_ok_and(|(login_id, _)| login_id == self.login_id)
    }

    /// - Says whether the shell ended because its login did
    /// - Waits a moment, since the shell can notice the end before the login does
    ///
    /// # Returns
    /// - `Error::ConnectionLost` or `Error::NotConnected` when the login is gone, and `None` when
    ///   the shell ended on its own
    ///
    /// # Example
    /// - Input: the SSH program of the shell exited with `255` after the network went down
    /// - Output: `Some(Error::ConnectionLost)`
    pub async fn lost_reason(&self) -> Option<Error> {
        match self
            .connection
            .explain_session_end(self.login_id, String::new())
            .await
        {
            err @ (Error::ConnectionLost { .. } | Error::NotConnected { .. }) => Some(err),
            _ => None,
        }
    }

    /// - Tells whether a program runs in front of the shell on the server, as its job control
    ///   sees it
    ///
    /// # Returns
    /// - `false` when the shell is in front or gone, and `true` when a program is in front, or
    ///   when the server cannot tell, so the caller asks rather than end a build unasked
    ///
    /// # Example
    /// - Input: a shell that runs `sleep 300`
    /// - Output: `true`
    pub async fn is_program_running(&self) -> bool {
        let command = ServerCommand::new(FRONT_SCRIPT).argument(&self.note_name);
        match self
            .connection
            .run_command(&command, MAX_FRONT_BYTE_COUNT)
            .await
        {
            Ok(output) if output.exit_code == Some(SHELL_GONE_CODE) => false,
            Ok(output) if output.exit_code == Some(0) => output.stdout.trim_ascii() != b"front",
            Ok(output) => {
                tracing::warn!(exit_code = ?output.exit_code, "shell_front_unknown");
                true
            }
            Err(err) => {
                tracing::warn!(error = %err, "shell_front_unknown");
                true
            }
        }
    }

    /// - Removes the note of the shell's process number from the server
    /// - A failure is logged, since the note is a small file of the account in its temporary folder
    ///
    /// # Example
    /// - Input: a shell that ended
    /// - Output: `${TMPDIR:-/tmp}/folio-shell-…` is gone from the server
    pub async fn forget(&self) {
        let command = ServerCommand::new(FORGET_SCRIPT).argument(&self.note_name);
        if let Err(err) = self.connection.run_command(&command, 0).await {
            tracing::warn!(error = %err, "shell_note_not_removed");
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Lists the options of any session inside the shared connection
///
/// # Arguments
/// - `shared_socket`: the socket of the shared connection
///
/// # Returns
/// - the options, which end before the name of the server
///
/// # Example
/// - Input: `/tmp/folio-ssh-812-Xa91/shared`
/// - Output: `-F none -o ControlMaster=no -o ControlPath=/tmp/folio-ssh-812-Xa91/shared …`
fn session_option_list(shared_socket: &Path) -> Vec<OsString> {
    let mut option_list = vec![OsString::from("-F"), OsString::from("none")];
    let mut add_setting = |setting: OsString| {
        option_list.push(OsString::from("-o"));
        option_list.push(setting);
    };
    add_setting("ControlMaster=no".into());
    add_setting(format!("ControlPath={}", shared_socket.display()).into());
    add_setting(format!("ProxyCommand={NO_NETWORK_PROGRAM}").into());
    add_setting("BatchMode=yes".into());
    add_setting("LogLevel=ERROR".into());
    option_list
}

/// - Starts the arguments of any session inside the shared connection
///
/// # Arguments
/// - `shared_socket`: the socket of the shared connection
///
/// # Returns
/// - the command, which still needs what to run
///
/// # Example
/// - Input: `/tmp/folio-ssh-812-Xa91/shared`
/// - Output: `/usr/bin/ssh -F none -T -o ControlPath=/tmp/folio-ssh-812-Xa91/shared …`
pub(crate) fn session_command(shared_socket: &Path) -> Command {
    let mut command = ssh_command();
    command.arg("-T").args(session_option_list(shared_socket));
    command
}

/// - Reads the error text of a session to its end, and keeps the first part of it
///
/// # Arguments
/// - `stderr`: the stream
///
/// # Returns
/// - at most `MAX_ERROR_TEXT_BYTE_COUNT` bytes
///
/// # Example
/// - Input: a command that prints 1 MB of warnings
/// - Output: the first 64 KB
pub(crate) async fn read_error_text(mut stderr: ChildStderr) -> Vec<u8> {
    let mut content = Vec::new();
    let is_read = (&mut stderr)
        .take(MAX_ERROR_TEXT_BYTE_COUNT)
        .read_to_end(&mut content)
        .await
        .is_ok();
    if is_read {
        // the rest is dropped, so a stream that fails here loses nothing
        let _ = tokio::io::copy(&mut stderr, &mut sink()).await;
    }
    content
}

/// - Picks the line of an error text that says what went wrong
///
/// # Arguments
/// - `content`: the error text
///
/// # Returns
/// - the first line that is not about the missing network, or a sentence that says there is none
///
/// # Example
/// - Input: `Session open refused by peer` and `Connection closed by UNKNOWN port 65535`
/// - Output: `Session open refused by peer`
pub(crate) fn pick_reason(content: &[u8]) -> String {
    String::from_utf8_lossy(content)
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.contains("UNKNOWN port 65535"))
        .unwrap_or("the server gave no reason")
        .chars()
        .filter(|letter| !letter.is_control())
        .take(500)
        .collect()
}

//////////////////////////////////////////////////////////////////////
// RUN SESSION FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads a stream up to a limit
///
/// # Arguments
/// - `stream`: the output of a command
/// - `max_byte_count`: where to stop
///
/// # Returns
/// - the bytes, and whether there was more
///
/// # Errors
/// - `Error::Io` when the stream fails
///
/// # Example
/// - Input: 10 bytes and a limit of `4`
/// - Output: the first bytes, and `true`
async fn rs_read_up_to(
    mut stream: impl AsyncRead + Unpin,
    max_byte_count: usize,
) -> Result<(Vec<u8>, bool), Error> {
    let mut content = Vec::new();
    let mut is_open = true;
    while is_open && content.len() <= max_byte_count {
        is_open = stream
            .read_buf(&mut content)
            .await
            .map_err(Error::io("read the answer of the server"))?
            > 0;
    }
    Ok((content, is_open))
}

/// - Gives what follows the marker line
///
/// # Arguments
/// - `content`: everything the session printed
/// - `marker`: the digits that end the greeting
///
/// # Returns
/// - the result, or `None` when the marker is missing
///
/// # Example
/// - Input: `Welcome!\n42\na.txt\n` and the marker `42`
/// - Output: `a.txt\n`
pub(crate) fn rs_after_marker(content: &[u8], marker: &str) -> Option<Vec<u8>> {
    let line = format!("{marker}\n");
    content
        .windows(line.len())
        .position(|window| window == line.as_bytes())
        .map(|start| content[start + line.len()..].to_vec())
}

/// - Runs one encoded command to its end
///
/// # Arguments
/// - `shared_socket`: the socket of the shared connection
/// - `command_line`: the text from `ServerCommand::encode`
/// - `marker`: the marker in that text
/// - `max_byte_count`: how much of the result the caller wants
///
/// # Returns
/// - the result, or what is known when the command never started
///
/// # Errors
/// - `Error::Io` when the SSH program cannot be started or read
///
/// # Example
/// - Input: the command that prints `a.txt`
/// - Output: `Answered` with exit code `0` and `a.txt`
pub(crate) async fn run_session(
    shared_socket: &Path,
    command_line: &str,
    marker: &str,
    max_byte_count: usize,
) -> Result<SessionOutcome, Error> {
    let action = "start a session";
    let mut child = session_command(shared_socket)
        .args(["--", "folio", command_line])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(Error::io(action))?;
    let no_pipe = || std::io::Error::other("a stream is missing");
    let stdout = child.stdout.take().ok_or_else(no_pipe);
    let stderr = child.stderr.take().ok_or_else(no_pipe);
    let mut error_reader = JoinSet::new();
    error_reader.spawn(read_error_text(stderr.map_err(Error::io(action))?));
    let (content, is_stopped) = rs_read_up_to(
        stdout.map_err(Error::io(action))?,
        max_byte_count.saturating_add(MAX_GREETING_BYTE_COUNT),
    )
    .await?;
    if is_stopped {
        child.start_kill().map_err(Error::io("stop a session"))?;
    }
    let status = child.wait().await.map_err(Error::io("end a session"))?;
    let error_text = timeout(END_TIME_LIMIT, error_reader.join_next())
        .await
        .ok()
        .flatten()
        .and_then(Result::ok)
        .unwrap_or_default();
    Ok(match rs_after_marker(&content, marker) {
        Some(mut stdout) => {
            let is_cut = is_stopped || stdout.len() > max_byte_count;
            stdout.truncate(max_byte_count);
            SessionOutcome::Answered(CommandOutput {
                exit_code: status.code().filter(|_| !is_stopped),
                stdout,
                stderr: rs_after_marker(&error_text, marker).unwrap_or(error_text),
                is_cut,
            })
        }
        None => SessionOutcome::Unanswered {
            has_ssh_failed: status.code().is_none_or(|code| code == SSH_FAILURE_CODE),
            message: pick_reason(&error_text),
        },
    })
}

//////////////////////////////////////////////////////////////////////
// OPEN TRANSFER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts an SFTP session, whose client the caller brings
///
/// # Arguments
/// - `connection`: the connection, which stays open as long as the session
/// - `login_id`: the login that the session belongs to
/// - `shared_socket`: the socket of the shared connection
///
/// # Returns
/// - the stream and the session
///
/// # Errors
/// - `Error::Io` when the SSH program cannot be started
///
/// # Example
/// - Input: an open connection
/// - Output: a stream that answers an SFTP greeting
pub(crate) fn open_transfer(
    connection: SshConnection,
    login_id: u64,
    shared_socket: &Path,
) -> Result<FileTransfer, Error> {
    let mut child = session_command(shared_socket)
        .args(["-s", "--", "folio", "sftp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(Error::io("start a file transfer"))?;
    match (child.stdin.take(), child.stdout.take(), child.stderr.take()) {
        (Some(stdin), Some(stdout), Some(stderr)) => Ok(FileTransfer {
            stream: tokio::io::join(stdout, stdin),
            session: TransferSession {
                child,
                stderr,
                login_id,
                connection,
            },
        }),
        _ => Err(Error::io("start a file transfer")(std::io::Error::other(
            "a stream is missing",
        ))),
    }
}

//////////////////////////////////////////////////////////////////////
// OPEN SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the program and the arguments of a shell on the server
/// - The shell asks the server for a terminal with `-tt`, since the terminal on this side belongs to
///   the caller
/// - The escape character is off, so no typed or pasted `~` can open the SSH program's own
///   command line, and the session asks for nothing but a shell: no port, no agent, no display
/// - The folder travels as digits, so a name with quotes or `$(...)` is still only a name
/// - A new random name goes along for the note of the shell's process number, which
///   `ShellStart::is_program_running` reads and `ShellStart::forget` removes
///
/// # Arguments
/// - `connection`: the connection, which stays open as long as the shell
/// - `login_id`: the login that the shell belongs to
/// - `shared_socket`: the socket of the shared connection
/// - `folder`: the folder on the server where the shell starts
///
/// # Returns
/// - the start, which opens nothing yet
///
/// # Errors
/// - `Error::BadCommand` when the folder holds a zero byte
/// - `Error::Io` when the operating system gives no random bytes
///
/// # Example
/// - Input: an open connection and `/srv/app`
/// - Output: `/usr/bin/ssh -tt -e none -F none … -- folio 'exec /bin/sh -c …'`
pub(crate) fn open_shell_start(
    connection: SshConnection,
    login_id: u64,
    shared_socket: &Path,
    folder: &[u8],
) -> Result<ShellStart, Error> {
    let note_name = random_hex(NOTE_BYTE_COUNT)?;
    let command_line = ServerCommand::new(SHELL_SCRIPT)
        .argument(folder)
        .argument(&note_name)
        .encode_quiet()?;
    let mut argument_list = vec![OsString::from("-tt"), OsString::from("-e")];
    argument_list.push(OsString::from("none"));
    argument_list.extend(session_option_list(shared_socket));
    for setting in [
        "ClearAllForwardings=yes",
        "ForwardAgent=no",
        "ForwardX11=no",
        "SendEnv=LANG",
        "SendEnv=LC_*",
    ] {
        argument_list.push(OsString::from("-o"));
        argument_list.push(OsString::from(setting));
    }
    argument_list.extend(["--", "folio"].map(OsString::from));
    argument_list.push(OsString::from(command_line));
    Ok(ShellStart {
        program: PathBuf::from(SSH_PROGRAM),
        argument_list,
        login_id,
        connection,
        note_name,
    })
}
