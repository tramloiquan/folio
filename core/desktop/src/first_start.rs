//! first_start.rs — keeps Folio one process: a second start opens a window in the first one and ends
//! - A locked file in the data folder says who is first, and the system unlocks it after a crash

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, DirBuilder, File, TryLockError},
    os::unix::{
        fs::DirBuilderExt,
        net::{UnixListener, UnixStream},
    },
    path::Path,
    thread,
    time::{Duration, Instant},
};

use anyhow::Context;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Locked for as long as Folio runs
const LOCK_FILE_NAME: &str = "running.lock";

/// A connection to it is the whole message: open a window
const SOCKET_FILE_NAME: &str = "running.sock";

/// A first start needs a moment between its lock and its socket
const WAKE_WAIT: Duration = Duration::from_secs(2);

/// Time between two tries to reach the first start
const WAKE_PAUSE: Duration = Duration::from_millis(50);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The proof that this process is the only Folio; dropping it lets another one start
#[derive(Debug)]
pub(crate) struct FirstStart {
    lock_file: File,
    /// `None` when the system gave no socket, and then a second start only ends
    listener: Option<UnixListener>,
}

impl FirstStart {
    /// - Calls a function at each later start of Folio, until the process ends
    /// - Waits on a thread of its own, which holds the lock from now on
    ///
    /// # Arguments
    /// - `wake`: opens a window
    ///
    /// # Example
    /// - Input: a function that opens a window
    /// - Output: one more window when the operator starts Folio again
    pub(crate) fn on_second_start(self, wake: impl Fn() + Send + 'static) {
        thread::spawn(move || {
            let _lock_file = self.lock_file;
            match self.listener {
                Some(listener) => listener.incoming().flatten().for_each(|_| wake()),
                None => loop {
                    thread::park();
                },
            }
        });
    }
}

//////////////////////////////////////////////////////////////////////
// CLAIM FIRST START FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Asks the running Folio to open a window
/// - Gives up after a while, since Folio is open either way
///
/// # Arguments
/// - `socket_path`: the socket of the running Folio
///
/// # Example
/// - Input: `~/.local/share/folio/running.sock`
/// - Output: the running Folio opens a window
fn cfs_wake_running(socket_path: &Path) {
    let deadline = Instant::now() + WAKE_WAIT;
    let mut connection = UnixStream::connect(socket_path);
    while connection.is_err() && Instant::now() < deadline {
        thread::sleep(WAKE_PAUSE);
        connection = UnixStream::connect(socket_path);
    }
    match connection {
        Ok(_) => tracing::info!("running_folio_woken"),
        Err(err) => tracing::warn!(error = %err, "running_folio_not_reached"),
    }
}

/// - Claims the data folder for this process, or wakes the Folio that has it
///
/// # Arguments
/// - `data_folder`: the folder that holds the recovery copies, which is made when it is missing
///
/// # Returns
/// - the claim, or `None` when another Folio runs and was asked to open a window
///
/// # Errors
/// - names the folder or the lock file that cannot be used
///
/// # Example
/// - Input: the data folder, while no Folio runs
/// - Output: `Some(FirstStart { .. })`
pub(crate) fn claim_first_start(data_folder: &Path) -> anyhow::Result<Option<FirstStart>> {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(data_folder)
        .with_context(|| format!("making the folder {}", data_folder.display()))?;
    let lock_path = data_folder.join(LOCK_FILE_NAME);
    let socket_path = data_folder.join(SOCKET_FILE_NAME);
    let lock_file = File::create(&lock_path)
        .with_context(|| format!("opening the file {}", lock_path.display()))?;
    match lock_file.try_lock() {
        Ok(()) => {
            // Only a Folio that ended can have left this socket, since this process has the lock
            let _ = fs::remove_file(&socket_path);
            let listener = UnixListener::bind(&socket_path)
                .inspect_err(|err| tracing::warn!(error = %err, "second_start_not_heard"))
                .ok();
            Ok(Some(FirstStart {
                lock_file,
                listener,
            }))
        }
        Err(TryLockError::WouldBlock) => {
            cfs_wake_running(&socket_path);
            Ok(None)
        }
        Err(TryLockError::Error(err)) => {
            Err(err).with_context(|| format!("locking the file {}", lock_path.display()))
        }
    }
}
