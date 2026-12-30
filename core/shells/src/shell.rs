//! shell.rs — one shell under a terminal, with the tasks that run it
//! - The run task owns the shell and reads its output into a queue of limited size
//! - The input task writes keys and changes the size, so a shell that waits for the reader of its
//!   output never blocks the keys that would free it
//! - Every function that waits for the terminal or the shell is an `async fn`; `run_shell` only
//!   starts the tasks

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    os::fd::OwnedFd,
    process::ExitStatus,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use pty_process::{OwnedReadPty, OwnedWritePty};
use rustix::{
    io::fcntl_dupfd_cloexec,
    process::{Pid, Signal, kill_process_group},
    termios::tcgetpgrp,
};
use ssh_connection::ShellStart;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Child,
    sync::{mpsc, watch},
    time::timeout,
};

use crate::{
    Error, ScreenSize, ShellEnd, ShellEvent, ShellMachine,
    screen_size::check_screen_size,
    shell_launch::{ShellLaunch, build_shell_command},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Small enough that a chunk fits a message of the bridge after encoding, and large enough that a
/// build that prints much needs few messages
pub const OUTPUT_CHUNK_BYTE_COUNT: usize = 4096;

/// With the chunk size, at most 64 KB wait in the core, after which the shell is made to wait
pub const MAX_WAITING_CHUNK_COUNT: usize = 16;

/// The longest single input; a longer paste is cut into inputs by the caller
pub const MAX_KEY_BYTE_COUNT: usize = 64 * 1024;

/// Inputs that wait for the input task, far more than a person types between two reads
const INPUT_ROOM: usize = 64;

/// A shell that does not read its input for this long is busy, and the caller is told
const INPUT_TIME_LIMIT: Duration = Duration::from_secs(1);

/// A shell whose terminal was closed ends well within this time, and then the force comes
const CLOSE_TIME_LIMIT: Duration = Duration::from_secs(2);

/// `close` waits for the shell's end this long, which holds the hang-up, the force, and the reaping
const CLOSE_WAIT_LIMIT: Duration = Duration::from_secs(5);

/// After the shell has exited, its last words are read until the terminal has been silent this long
const DRAIN_QUIET_LIMIT: Duration = Duration::from_millis(150);

/// A program that keeps printing after the shell exited is not read for ever
const MAX_DRAIN_BYTE_COUNT: usize = 1024 * 1024;

/// The run task of a remote shell waits this long for the server to remove the note of the
/// shell's number, so a lost connection never holds a close
const FORGET_TIME_LIMIT: Duration = Duration::from_secs(2);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One request for the input task
#[derive(Debug)]
enum InputCommand {
    Keys(Vec<u8>),
    Resize(pty_process::Size),
}

/// What every clone of a handle shares; dropping it asks the tasks to stop
#[derive(Debug)]
struct ShellShared {
    machine: ShellMachine,
    input_sender: mpsc::Sender<InputCommand>,
    stop_sender: Arc<watch::Sender<bool>>,
    end_receiver: watch::Receiver<bool>,
    probe: FrontProbe,
}

/// What tells whether a program runs in front of the shell; a clone shares the same descriptor
#[derive(Debug, Clone)]
struct FrontProbe {
    /// The process number of the shell, which leads its own group
    shell_pid: Option<Pid>,
    /// A copy of the terminal's descriptor for `tcgetpgrp`, taken away before the terminal closes
    descriptor: Arc<Mutex<Option<OwnedFd>>>,
    /// The start of a remote shell, which asks the server what runs in front
    server_start: Option<Arc<ShellStart>>,
}

impl Drop for ShellShared {
    /// - Asks the tasks to stop, so no shell outlives the last handle
    ///
    /// # Example
    /// - Input: the window closes and drops its handle
    /// - Output: the shell is hung up, and killed if it does not end
    fn drop(&mut self) {
        self.stop_sender.send_replace(true);
    }
}

/// A handle to one running shell; a clone is the same shell, and the last one dropped closes it
#[derive(Debug, Clone)]
pub struct Shell {
    shared: Arc<ShellShared>,
}

impl Shell {
    /// - Says where the shell runs
    ///
    /// # Returns
    /// - the machine, which the terminal tab names
    ///
    /// # Example
    /// - Input: a shell on `web-01`
    /// - Output: `ShellMachine::Server { host: "web-01" }`
    pub fn machine(&self) -> &ShellMachine {
        &self.shared.machine
    }

    /// - Tells whether the shell is still running
    ///
    /// # Returns
    /// - `false` once the shell has ended and the tasks are done
    ///
    /// # Example
    /// - Input: a shell that read `exit`
    /// - Output: `false`
    pub fn is_running(&self) -> bool {
        !*self.shared.end_receiver.borrow()
    }

    /// - Sends keys or a paste to the shell, as the terminal sends them
    ///
    /// # Arguments
    /// - `keys`: the bytes, which the terminal passes on unchanged
    ///
    /// # Errors
    /// - `Error::TooMuchInput` for more than `MAX_KEY_BYTE_COUNT` bytes
    /// - `Error::InputBusy` when the shell has not read its earlier input for a second
    /// - `Error::NotRunning` when the shell has ended
    ///
    /// # Example
    /// - Input: the bytes of `ls\r`
    /// - Output: the shell lists the folder
    pub async fn send_keys(&self, keys: &[u8]) -> Result<(), Error> {
        if keys.len() > MAX_KEY_BYTE_COUNT {
            Err(Error::TooMuchInput {
                max_byte_count: MAX_KEY_BYTE_COUNT,
            })
        } else if keys.is_empty() {
            Ok(())
        } else {
            self.queue_input(InputCommand::Keys(keys.to_vec())).await
        }
    }

    /// - Gives the shell the new size of the screen
    ///
    /// # Arguments
    /// - `size`: the rows and columns of the screen
    ///
    /// # Errors
    /// - `Error::BadSize` when a side is `0` or above its limit
    /// - `Error::InputBusy` when the shell has not read its earlier input for a second
    /// - `Error::NotRunning` when the shell has ended
    ///
    /// # Example
    /// - Input: 40 rows and 120 columns
    /// - Output: `stty size` in the shell prints `40 120`
    pub async fn resize(&self, size: ScreenSize) -> Result<(), Error> {
        let size = check_screen_size(size)?;
        self.queue_input(InputCommand::Resize(size)).await
    }

    /// - Tells whether a program runs in front of the shell, as the shell's own job control sees it
    /// - A local shell compares the group in front of its terminal with its own number, and a
    ///   remote shell asks the server, since this side only ever has the SSH program in front
    ///
    /// # Returns
    /// - `false` for a shell that waits at its prompt or has ended, and `true` while a program
    ///   runs, or when a server cannot tell
    ///
    /// # Example
    /// - Input: a shell that runs `sleep 300`
    /// - Output: `true`
    pub async fn is_program_running(&self) -> bool {
        let probe = &self.shared.probe;
        if !self.is_running() {
            false
        } else if let Some(start) = &probe.server_start {
            start.is_program_running().await
        } else {
            let front = probe
                .descriptor
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .as_ref()
                .and_then(|descriptor| tcgetpgrp(descriptor).ok());
            front.is_some_and(|front| Some(front) != probe.shell_pid)
        }
    }

    /// - Ends the shell and what it started, and returns after the shell has ended
    ///
    /// # Example
    /// - Input: a shell that runs `sleep 300`
    /// - Output: no `sleep` and no shell is left
    pub async fn close(&self) {
        self.shared.stop_sender.send_replace(true);
        let mut end_receiver = self.shared.end_receiver.clone();
        // a task that is gone has ended the shell as well
        let _ = timeout(CLOSE_WAIT_LIMIT, end_receiver.wait_for(|is_end| *is_end)).await;
    }

    /// - Puts an input in the queue of the input task
    ///
    /// # Arguments
    /// - `command`: the keys or the new size
    ///
    /// # Errors
    /// - `Error::InputBusy` when the queue stays full for `INPUT_TIME_LIMIT`
    /// - `Error::NotRunning` when the shell has ended
    ///
    /// # Example
    /// - Input: the keys of `ls\r`
    /// - Output: `Ok(())`, and the input task writes them next
    async fn queue_input(&self, command: InputCommand) -> Result<(), Error> {
        if self.is_running() {
            match timeout(INPUT_TIME_LIMIT, self.shared.input_sender.send(command)).await {
                Ok(Ok(())) => Ok(()),
                Ok(Err(_)) => Err(Error::NotRunning),
                Err(_) => Err(Error::InputBusy),
            }
        } else {
            Err(Error::NotRunning)
        }
    }
}

/// The reader of the output of one shell; dropping it ends the shell
#[derive(Debug)]
pub struct ShellOutput {
    event_receiver: mpsc::Receiver<ShellEvent>,
}

impl ShellOutput {
    /// - Waits for the next event
    ///
    /// # Returns
    /// - the event, or `None` after `Ended`, and after a close
    ///
    /// # Example
    /// - Input: a shell that printed `$ `
    /// - Output: `Some(ShellEvent::Output(b"$ "))`
    pub async fn next_event(&mut self) -> Option<ShellEvent> {
        self.event_receiver.recv().await
    }

    /// - Counts the chunks that wait for the caller
    ///
    /// # Returns
    /// - the count, which never passes `MAX_WAITING_CHUNK_COUNT`
    ///
    /// # Example
    /// - Input: a shell that prints 3 MB while nobody reads
    /// - Output: `16`
    pub fn waiting_chunk_count(&self) -> usize {
        self.event_receiver.len()
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Waits until the shell is asked to stop
/// - Gives back nothing, so no borrow of the receiver outlives the wait
///
/// # Arguments
/// - `stop_receiver`: the signal that every task of the shell watches
///
/// # Example
/// - Input: the window closes, which sets the signal
/// - Output: returns at once
async fn wait_for_stop(stop_receiver: &mut watch::Receiver<bool>) {
    // an error means that the sender is gone, which ends the shell as well
    let _ = stop_receiver.wait_for(|is_stop| *is_stop).await;
}

//////////////////////////////////////////////////////////////////////
// INPUT TASK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes keys to the terminal, unless the caller stops first
///
/// # Arguments
/// - `write_pty`: the writing half of the terminal
/// - `keys`: the bytes
/// - `stop_receiver`: resolves when the shell is closed
///
/// # Returns
/// - `false` when the keys could not be written, because the terminal or the caller is gone
///
/// # Example
/// - Input: the bytes of `ls\r`
/// - Output: `true`, and the shell reads them
async fn rit_write_keys(
    write_pty: &mut OwnedWritePty,
    keys: &[u8],
    stop_receiver: &mut watch::Receiver<bool>,
) -> bool {
    tokio::select! {
        biased;
        () = wait_for_stop(stop_receiver) => false,
        written = write_pty.write_all(keys) => written.is_ok(),
    }
}

/// - Writes keys and changes the size in the order they arrived, until the shell ends
///
/// # Arguments
/// - `write_pty`: the writing half of the terminal
/// - `input_receiver`: the queue of requests
/// - `stop_receiver`: resolves when the shell is closed or has ended
///
/// # Example
/// - Input: the keys `ls\r` and then a new size
/// - Output: the shell reads the keys, and `stty size` shows the new size
async fn run_input_task(
    mut write_pty: OwnedWritePty,
    mut input_receiver: mpsc::Receiver<InputCommand>,
    mut stop_receiver: watch::Receiver<bool>,
) {
    let mut is_open = true;
    while is_open {
        let command = tokio::select! {
            biased;
            () = wait_for_stop(&mut stop_receiver) => None,
            command = input_receiver.recv() => command,
        };
        is_open = match command {
            Some(InputCommand::Keys(keys)) => {
                rit_write_keys(&mut write_pty, &keys, &mut stop_receiver).await
            }
            Some(InputCommand::Resize(size)) => write_pty
                .resize(size)
                .inspect_err(|err| tracing::warn!(error = %err, "shell_not_resized"))
                .is_ok(),
            None => false,
        };
    }
}

//////////////////////////////////////////////////////////////////////
// RUN SHELL TASK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Puts an event in the queue of output, which holds the shell back when it is full
///
/// # Arguments
/// - `event_sender`: the queue of output
/// - `stop_receiver`: resolves when the shell is closed
/// - `event`: the event
///
/// # Returns
/// - `false` when the caller closed the shell or stopped reading, so the event went nowhere
///
/// # Example
/// - Input: a chunk, and a reader that is 16 chunks behind
/// - Output: waits until the reader takes one, then `true`
async fn rst_send_or_stop(
    event_sender: &mpsc::Sender<ShellEvent>,
    stop_receiver: &mut watch::Receiver<bool>,
    event: ShellEvent,
) -> bool {
    tokio::select! {
        biased;
        () = wait_for_stop(stop_receiver) => false,
        sent = event_sender.send(event) => sent.is_ok(),
    }
}

/// - Reads what the shell wrote last
/// - Stops when the terminal has been quiet for `DRAIN_QUIET_LIMIT`, or after `MAX_DRAIN_BYTE_COUNT`
///
/// # Arguments
/// - `read_pty`: the reading half of the terminal
/// - `event_sender`: the queue of output
/// - `stop_receiver`: resolves when the shell is closed
///
/// # Returns
/// - `false` when the caller closed the shell or stopped reading
///
/// # Example
/// - Input: a shell that printed `bye\r\n` and exited
/// - Output: the chunk `bye\r\n` is in the queue, and `true`
async fn rst_drain(
    read_pty: &mut OwnedReadPty,
    event_sender: &mpsc::Sender<ShellEvent>,
    stop_receiver: &mut watch::Receiver<bool>,
) -> bool {
    let mut chunk = vec![0_u8; OUTPUT_CHUNK_BYTE_COUNT];
    let mut drained_byte_count = 0;
    let mut is_listened = true;
    while is_listened && drained_byte_count < MAX_DRAIN_BYTE_COUNT {
        match timeout(DRAIN_QUIET_LIMIT, read_pty.read(&mut chunk)).await {
            Ok(Ok(count)) if count > 0 => {
                drained_byte_count += count;
                let event = ShellEvent::Output(chunk[..count].to_vec());
                is_listened = rst_send_or_stop(event_sender, stop_receiver, event).await;
            }
            _ => break,
        }
    }
    is_listened
}

/// - Tells how a shell that ended by itself ended
///
/// # Arguments
/// - `status`: what the wait for the program gave
/// - `server_start`: the start of a remote shell, which knows whether its login ended
///
/// # Returns
/// - `ConnectionLost` when the SSH program failed and its login is gone, and otherwise `Exited`
///
/// # Example
/// - Input: exit code `255` of the SSH program, after the network went down
/// - Output: `ShellEnd::ConnectionLost`
async fn rst_end_of(
    status: std::io::Result<ExitStatus>,
    server_start: Option<&ShellStart>,
) -> ShellEnd {
    let exit_code = status.ok().and_then(|status| status.code());
    let has_ssh_failed = exit_code.is_none_or(|code| code == 255);
    let lost_reason = match server_start {
        Some(start) if has_ssh_failed => start.lost_reason().await,
        _ => None,
    };
    if lost_reason.is_some() {
        ShellEnd::ConnectionLost
    } else {
        ShellEnd::Exited { exit_code }
    }
}

/// - Waits for the shell to end after its terminal was closed, and kills it when it does not
/// - Closing the terminal makes the kernel hang up the shell and the program in front; no signal
///   of our own follows, since a second hang-up can make a shell end before it hangs up its jobs
///
/// # Arguments
/// - `child`: the shell, whose process is the leader of its own session and group
///
/// # Example
/// - Input: a shell that runs `sleep 300`, with the terminal closed
/// - Output: both are gone, and the shell has been reaped
async fn rst_stop_child(child: &mut Child) {
    if timeout(CLOSE_TIME_LIMIT, child.wait()).await.is_err() {
        rst_kill_group(child);
        // a killed program always ends
        let _ = child.wait().await;
    }
}

/// - Drops the copy of the terminal's descriptor, so closing the terminal hangs the shell up
///
/// # Arguments
/// - `probe`: the probe that the handles share
///
/// # Example
/// - Input: the probe of a shell that is being closed
/// - Output: only the reading and writing halves still hold the terminal open
fn rst_drop_probe(probe: &FrontProbe) {
    probe
        .descriptor
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();
}

/// - Has the server remove the note of a remote shell's number, once the shell has ended
/// - A server that does not answer within `FORGET_TIME_LIMIT` keeps a small file of the account in
///   its temporary folder, which no close waits for
///
/// # Arguments
/// - `probe`: the probe, which holds the start of a remote shell
///
/// # Example
/// - Input: the probe of a shell on `web-01` that read `exit`
/// - Output: its note is gone from the server
async fn rst_forget(probe: &FrontProbe) {
    if let Some(start) = &probe.server_start {
        let _ = timeout(FORGET_TIME_LIMIT, start.forget()).await;
    }
}

/// - Kills the group of the shell, unless the shell has been reaped
/// - The number is only used while the child is unreaped, so it cannot belong to another program
///
/// # Arguments
/// - `child`: the shell
///
/// # Example
/// - Input: a shell that ignores the hang-up
/// - Output: the shell and its program in front are killed
fn rst_kill_group(child: &Child) {
    let group = child
        .id()
        .and_then(|number| i32::try_from(number).ok())
        .and_then(Pid::from_raw);
    if let Some(group) = group
        && let Err(err) = kill_process_group(group, Signal::KILL)
    {
        tracing::warn!(error = %err, "shell_not_killed");
    }
}

/// - Reads the terminal until the shell ends, the caller closes it, or the caller stops reading
/// - Ends the shell in every case, and says so through `end_sender` when nothing of it is left
///
/// # Arguments
/// - `child`: the shell
/// - `read_pty`: the reading half of the terminal
/// - `event_sender`: the queue of output
/// - `stop_sender`: set at the end, so the input task ends too
/// - `stop_receiver`: resolves when the shell is closed
/// - `end_sender`: set once the shell has been reaped
/// - `probe`: the copy of the terminal's descriptor, and the start of a remote shell
///
/// # Example
/// - Input: a shell that prints `hi` and exits with `3`
/// - Output: the events `Output("hi")` and `Ended(Exited { exit_code: Some(3) })`
async fn run_shell_task(
    mut child: Child,
    mut read_pty: OwnedReadPty,
    event_sender: mpsc::Sender<ShellEvent>,
    stop_sender: Arc<watch::Sender<bool>>,
    mut stop_receiver: watch::Receiver<bool>,
    end_sender: watch::Sender<bool>,
    probe: FrontProbe,
) {
    let mut chunk = vec![0_u8; OUTPUT_CHUNK_BYTE_COUNT];
    let mut is_reading = true;
    let mut exit_status = None;
    let mut is_listened = true;
    while is_listened && exit_status.is_none() {
        tokio::select! {
            biased;
            () = wait_for_stop(&mut stop_receiver) => is_listened = false,
            () = event_sender.closed() => is_listened = false,
            status = child.wait() => exit_status = Some(status),
            read = read_pty.read(&mut chunk), if is_reading => match read {
                Ok(count) if count > 0 => {
                    let event = ShellEvent::Output(chunk[..count].to_vec());
                    is_listened = rst_send_or_stop(&event_sender, &mut stop_receiver, event).await;
                }
                // the terminal has no more to say; the shell's end follows
                _ => is_reading = false,
            },
        }
    }
    if let Some(status) = exit_status {
        let is_drained = rst_drain(&mut read_pty, &event_sender, &mut stop_receiver).await;
        let end = rst_end_of(status, probe.server_start.as_deref()).await;
        rst_forget(&probe).await;
        if is_drained {
            rst_send_or_stop(&event_sender, &mut stop_receiver, ShellEvent::Ended(end)).await;
        }
    } else {
        stop_sender.send_replace(true);
        rst_drop_probe(&probe);
        drop(read_pty);
        rst_stop_child(&mut child).await;
        rst_forget(&probe).await;
    }
    rst_drop_probe(&probe);
    stop_sender.send_replace(true);
    end_sender.send_replace(true);
    tracing::info!("shell_ended");
}

//////////////////////////////////////////////////////////////////////
// RUN SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Opens the terminal, starts the shell in it, and starts the tasks
///
/// # Arguments
/// - `launch`: the program, the folder, and the surroundings
/// - `machine`: where the shell runs
/// - `size`: the first size of the screen
///
/// # Returns
/// - the handle for the keys, and the reader for the output
///
/// # Errors
/// - `Error::BadSize` for a size that is not possible
/// - `Error::Io` when the terminal cannot be opened or the program cannot be started
///
/// # Example
/// - Input: `/bin/bash` in `/tmp`, on this computer, 24 rows and 80 columns
/// - Output: a shell whose first output is its prompt
pub(crate) fn run_shell(
    launch: ShellLaunch,
    machine: ShellMachine,
    size: ScreenSize,
) -> Result<(Shell, ShellOutput), Error> {
    let pty_size = check_screen_size(size)?;
    let (pty, pts) = pty_process::open().map_err(Error::pty("open a terminal"))?;
    pty.resize(pty_size)
        .map_err(Error::pty("set the size of the terminal"))?;
    let descriptor = fcntl_dupfd_cloexec(&pty, 0).map_err(|errno| Error::Io {
        action: "copy the terminal",
        source: errno.into(),
    })?;
    let child = build_shell_command(&launch)
        .spawn(pts)
        .map_err(Error::pty("start the shell"))?;
    let probe = FrontProbe {
        shell_pid: child
            .id()
            .and_then(|number| i32::try_from(number).ok())
            .and_then(Pid::from_raw),
        descriptor: Arc::new(Mutex::new(Some(descriptor))),
        server_start: launch.server_start.map(Arc::new),
    };
    let (read_pty, write_pty) = pty.into_split();
    let (event_sender, event_receiver) = mpsc::channel(MAX_WAITING_CHUNK_COUNT);
    let (input_sender, input_receiver) = mpsc::channel(INPUT_ROOM);
    let (stop_sender, stop_receiver) = watch::channel(false);
    let (end_sender, end_receiver) = watch::channel(false);
    let stop_sender = Arc::new(stop_sender);
    tracing::info!(machine = ?machine, "shell_started");
    tokio::spawn(run_input_task(
        write_pty,
        input_receiver,
        stop_receiver.clone(),
    ));
    tokio::spawn(run_shell_task(
        child,
        read_pty,
        event_sender,
        Arc::clone(&stop_sender),
        stop_receiver,
        end_sender,
        probe.clone(),
    ));
    Ok((
        Shell {
            shared: Arc::new(ShellShared {
                machine,
                input_sender,
                stop_sender,
                end_receiver,
                probe,
            }),
        },
        ShellOutput { event_receiver },
    ))
}
