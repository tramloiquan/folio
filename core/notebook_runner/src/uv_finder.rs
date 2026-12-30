//! uv_finder.rs — uv on this computer, also where a program from the Dock would miss it
//! - macOS gives a program from the Dock a short `PATH`, so the operator's own is asked of their
//!   login shell

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::OsString,
    os::unix::{ffi::OsStringExt, fs::PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use tokio::{process::Command, sync::OnceCell, time::timeout};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - Where uv's installer, cargo, and Homebrew put it, relative to the home folder or absolute
/// - The script of a remote search looks in the same folders
const UV_FOLDER_LIST: [&str; 4] = [
    ".local/bin",
    ".cargo/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
];

/// A login shell that takes longer has start-up files that wait, and its `PATH` is left out
const LOGIN_SHELL_TIME_LIMIT: Duration = Duration::from_secs(5);

/// Printed before the `PATH`, so a greeting of the start-up files is not taken for it
const PATH_MARKER: &str = "folio_path";

/// - What the login shell runs, in words that zsh, bash, and fish all know
/// - `printenv` gives the list with colons, which fish would print with spaces
const PATH_SCRIPT: &str = "echo folio_path; /usr/bin/printenv PATH";

/// The login shell of macOS, for an account that names none
const DEFAULT_SHELL: &str = "/bin/zsh";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Where uv is looked for on this computer, with the `PATH` of the login shell asked once
#[derive(Debug)]
pub(crate) struct LocalUv {
    /// Replaces every folder and the login shell; only a test sets it
    folder_list_override: Option<Vec<PathBuf>>,
    login_path: OnceCell<Vec<PathBuf>>,
}

impl LocalUv {
    /// - Prepares the look-up; nothing runs yet
    ///
    /// # Arguments
    /// - `folder_list_override`: the only folders to look in, for a test
    ///
    /// # Returns
    /// - the look-up
    ///
    /// # Example
    /// - Input: `None`
    /// - Output: a look-up in the operator's own folders
    pub(crate) fn new(folder_list_override: Option<Vec<PathBuf>>) -> Self {
        Self {
            folder_list_override,
            login_path: OnceCell::new(),
        }
    }

    /// - Finds uv, first where it usually is and then in the operator's `PATH`
    /// - The login shell is asked only when the usual folders have none, since it can be slow
    ///
    /// # Returns
    /// - the full path of the first uv that may run, or `None`
    ///
    /// # Example
    /// - Input: a uv from its own installer
    /// - Output: `Some("/Users/me/.local/bin/uv")`
    pub(crate) async fn find(&self) -> Option<PathBuf> {
        match &self.folder_list_override {
            Some(folder_list) => find_program(folder_list),
            None => {
                let home = std::env::var_os("HOME").map(PathBuf::from);
                let usual_list: Vec<PathBuf> = std::env::var_os("PATH")
                    .iter()
                    .flat_map(std::env::split_paths)
                    .chain(
                        UV_FOLDER_LIST
                            .iter()
                            .map(|folder| home.clone().unwrap_or_default().join(folder)),
                    )
                    .collect();
                match find_program(&usual_list) {
                    Some(uv_path) => Some(uv_path),
                    None => find_program(self.login_path().await),
                }
            }
        }
    }

    /// - Gives the operator's `PATH`, which the programs that a cell starts are found in too
    /// - On macOS the login shell names it, once per window; elsewhere it is Folio's own, since
    ///   the desktop session already holds the operator's folders
    ///
    /// # Returns
    /// - the folders in their order; empty when the shell does not answer in time
    ///
    /// # Example
    /// - Input: a Folio from the Dock, and a shell that adds `/opt/homebrew/bin`
    /// - Output: a list that holds `/opt/homebrew/bin`
    pub(crate) async fn login_path(&self) -> &[PathBuf] {
        self.login_path
            .get_or_init(|| async {
                let path = if cfg!(target_os = "macos") {
                    ask_login_shell().await
                } else {
                    std::env::var_os("PATH")
                };
                path.iter()
                    .flat_map(std::env::split_paths)
                    .filter(|folder| folder.is_absolute())
                    .collect()
            })
            .await
    }
}

//////////////////////////////////////////////////////////////////////
// FIND PROGRAM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Looks for uv in folders
///
/// # Arguments
/// - `folder_list`: the folders, the first one that holds it wins
///
/// # Returns
/// - the full path of a uv that may run, or `None`
///
/// # Example
/// - Input: `/opt/homebrew/bin`, with a uv from Homebrew
/// - Output: `Some("/opt/homebrew/bin/uv")`
fn find_program(folder_list: &[PathBuf]) -> Option<PathBuf> {
    folder_list
        .iter()
        .filter(|folder| folder.is_absolute())
        .map(|folder| folder.join("uv"))
        .find(|path| is_program(path))
}

/// - Tells whether a path leads to a file that may run
///
/// # Arguments
/// - `path`: the path, which may be a link
///
/// # Returns
/// - whether the file is there with a right to run it
///
/// # Example
/// - Input: a `.venv/bin/python` whose Python was taken off the computer
/// - Output: `false`
pub(crate) fn is_program(path: &Path) -> bool {
    path.metadata()
        .is_ok_and(|entry| entry.is_file() && entry.permissions().mode() & 0o111 != 0)
}

//////////////////////////////////////////////////////////////////////
// ASK LOGIN SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Asks the operator's login shell for its `PATH`, as the terminal would have it
/// - It runs in a process group of its own with no input, so start-up files cannot hold up Folio
///
/// # Returns
/// - the `PATH`, or `None` when the shell does not answer within the time limit
///
/// # Example
/// - Input: a zsh whose `.zshrc` adds `~/.cargo/bin`
/// - Output: a `PATH` with `/Users/me/.cargo/bin`
async fn ask_login_shell() -> Option<OsString> {
    let shell = std::env::var_os("SHELL")
        .filter(|shell| Path::new(shell).is_absolute())
        .unwrap_or_else(|| DEFAULT_SHELL.into());
    let output = Command::new(shell)
        .args(["-l", "-i", "-c", PATH_SCRIPT])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true)
        .output();
    match timeout(LOGIN_SHELL_TIME_LIMIT, output).await {
        Ok(Ok(output)) => {
            let line_list: Vec<&[u8]> = output.stdout.split(|byte| *byte == b'\n').collect();
            line_list
                .iter()
                .rposition(|line| line.ends_with(PATH_MARKER.as_bytes()))
                .and_then(|index| line_list.get(index + 1))
                .map(|line| OsString::from_vec(line.to_vec()))
        }
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "login_shell_failed");
            None
        }
        Err(_) => {
            tracing::warn!("login_shell_silent");
            None
        }
    }
}
