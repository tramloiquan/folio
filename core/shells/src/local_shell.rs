//! local_shell.rs — the shell of the operator, on this computer, in the open folder
//! - Every function is an `async fn`, since the folder is checked on disk

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{ffi::OsString, path::Path};

use crate::{
    Error, ScreenSize, Shell, ShellMachine, ShellOutput,
    shell::run_shell,
    shell_launch::{ShellLaunch, find_login_shell},
};

//////////////////////////////////////////////////////////////////////
// OPEN LOCAL PROGRAM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Checks that the folder exists and is a folder
///
/// # Arguments
/// - `folder`: the folder where the shell starts
///
/// # Errors
/// - `Error::NoFolder` when it is missing, or is a file
///
/// # Example
/// - Input: a folder that the operator deleted
/// - Output: `Error::NoFolder`
async fn olp_check_folder(folder: &Path) -> Result<(), Error> {
    match tokio::fs::metadata(folder).await {
        Ok(metadata) if metadata.is_dir() => Ok(()),
        _ => Err(Error::NoFolder {
            path: folder.display().to_string(),
        }),
    }
}

/// - Starts a program of the caller's choice in place of the operator's shell
/// - Meant for the core and its tests: the window page has no call that reaches it
///
/// # Arguments
/// - `program`: the full path of the program
/// - `argument_list`: its arguments
/// - `folder`: where it starts
/// - `size`: the first size of the screen
/// - `environment_list`: variables added to the inherited ones, except those of the password helper
///
/// # Returns
/// - the handle for the keys, and the reader for the output
///
/// # Errors
/// - `Error::NoFolder` when the folder is missing
/// - `Error::BadSize` for a size that is not possible
/// - `Error::Io` when the terminal cannot be opened or the program cannot be started
///
/// # Example
/// - Input: `/bin/bash`, `["--norc"]`, `/tmp`, and `HISTFILE=/dev/null`
/// - Output: a shell that writes no history file
pub async fn open_local_program(
    program: &Path,
    argument_list: &[&str],
    folder: &Path,
    size: ScreenSize,
    environment_list: &[(&str, &str)],
) -> Result<(Shell, ShellOutput), Error> {
    olp_check_folder(folder).await?;
    let launch = ShellLaunch {
        program: program.to_path_buf(),
        argument_list: argument_list.iter().map(OsString::from).collect(),
        folder: folder.to_path_buf(),
        environment_list: environment_list
            .iter()
            .map(|(name, value)| (OsString::from(name), OsString::from(value)))
            .collect(),
        server_start: None,
    };
    run_shell(launch, ShellMachine::ThisComputer, size)
}

//////////////////////////////////////////////////////////////////////
// OPEN LOCAL SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts the shell of the operator in a folder of this computer
/// - The shell is a login shell on macOS only, since a program started from the Dock gets no
///   `PATH` from the start-up files
///
/// # Arguments
/// - `folder`: the open folder
/// - `size`: the first size of the screen
///
/// # Returns
/// - the handle for the keys, and the reader for the output
///
/// # Errors
/// - `Error::NoFolder` when the folder is missing
/// - `Error::BadSize` for a size that is not possible
/// - `Error::Io` when the terminal cannot be opened or the shell cannot be started
///
/// # Example
/// - Input: `/Users/ann/notes` and 24 rows by 80 columns
/// - Output: the shell of `SHELL`, with `/Users/ann/notes` as its folder
pub async fn open_local_shell(
    folder: &Path,
    size: ScreenSize,
) -> Result<(Shell, ShellOutput), Error> {
    let argument_list: &[&str] = if cfg!(target_os = "macos") {
        &["-l"]
    } else {
        &[]
    };
    open_local_program(&find_login_shell(), argument_list, folder, size, &[]).await
}
