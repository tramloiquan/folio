//! terminal.rs — the shell of a window, the task that carries its output to the page, and the
//! requests about it
//! - The page confirms the output it has drawn, so a shell that prints without end is made to wait
//! - Keys and output never reach the log, since either can hold a password

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{path::Path, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use tokio::{
    sync::watch,
    task::JoinSet,
    time::{Instant, timeout_at},
};

use folder_source::FolderSource;
use shells::{
    ScreenSize, Shell, ShellEnd, ShellEvent, ShellMachine, ShellOutput, open_local_program,
    open_local_shell, open_remote_shell,
};

use crate::{
    bridge::{Bridge, LocalShell},
    call_error::CallError,
    contract::{
        ConfirmArgs, MAX_UNCONFIRMED_OUTPUT_COUNT, TerminalArgs, TerminalMessage, TerminalSizeArgs,
        TerminalStartArgs,
    },
    requests::{Reply, logged_in_connection},
    streams::StreamSink,
    window::Window,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// 7,600 characters as base64, which stays below the limit of a pushed message
const MAX_OUTPUT_MESSAGE_BYTE_COUNT: usize = 5_700;

/// A terminal hands over 1 KB at a time, so a short wait fills a message, and nobody sees it
const OUTPUT_GATHER_TIME: Duration = Duration::from_millis(4);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The shell of one window; dropping it ends the shell
pub(crate) struct Terminal {
    pub(crate) number: u32,
    /// The stream that `close_stream` names to end the shell
    pub(crate) stream_number: u32,
    pub(crate) shell: Shell,
    /// Messages of output that the page has not confirmed
    unconfirmed_sender: watch::Sender<u32>,
    pump_task: JoinSet<()>,
}

impl From<ShellEnd> for TerminalMessage {
    /// - Puts the end of a shell into the form of the contract
    ///
    /// # Arguments
    /// - `end`: how the shell ended
    ///
    /// # Returns
    /// - the message
    ///
    /// # Example
    /// - Input: an exit with code `0`
    /// - Output: `{"kind":"exited","exit_code":0}`
    fn from(end: ShellEnd) -> Self {
        match end {
            ShellEnd::Exited { exit_code } => Self::Exited { exit_code },
            ShellEnd::ConnectionLost => Self::ConnectionLost,
        }
    }
}

//////////////////////////////////////////////////////////////////////
// TERMINAL MANAGER
//////////////////////////////////////////////////////////////////////

impl Terminal {
    /// - Tells the page that the shell runs, and starts to carry its output
    /// - Needs a running tokio runtime
    ///
    /// # Arguments
    /// - `number`: the number that no other shell of this run has
    /// - `shell`: the shell
    /// - `output`: the reader of its output
    /// - `sink`: the stream of the page
    ///
    /// # Returns
    /// - the terminal of the window
    ///
    /// # Example
    /// - Input: a shell of this computer
    /// - Output: the page gets `started`, and then each piece of output
    pub(crate) fn new(
        number: u32,
        shell: Shell,
        output: ShellOutput,
        sink: StreamSink<TerminalMessage>,
    ) -> Self {
        let host = match shell.machine() {
            ShellMachine::ThisComputer => None,
            ShellMachine::Server { host } => Some(host.clone()),
        };
        // The first message goes out before the task that sends the others starts
        sink.send(&TerminalMessage::Started {
            terminal_number: number,
            host,
        });
        let stream_number = sink.number();
        let (unconfirmed_sender, _) = watch::channel(0);
        let mut pump_task = JoinSet::new();
        pump_task.spawn(carry_output(output, sink, unconfirmed_sender.clone()));
        Self {
            number,
            stream_number,
            shell,
            unconfirmed_sender,
            pump_task,
        }
    }

    /// - Takes the confirmation of output that the page has drawn
    ///
    /// # Arguments
    /// - `message_count`: the messages drawn since the last confirmation
    ///
    /// # Example
    /// - Input: `8`, while `32` messages are unconfirmed
    /// - Output: the core pushes up to 8 more
    pub(crate) fn confirm(&self, message_count: u32) {
        self.unconfirmed_sender
            .send_modify(|count| *count = count.saturating_sub(message_count));
    }

    /// - Ends the shell and what it started, and returns after it has ended
    ///
    /// # Example
    /// - Input: a shell that runs `sleep 60`
    /// - Output: returns once the shell and the `sleep` are gone
    pub(crate) async fn close(mut self) {
        self.pump_task.shutdown().await;
        self.shell.close().await;
    }
}

//////////////////////////////////////////////////////////////////////
// CARRY OUTPUT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Adds output that comes within a short time, until a message is full
///
/// # Arguments
/// - `output`: the reader of the shell
/// - `byte_list`: the output that waits, which grows
///
/// # Returns
/// - the end of the shell, when it came meanwhile
///
/// # Example
/// - Input: 1 KB that waits, and a shell that prints on
/// - Output: `None`, with 5,700 bytes or more in `byte_list`
async fn co_gather(output: &mut ShellOutput, byte_list: &mut Vec<u8>) -> Option<ShellEnd> {
    let deadline = Instant::now() + OUTPUT_GATHER_TIME;
    let mut end = None;
    while end.is_none() && byte_list.len() < MAX_OUTPUT_MESSAGE_BYTE_COUNT {
        match timeout_at(deadline, output.next_event()).await {
            Ok(Some(ShellEvent::Output(chunk))) => byte_list.extend_from_slice(&chunk),
            Ok(Some(ShellEvent::Ended(shell_end))) => end = Some(shell_end),
            Ok(None) | Err(_) => break,
        }
    }
    end
}

/// - Pushes the output of the shell to the page, and waits while too much is unconfirmed
/// - Ends after the last word of the shell, or when the page takes no more messages, and then
///   drops the output, which ends the shell
///
/// # Arguments
/// - `output`: the reader of the shell
/// - `sink`: the stream of the page
/// - `unconfirmed_sender`: the messages that the page has not confirmed
///
/// # Example
/// - Input: a shell that prints `hi` and exits
/// - Output: the page gets `output` with `aGk=`, then `exited`
async fn carry_output(
    mut output: ShellOutput,
    sink: StreamSink<TerminalMessage>,
    unconfirmed_sender: watch::Sender<u32>,
) {
    let mut unconfirmed_receiver = unconfirmed_sender.subscribe();
    let mut byte_list: Vec<u8> = Vec::new();
    let mut end = None;
    let mut is_listened = true;
    while is_listened && (end.is_none() || !byte_list.is_empty()) {
        if byte_list.is_empty() {
            match output.next_event().await {
                Some(ShellEvent::Output(chunk)) => byte_list = chunk,
                Some(ShellEvent::Ended(shell_end)) => end = Some(shell_end),
                None => is_listened = false,
            }
        } else {
            // The sender lives in this task, so the wait cannot fail
            is_listened = unconfirmed_receiver
                .wait_for(|count| *count < MAX_UNCONFIRMED_OUTPUT_COUNT)
                .await
                .is_ok();
            if end.is_none() {
                end = co_gather(&mut output, &mut byte_list).await;
            }
            let piece_length = byte_list.len().min(MAX_OUTPUT_MESSAGE_BYTE_COUNT);
            let data = STANDARD.encode(&byte_list[..piece_length]);
            byte_list.drain(..piece_length);
            unconfirmed_sender.send_modify(|count| *count += 1);
            is_listened = is_listened && sink.send(&TerminalMessage::Output { data });
        }
    }
    if let Some(end) = end.filter(|_| is_listened) {
        sink.send(&end.into());
    }
}

//////////////////////////////////////////////////////////////////////
// TERMINAL REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Starts the shell of the window's folder, on this computer or on its server
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `source`: the open folder
/// - `size`: the size of the screen
///
/// # Returns
/// - the shell and the reader of its output
///
/// # Errors
/// - `CallError::NotConnected` or `CallError::ConnectionLost` for a remote folder with no login
/// - the error of the shell
///
/// # Example
/// - Input: the folder `/srv/site` of this computer
/// - Output: the operator's shell in that folder
async fn ot_start_shell(
    bridge: &Bridge,
    window: &Window,
    source: &FolderSource,
    size: ScreenSize,
) -> Result<(Shell, ShellOutput), CallError> {
    let folder = Path::new(source.root_path());
    Ok(if source.host().is_some() {
        open_remote_shell(&logged_in_connection(window)?, source.root_path(), size).await?
    } else {
        match &bridge.parts().local_shell {
            LocalShell::Operator => open_local_shell(folder, size).await?,
            LocalShell::Program {
                program,
                argument_list,
                environment_list,
            } => {
                let argument_list: Vec<&str> = argument_list.iter().map(String::as_str).collect();
                let environment_list: Vec<(&str, &str)> = environment_list
                    .iter()
                    .map(|(name, value)| (name.as_str(), value.as_str()))
                    .collect();
                open_local_program(program, &argument_list, folder, size, &environment_list).await?
            }
        }
    })
}

/// - Starts a shell in the open folder, after closing the one the window had
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the folder and the size of the screen
/// - `sink`: where the output goes
///
/// # Errors
/// - `CallError::FolderNotOpen`, also when the window left the folder while the shell started
/// - the errors of `ot_start_shell`
///
/// # Example
/// - Input: the open folder and 24 rows of 80 columns
/// - Output: the page gets `started`, and then the prompt as `output`
pub(crate) async fn open_terminal(
    bridge: &Bridge,
    window: &Window,
    args: TerminalStartArgs,
    sink: StreamSink<TerminalMessage>,
) -> Result<(), CallError> {
    let _turn = window.terminal_lock.lock().await;
    let folder = window.folder(args.folder_number)?;
    if let Some(terminal) = window.take_terminal(None) {
        terminal.close().await;
    }
    let size = ScreenSize {
        row_count: args.row_count,
        column_count: args.column_count,
    };
    let (shell, output) = ot_start_shell(bridge, window, &folder.source, size).await?;
    let terminal = Terminal::new(bridge.next_terminal_number(), shell, output, sink);
    match window.set_terminal(args.folder_number, terminal) {
        Ok(()) => Ok(()),
        Err(terminal) => {
            terminal.close().await;
            Err(CallError::FolderNotOpen)
        }
    }
}

/// - Sends keys or a paste to the shell of the window
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the shell
/// - `keys`: the bytes, as the terminal sends them
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::TerminalGone`, `CallError::TerminalBusy`, or `CallError::BadCall` for an input
///   over the limit
///
/// # Example
/// - Input: `ls` and Enter
/// - Output: the shell lists the folder
pub(crate) async fn send_terminal_keys(
    _: &Bridge,
    window: &Window,
    args: TerminalArgs,
    keys: Vec<u8>,
) -> Reply<()> {
    window.shell(args.terminal_number)?.send_keys(&keys).await?;
    Ok(((), ()))
}

/// - Gives the shell of the window the new size of the screen
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the shell and the size
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::TerminalGone`, `CallError::TerminalBusy`, or `CallError::BadCall` for a size out
///   of range
///
/// # Example
/// - Input: 30 rows of 100 columns
/// - Output: `stty size` in the shell prints `30 100`
pub(crate) async fn resize_terminal(
    _: &Bridge,
    window: &Window,
    args: TerminalSizeArgs,
    (): (),
) -> Reply<()> {
    let size = ScreenSize {
        row_count: args.row_count,
        column_count: args.column_count,
    };
    window.shell(args.terminal_number)?.resize(size).await?;
    Ok(((), ()))
}

/// - Lets the core push more output, since the page has drawn some
/// - A shell that is gone is no error, since its last output is confirmed after its end
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the shell and the number of messages
///
/// # Returns
/// - nothing
///
/// # Example
/// - Input: `8` messages
/// - Output: the core pushes up to 8 more
pub(crate) async fn confirm_terminal_output(
    _: &Bridge,
    window: &Window,
    args: ConfirmArgs,
    (): (),
) -> Reply<()> {
    window.confirm_output(args.terminal_number, args.message_count);
    Ok(((), ()))
}

/// - Tells whether a program runs in front of the shell of the window, which the page asks
///   before it closes the terminal tab or the window
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the shell
///
/// # Returns
/// - `true` while a program runs, or when a server cannot tell, and `false` at the prompt
///
/// # Errors
/// - `CallError::TerminalGone` when the shell is not the window's
///
/// # Example
/// - Input: a shell that runs `sleep 300`
/// - Output: `true`
pub(crate) async fn is_terminal_busy(
    _: &Bridge,
    window: &Window,
    args: TerminalArgs,
    (): (),
) -> Reply<bool> {
    let is_busy = window
        .shell(args.terminal_number)?
        .is_program_running()
        .await;
    Ok((is_busy, ()))
}
