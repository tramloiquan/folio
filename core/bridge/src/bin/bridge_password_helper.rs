//! bridge_password_helper.rs — the password helper alone, for the tests of the bridge
//! - Folio itself answers the SSH program through the same function, so no package holds this file
//! - Usage: the SSH program starts it with its question; started by hand, it ends with exit code 1

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::process::ExitCode;

use ssh_connection::run_password_helper;

//////////////////////////////////////////////////////////////////////
// ENTRYPOINT
//////////////////////////////////////////////////////////////////////

/// - Answers one question of the SSH program
///
/// # Returns
/// - the exit code of the helper, or `1` when no SSH program asked
///
/// # Example
/// - Input: `bridge_password_helper` in a terminal
/// - Output: exit code `1` and no text
fn main() -> ExitCode {
    run_password_helper().unwrap_or(ExitCode::FAILURE)
}
