//! kernel_event.rs — what a Python reports to its caller
//! - Plain types only: the caller puts them into its own wire format

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use crate::RunStatus;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The state that the Python chip shows
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KernelState {
    /// Python is starting or restarting
    Starting,
    /// uv fetches `ipykernel` from the internet once
    FetchingIpykernel,
    Idle,
    Busy,
    /// The Python has ended; `KernelEnd` in the output says how
    Stopped,
}

/// One thing a Python reports, in the order it happened
#[derive(Debug, Clone, PartialEq)]
pub enum KernelEvent {
    /// The kernel answers, with the version of its Python
    Ready {
        python_version: String,
    },
    Started {
        cell_id: String,
        run_number: u32,
    },
    /// One output in the form of the notebook file
    Output {
        cell_id: String,
        output: serde_json::Value,
    },
    /// The cell took its outputs away, as `clear_output` does
    Cleared {
        cell_id: String,
    },
    /// Every output of the cell came before this; no run number for `Aborted`
    Done {
        cell_id: String,
        run_number: Option<u32>,
        status: RunStatus,
    },
    /// The cell is still busy 5 seconds after Stop
    StopIgnored {
        cell_id: String,
    },
    /// A fresh kernel; runs that were waiting are gone, and run numbers start again from 1
    Restarted,
    /// The last event; nothing follows it
    Ended(KernelEnd),
}

/// How a Python ended
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KernelEnd {
    /// The caller stopped it, or closed the notebook or the window
    Stopped,
    /// The kernel ended by itself, such as for want of memory, while this cell ran
    Died { cell_id: Option<String> },
    /// The helper heard nothing from the core for too long
    QuietStop,
    /// The login under a remote Python ended
    ConnectionLost,
    /// It ended before `Ready`
    StartFailed(StartProblem),
    /// The helper ended or wrote something unreadable after `Ready`, with the last line of its
    /// error text
    HelperFailed { message: String },
}

impl KernelEnd {
    /// - Names the kind of the end for a log line, without the words of uv or Python
    ///
    /// # Returns
    /// - a fixed name
    ///
    /// # Example
    /// - Input: `KernelEnd::StartFailed(StartProblem::NoInternet)`
    /// - Output: `no_internet`
    pub(crate) fn log_name(&self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Died { .. } => "died",
            Self::QuietStop => "quiet_stop",
            Self::ConnectionLost => "connection_lost",
            Self::StartFailed(StartProblem::NoInternet) => "no_internet",
            Self::StartFailed(StartProblem::UvFailed { .. }) => "uv_failed",
            Self::StartFailed(StartProblem::PythonFailed { .. }) => "python_failed",
            Self::StartFailed(StartProblem::FolderMissing) => "folder_missing",
            Self::StartFailed(StartProblem::TimedOut) => "timed_out",
            Self::HelperFailed { .. } => "helper_failed",
        }
    }
}

/// Why a Python never became ready
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartProblem {
    /// `ipykernel` is not in uv's cache, and the package index cannot be reached
    NoInternet,
    /// uv ended with its own words
    UvFailed { message: String },
    /// Python or the helper ended, with the last line of its error text
    PythonFailed { message: String },
    /// The notebook's folder is gone
    FolderMissing,
    /// No `Ready` within the time limit
    TimedOut,
}
