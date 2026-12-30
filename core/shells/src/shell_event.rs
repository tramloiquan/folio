//! shell_event.rs — what a shell reports about itself
//! - Plain types only; `core/bridge` owns the wire format

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One thing the shell reports, in the order it happened
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellEvent {
    /// A piece of output, at most `OUTPUT_CHUNK_BYTE_COUNT` bytes, as the terminal wrote it
    Output(Vec<u8>),
    /// The last event; nothing follows it
    Ended(ShellEnd),
}

/// How a shell ended on its own
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellEnd {
    /// The shell exited; the code is missing when a signal ended it
    Exited { exit_code: Option<i32> },
    /// The connection under a remote shell ended
    ConnectionLost,
}

/// Where the shell runs, which the terminal tab names
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellMachine {
    ThisComputer,
    Server { host: String },
}
