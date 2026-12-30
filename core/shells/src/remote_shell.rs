//! remote_shell.rs — a shell session on the server, inside the connection of the window
//! - The session never logs in by itself: it works inside the open login, or not at all
//! - Every function is an `async fn`

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::path::PathBuf;

use ssh_connection::SshConnection;

use crate::{
    Error, ScreenSize, Shell, ShellMachine, ShellOutput, shell::run_shell,
    shell_launch::ShellLaunch,
};

//////////////////////////////////////////////////////////////////////
// OPEN REMOTE SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts a shell on the server, inside the connection, in a folder of the server
/// - The server starts the account's own shell, as a login shell
///
/// # Arguments
/// - `connection`: the connection of the window, which must be logged in
/// - `folder`: the folder on the server; a folder that is gone leaves the shell in the home folder
/// - `size`: the first size of the screen
///
/// # Returns
/// - the handle for the keys, and the reader for the output
///
/// # Errors
/// - `Error::Ssh` when the connection is not open, was lost, or the folder holds a zero byte
/// - `Error::BadSize` for a size that is not possible
/// - `Error::Io` when the terminal cannot be opened or the SSH program cannot be started
///
/// # Example
/// - Input: the connection to `web-01` and `/srv/app`
/// - Output: a shell on `web-01` in `/srv/app`, after no further question
pub async fn open_remote_shell(
    connection: &SshConnection,
    folder: &str,
    size: ScreenSize,
) -> Result<(Shell, ShellOutput), Error> {
    let start = connection.prepare_shell(folder.as_bytes())?;
    let machine = ShellMachine::Server {
        host: connection.address().host().to_owned(),
    };
    let launch = ShellLaunch {
        program: start.program.clone(),
        argument_list: start.argument_list.clone(),
        folder: PathBuf::from("/"),
        environment_list: Vec::new(),
        server_start: Some(start),
    };
    run_shell(launch, machine, size)
}
