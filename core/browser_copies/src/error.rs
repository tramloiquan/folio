//! error.rs — the one error type of the browser_copies crate
//! - Each variant is a case a caller treats differently

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{path::PathBuf, process::ExitStatus};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why a page or a PDF could not be written or opened
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The first bytes of the file are no PDF, whatever its name says
    #[error("{path} is not a PDF file")]
    NotPdf { path: String },
    /// The folder could not give the file, or the file changed while it was read
    #[error(transparent)]
    Folder(#[from] folder_source::Error),
    #[error("the operating system names no folder for browser copies")]
    NoCopyFolder,
    #[error("the page is larger than the limit of {max_byte_count} bytes")]
    TooLarge {
        byte_count: u64,
        max_byte_count: u64,
    },
    /// The folder or the file cannot be made, such as on a full disk
    #[error("cannot write a browser copy in {path}")]
    Write {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// The opening program is missing or cannot run
    #[error("cannot start the program {program}")]
    Start {
        program: String,
        #[source]
        source: std::io::Error,
    },
    /// The opening program ran and reported a failure
    #[error("the program {program} could not open the file, with {status}")]
    Refused { program: String, status: ExitStatus },
    #[error("the file work was stopped before it ended")]
    Stopped(#[from] tokio::task::JoinError),
}
