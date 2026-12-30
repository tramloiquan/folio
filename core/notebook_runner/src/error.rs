//! error.rs — the one error type of the notebook_runner crate
//! - It says why a search, a start, or a request could not be done; a failure after the start
//!   arrives as `KernelEnd` in the output instead

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use crate::Machine;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why a search, a start, or a request to a Python could not be done
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The notebook's path is empty, absolute, or holds `..`
    #[error("{notebook_path:?} is not a path inside the opened folder")]
    BadPath { notebook_path: String },
    /// The folder that the caller picked is not among the environments of its search
    #[error("the search found no environment in {folder:?}")]
    EnvironmentGone { folder: String },
    /// The picked environment has no Python that runs; `uv sync` there makes it again
    #[error("the environment in {folder:?} has no Python")]
    EnvironmentBroken { folder: String },
    /// The environment has no ipykernel, and its machine has no uv to add it
    #[error("uv is not installed on the machine of the folder, so ipykernel cannot be added")]
    UvMissing { machine: Machine },
    /// The window already runs `MAX_RUNNING_PER_WINDOW` Pythons
    #[error("{limit} notebooks already run Python in this window")]
    TooManyRunning { limit: usize },
    /// The Python of this handle has ended, so a request goes nowhere
    #[error("the Python of this notebook has ended")]
    KernelEnded,
    /// The server's answer to the search does not have the form of the script
    #[error("the answer of the server to the search cannot be read")]
    BadSearchAnswer,
    /// A line from the helper is no message of `helper_message.rs`
    #[error("a message of the kernel helper cannot be read")]
    BadMessage,
    /// The connection is not open, was lost, or refused the session
    #[error(transparent)]
    Ssh(#[from] ssh_connection::Error),
    #[error("cannot {action}")]
    Io {
        action: &'static str,
        #[source]
        source: std::io::Error,
    },
}

impl Error {
    /// - Gives a function that wraps an operating system error, for `map_err`
    ///
    /// # Arguments
    /// - `action`: what failed, as the message says it
    ///
    /// # Returns
    /// - a function that turns the cause into `Error::Io`
    ///
    /// # Example
    /// - Input: `Error::io("start Python")` on "No such file or directory"
    /// - Output: an error that prints `cannot start Python`
    pub(crate) fn io(action: &'static str) -> impl FnOnce(std::io::Error) -> Self {
        move |source| Self::Io { action, source }
    }
}
