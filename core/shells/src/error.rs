//! error.rs — the one error type of the shells crate
//! - Each variant is a case a caller treats differently
//! - No message holds what a shell printed, so every message can be logged

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why a shell could not start, or could not take what the caller sent
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The connection is not open, was lost, or cannot take the shell's session
    #[error(transparent)]
    Ssh(#[from] ssh_connection::Error),
    /// The folder of a local shell is not there, or is not a folder
    #[error("{path} is not a folder")]
    NoFolder { path: String },
    /// The size is `0` or above the limits of `screen_size.rs`
    #[error("a screen of {row_count} rows and {column_count} columns is not possible")]
    BadSize { row_count: u16, column_count: u16 },
    /// One input is longer than `MAX_KEY_BYTE_COUNT`
    #[error("one input holds at most {max_byte_count} bytes")]
    TooMuchInput { max_byte_count: usize },
    /// The shell did not read its input within `INPUT_TIME_LIMIT`
    #[error("the shell does not take input now")]
    InputBusy,
    /// The shell has ended, so an input goes nowhere
    #[error("the shell has ended")]
    NotRunning,
    #[error("cannot {action}")]
    Io {
        action: &'static str,
        #[source]
        source: std::io::Error,
    },
}

impl Error {
    /// - Gives a function that wraps an error of the terminal library, for `map_err`
    ///
    /// # Arguments
    /// - `action`: what failed, as the message says it
    ///
    /// # Returns
    /// - a function that turns the cause into `Error::Io`
    ///
    /// # Example
    /// - Input: `Error::pty("start the shell")` on a failed `setsid`
    /// - Output: an error that prints `cannot start the shell`
    pub(crate) fn pty(action: &'static str) -> impl FnOnce(pty_process::Error) -> Self {
        move |source| Self::Io {
            action,
            source: std::io::Error::other(source),
        }
    }
}
