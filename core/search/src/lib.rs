//! search — finds text across the folder, and files by name

mod error;
mod file_index;
mod text_searcher;

pub use error::Error;
pub use file_index::{FileIndex, FoundFile, FoundFiles, MAX_FOUND_FILE_COUNT};
pub use text_searcher::{MAX_MATCH_COUNT, SearchEvent, SearchRun, TextSearcher};
