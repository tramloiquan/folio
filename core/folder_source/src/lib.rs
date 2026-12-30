//! folder_source — gives one way to reach the open folder, local or remote

mod entry_path;
mod error;
mod file_actions;
mod file_stream;
mod folder_source;
mod folder_watch;
mod image_type;
mod local_actions;
mod local_folder;
mod local_save;
mod local_search;
mod remote_actions;
mod remote_folder;
mod remote_save;
mod remote_search;
mod server_script;
mod sftp_manager;
mod text_search;

pub use entry_path::EntryPath;
pub use error::Error;
pub use file_actions::{MAX_MEASURE_COUNT, Measure, Removal};
pub use file_stream::{FileStream, STREAM_CHUNK_BYTE_COUNT};
pub use folder_source::{FolderSource, PendingWrite};
pub use folder_watch::{FolderChange, FolderWatch};
pub use image_type::ImageType;
pub use local_folder::{
    Entry, EntryKind, FileContent, FolderListing, Image, MAX_ENTRY_COUNT, MAX_IMAGE_BYTE_COUNT,
    Stamp, TRASH_FOLDER_VAR,
};
pub use local_save::WriteMethod;
pub use text_search::{
    FileList, LineMatch, MAX_FILE_COUNT, MAX_LINE_BYTE_COUNT, SearchQuery, TextSearch,
};
