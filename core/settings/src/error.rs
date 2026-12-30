//! error.rs — the one error type of the settings crate
//! - Each variant names the file it failed on

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::path::PathBuf;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why the settings could not be read, saved, or changed
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The operating system names no settings folder
    #[error("no settings folder, since the home folder is unknown")]
    NoSettingsFolder,
    /// The file is there and cannot be read
    #[error("cannot read the settings file {}", path.display())]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// A later Folio wrote the file, so it must not be replaced
    #[error("settings file {} has format version {version}, newer than this Folio", path.display())]
    NewerVersion { path: PathBuf, version: u32 },
    /// The new file could not be saved
    #[error("cannot write the settings file {}", path.display())]
    Write {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// The name could end a style rule, or is empty or too long
    #[error("{font:?} is not a usable font name")]
    BadFont { font: String },
    /// The size is outside the range of the Settings screen
    #[error("the font size {font_size} is outside {min} to {max}")]
    BadFontSize { font_size: u8, min: u8, max: u8 },
    /// A path of the choice is empty, relative, too long, or holds a control character
    #[error("the environment choice of a notebook cannot be kept: {reason}")]
    BadNotebookChoice { reason: &'static str },
}
