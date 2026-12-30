//! error.rs — the one error type of the documents crate
//! - Each variant is a case a caller treats differently, and none holds any text of a file

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::path::PathBuf;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why a text could not be opened, saved, or recovered
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Folder(#[from] folder_source::Error),
    /// The content is a picture, a program, or anything else an editor cannot show
    #[error("{path} is not a text file")]
    NotText { path: String },
    #[error("{path} is not UTF-8 text, so it is read-only")]
    ReadOnly { path: String },
    #[error("{path} is not open")]
    NotOpen { path: String },
    /// The file was asked for again, which would hide the edit
    #[error("{path} has an edit that is not saved yet")]
    EditWaiting { path: String },
    /// A direct write ended, and the file holds something else
    #[error("{path} did not read back as it was written")]
    NotProven { path: String },
    #[error("no data folder, since the home folder is unknown")]
    NoDataFolder,
    #[error("cannot {action} the recovery copy {}", path.display())]
    Recovery {
        action: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("the work on the text was stopped before it ended")]
    Stopped(#[from] tokio::task::JoinError),
}
