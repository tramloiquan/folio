//! runtime_folder.rs — the private folder of one login, and what a killed Folio left behind
//! - It holds the settings file, the socket of the helper, and the socket of the shared connection
//! - Whoever can enter it can use the connection, so only the operator's account can

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fmt::Write,
    fs::{self, DirEntry, Permissions},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

use rustix::{
    io::Errno,
    process::{Pid, getuid, test_kill_process},
};
use tempfile::TempDir;
use tokio::time::timeout;

use crate::{Error, ssh_files::is_plain_path, ssh_process::ssh_command};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Start of the folder's name; the number of the Folio process follows
const FOLDER_PREFIX: &str = "folio-ssh-";

/// Name of Folio's settings file in the folder
pub(crate) const SETTINGS_NAME: &str = "config";

/// Name of the socket of the shared connection in the folder
pub(crate) const SHARED_SOCKET_NAME: &str = "shared";

/// - A socket path holds at most 103 bytes on macOS
/// - The folder's name, the socket's name, and what the SSH program adds while making it take 50
const MAX_BASE_LENGTH: usize = 53;

/// A leftover SSH program answers at once or not at all
const LEFTOVER_TIME_LIMIT: Duration = Duration::from_secs(5);

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Lists the folders that can hold the private folder, the best one first
///
/// # Returns
/// - the operator's runtime folder on Linux, the temporary folder, and `/tmp`, as far as their
///   paths are plain and short enough
///
/// # Example
/// - Input: macOS
/// - Output: `/var/folders/xg/…/T`, then `/tmp`
fn list_base_folders() -> Vec<PathBuf> {
    [
        std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from),
        Some(std::env::temp_dir()),
        Some(PathBuf::from("/tmp")),
    ]
    .into_iter()
    .flatten()
    .filter(|path| {
        path.is_dir()
            && path
                .to_str()
                .is_some_and(|text| text.len() <= MAX_BASE_LENGTH && is_plain_path(text))
    })
    .collect()
}

/// - Gives random bytes as text, from the operating system's own source
///
/// # Arguments
/// - `byte_count`: how many bytes; each one becomes two letters
///
/// # Returns
/// - digits and the letters `a` to `f`
///
/// # Errors
/// - `Error::Io` when the operating system gives no random bytes
///
/// # Example
/// - Input: `2`
/// - Output: `9f04`
pub(crate) fn random_hex(byte_count: usize) -> Result<String, Error> {
    let mut content = vec![0; byte_count];
    getrandom::fill(&mut content)
        .map_err(|err| Error::io("read random bytes")(std::io::Error::other(err)))?;
    Ok(content.iter().fold(String::new(), |mut text, byte| {
        // writing into a String cannot fail
        let _ = write!(text, "{byte:02x}");
        text
    }))
}

//////////////////////////////////////////////////////////////////////
// MAKE RUNTIME FOLDER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Makes the private folder of a login, which nobody but the operator can enter
///
/// # Returns
/// - the folder; dropping it deletes everything inside
///
/// # Errors
/// - `Error::Io` when no folder can be made
///
/// # Example
/// - Input: process number `812`
/// - Output: `/tmp/folio-ssh-812-Xa91Qz`, with mode `0700`
pub(crate) fn make_runtime_folder() -> Result<TempDir, Error> {
    let mut outcome = Err(std::io::Error::other("no temporary folder can be used"));
    for base_folder in list_base_folders() {
        if outcome.is_err() {
            outcome = tempfile::Builder::new()
                .prefix(&format!("{FOLDER_PREFIX}{}-", std::process::id()))
                .permissions(Permissions::from_mode(0o700))
                .tempdir_in(base_folder);
        }
    }
    outcome.map_err(Error::io("make the private folder of the login"))
}

//////////////////////////////////////////////////////////////////////
// CLOSE LEFTOVER LOGINS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether a folder belongs to a Folio that no longer runs
///
/// # Arguments
/// - `entry`: an entry of a temporary folder
///
/// # Returns
/// - `true` for the operator's own login folder whose process is gone
///
/// # Example
/// - Input: `folio-ssh-812-Xa91Qz`, with no process `812`
/// - Output: `true`
fn cll_is_leftover(entry: &DirEntry) -> bool {
    let process_id = entry
        .file_name()
        .to_str()
        .and_then(|name| name.strip_prefix(FOLDER_PREFIX))
        .and_then(|rest| rest.split_once('-'))
        .and_then(|(number, _)| number.parse().ok())
        .and_then(Pid::from_raw);
    let is_own_folder = entry
        .metadata()
        .is_ok_and(|metadata| metadata.is_dir() && metadata.uid() == getuid().as_raw());
    is_own_folder
        && process_id.is_some_and(|process_id| test_kill_process(process_id) == Err(Errno::SRCH))
}

/// - Asks the SSH program of a leftover login to end, through its shared connection
///
/// # Arguments
/// - `folder`: the folder of the login
///
/// # Example
/// - Input: a folder with the socket `shared`
/// - Output: the SSH program behind it ends, and the server closes the login
async fn cll_end_login(folder: &Path) {
    let mut command = ssh_command();
    command
        .args(["-F", "none", "-O", "exit", "-o"])
        .arg(format!(
            "ControlPath={}",
            folder.join(SHARED_SOCKET_NAME).display()
        ))
        .args(["--", "folio"]);
    let is_ended = timeout(LEFTOVER_TIME_LIMIT, command.output())
        .await
        .is_ok_and(|output| output.is_ok_and(|output| output.status.success()));
    tracing::info!(folder = %folder.display(), is_ended, "leftover_login_closed");
}

/// - Closes the logins that a killed Folio left open, and deletes their folders
/// - Folio calls it once at its start; the logins of a running Folio stay as they are
///
/// # Returns
/// - how many folders were deleted
///
/// # Example
/// - Input: Folio was killed with one server open
/// - Output: `1`, and the server has one login less
pub async fn close_leftover_logins() -> usize {
    let folder_list = list_base_folders()
        .iter()
        .filter_map(|base_folder| fs::read_dir(base_folder).ok())
        .flat_map(|entry_iter| entry_iter.filter_map(Result::ok))
        .filter(cll_is_leftover)
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    let mut deleted_count = 0;
    for folder in folder_list {
        if folder.join(SHARED_SOCKET_NAME).exists() {
            cll_end_login(&folder).await;
        }
        match fs::remove_dir_all(&folder) {
            Ok(()) => deleted_count += 1,
            Err(err) => {
                tracing::warn!(folder = %folder.display(), error = %err, "leftover_folder_stays");
            }
        }
    }
    deleted_count
}
