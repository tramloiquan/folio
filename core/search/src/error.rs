//! error.rs — the one error type of the search crate
//! - A pattern that cannot be used is no error here; a search reports it as an event

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why a search or a file list fails
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The open folder could not be read, such as after a lost connection
    #[error(transparent)]
    Folder(#[from] folder_source::Error),
}
