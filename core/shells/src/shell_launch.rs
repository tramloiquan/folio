//! shell_launch.rs — what it takes to start one shell, and the command that starts it
//! - The surroundings of the shell are the operator's own, with the variables of the password
//!   helper taken out

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::{OsStr, OsString},
    path::PathBuf,
};

use ssh_connection::{HELPER_VARIABLE_LIST, ShellStart};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The terminal type that the terminal of `web/terminal` understands
const TERM_VALUE: &str = "xterm-256color";

/// Tells programs that 24-bit colors work
const COLORTERM_VALUE: &str = "truecolor";

/// Every system has it
const FALLBACK_SHELL: &str = "/bin/sh";

/// A UTF-8 locale that the system ships
#[cfg(target_os = "macos")]
const DEFAULT_LOCALE: &str = "en_US.UTF-8";

/// A UTF-8 locale that the system ships
#[cfg(not(target_os = "macos"))]
const DEFAULT_LOCALE: &str = "C.UTF-8";

/// When none of these is set, the shell gets `DEFAULT_LOCALE`
const LOCALE_VAR_LIST: [&str; 3] = ["LANG", "LC_ALL", "LC_CTYPE"];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Everything it takes to start one shell
#[derive(Debug)]
pub(crate) struct ShellLaunch {
    pub program: PathBuf,
    pub argument_list: Vec<OsString>,
    /// Where the program starts; the root folder for the SSH program, which runs nothing here
    pub folder: PathBuf,
    /// Variables added to the inherited ones; any name of the helper is removed afterwards
    pub environment_list: Vec<(OsString, OsString)>,
    /// The start of a remote shell, which can tell a lost login from an exit
    pub server_start: Option<ShellStart>,
}

//////////////////////////////////////////////////////////////////////
// FIND LOGIN SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the shell of the operator
///
/// # Returns
/// - `SHELL` when it names a file, and `/bin/sh` otherwise
///
/// # Example
/// - Input: `SHELL=/bin/zsh` in the surroundings of Folio
/// - Output: `/bin/zsh`
pub(crate) fn find_login_shell() -> PathBuf {
    std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|shell| shell.is_absolute() && shell.is_file())
        .unwrap_or_else(|| PathBuf::from(FALLBACK_SHELL))
}

//////////////////////////////////////////////////////////////////////
// BUILD SHELL COMMAND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether the surroundings of Folio already name a locale
///
/// # Returns
/// - `true` when `LANG`, `LC_ALL`, or `LC_CTYPE` is set to a non-empty value
///
/// # Example
/// - Input: a program started from the Dock, which sets none
/// - Output: `false`
fn bsc_has_locale() -> bool {
    LOCALE_VAR_LIST
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
}

/// - Makes the command that the terminal runs
/// - The variables of the password helper are removed last, so no inherited value and no value
///   of the caller reaches the shell
///
/// # Arguments
/// - `launch`: the program, the folder, and the added variables
///
/// # Returns
/// - the command, which the terminal still has to start
///
/// # Example
/// - Input: `/bin/bash` and `SSH_ASKPASS` in the surroundings of Folio
/// - Output: a command whose shell finds no `SSH_ASKPASS`
pub(crate) fn build_shell_command(launch: &ShellLaunch) -> pty_process::Command {
    let mut command = pty_process::Command::new(&launch.program)
        .args(&launch.argument_list)
        .current_dir(&launch.folder)
        .kill_on_drop(true)
        .env("TERM", TERM_VALUE)
        .env("COLORTERM", COLORTERM_VALUE);
    if !bsc_has_locale() {
        command = command.env("LANG", DEFAULT_LOCALE);
    }
    for (name, value) in &launch.environment_list {
        command = command.env(name, value);
    }
    for name in HELPER_VARIABLE_LIST {
        command = command.env_remove(OsStr::new(name));
    }
    command
}
