//! documents — opens and saves text files without losing an edit

mod documents;
mod error;
mod open_file;
mod recovery_store;
mod text_format;

pub use documents::{Documents, Restored, RestoredDocument, TextStart};
pub use error::Error;
pub use open_file::{
    Document, Edit, MAX_NOTEBOOK_BYTE_COUNT, MAX_TEXT_BYTE_COUNT, OutsideChange, SaveOutcome,
};
pub use recovery_store::{DATA_FOLDER_VAR, RecoveryStore, UnreadableCopy, data_folder};
