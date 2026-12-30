//! pdf_copy.rs — decides where the browser reads a PDF, and writes a copy when it may not read it in place
//! - A PDF is read as a stream, so a large one never lies whole in memory
//! - A copy that fails halfway is deleted, and a copy is named by Folio alone

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    io,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
};

use folder_source::{EntryPath, FileStream, FolderSource};
use tokio::io::AsyncWriteExt;

use crate::{
    browser_copies::{PDF_PREFIX, PDF_SUFFIX, RANDOM_COUNT, make_copy_folder},
    error::Error,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The first bytes in which the PDF format allows its `%PDF-` mark
const PDF_HEAD_WINDOW: usize = 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Where a PDF of this computer may be opened from its own path
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HomeRule {
    /// Any place, as on macOS
    Anywhere,
    /// Only below this folder, and not below a hidden name, as for a browser that is a snap
    Inside(PathBuf),
    /// No place, because the home folder is not known
    Nowhere,
}

impl HomeRule {
    /// - Tells whether a real path may be opened in place
    ///
    /// # Arguments
    /// - `real_path`: the path of the file with its links resolved, since a snap looks at that
    ///
    /// # Returns
    /// - whether the rule allows it
    ///
    /// # Example
    /// - Input: `Inside(/home/a)` and `/home/a/docs/x.pdf`, and then `/home/a/.cache/x.pdf`
    /// - Output: `true`, and then `false`
    pub(crate) fn allows(&self, real_path: &Path) -> bool {
        match self {
            Self::Anywhere => true,
            Self::Nowhere => false,
            Self::Inside(home) => real_path.strip_prefix(home).is_ok_and(|below| {
                below
                    .components()
                    .all(|part| !part.as_os_str().as_bytes().starts_with(b"."))
            }),
        }
    }
}

//////////////////////////////////////////////////////////////////////
// HAS PDF HEAD FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether the first bytes of a file hold the mark of a PDF
///
/// # Arguments
/// - `chunk`: the first chunk of the file
///
/// # Returns
/// - whether `%PDF-` stands in the first 1,024 bytes
///
/// # Example
/// - Input: `%PDF-1.7\n…`, and then `<html>`
/// - Output: `true`, and then `false`
pub(crate) fn has_pdf_head(chunk: &[u8]) -> bool {
    chunk
        .get(..PDF_HEAD_WINDOW.min(chunk.len()))
        .is_some_and(|head| head.windows(5).any(|window| window == b"%PDF-"))
}

//////////////////////////////////////////////////////////////////////
// FIND OWN PATH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Resolves the links of a path on a blocking thread
///
/// # Arguments
/// - `full_path`: the path on this computer
///
/// # Returns
/// - the real path, or `None` when it cannot be had, which counts as a path to keep away from
///
/// # Example
/// - Input: `/home/a/link.pdf`, a link to `/srv/x.pdf`
/// - Output: `Some("/srv/x.pdf")`
async fn fop_real_path(full_path: PathBuf) -> Option<PathBuf> {
    tokio::task::spawn_blocking(move || std::fs::canonicalize(full_path).ok())
        .await
        .ok()
        .flatten()
}

/// - Gives the path of the PDF on this computer when the browser may read it there
/// - The browser knows a file by its name, so the name must end in `.pdf`
///
/// # Arguments
/// - `source`: the open folder
/// - `path`: the PDF
/// - `home_rule`: where the browser may read
///
/// # Returns
/// - the path with its links left as they are, or `None` when a copy is needed
///
/// # Example
/// - Input: `a.pdf` in a folder of this computer below the home folder, on Ubuntu
/// - Output: `Some("/home/a/docs/a.pdf")`
pub(crate) async fn find_own_path(
    source: &FolderSource,
    path: &EntryPath,
    home_rule: &HomeRule,
) -> Option<PathBuf> {
    let is_pdf_name = path
        .name()
        .is_some_and(|name| name.to_ascii_lowercase().ends_with(".pdf"));
    let own_path = source.local_path(path).filter(|_| is_pdf_name)?;
    let real_path = fop_real_path(own_path.clone()).await?;
    home_rule.allows(&real_path).then_some(own_path)
}

//////////////////////////////////////////////////////////////////////
// WRITE PDF COPY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes the first chunk and each chunk after it to a new file of the folder
/// - Keeps the file when the stream ended whole, and deletes it on any failure
///
/// # Arguments
/// - `folder`: the folder of the copies, made here when it is missing
/// - `first_chunk`: the chunk that was already taken from the stream
/// - `stream`: the rest of the file
///
/// # Returns
/// - the path of the copy
///
/// # Errors
/// - `Error::Write` when the file cannot be made or written
/// - `Error::Folder` when the stream fails, such as `Error::Changed` for a file that changed
///
/// # Example
/// - Input: `/tmp/t1` and a stream of a PDF of 600 KiB
/// - Output: `/tmp/t1/folio-pdf-Ab3….pdf` with the bytes of the PDF
pub(crate) async fn write_pdf_copy(
    folder: &Path,
    first_chunk: Vec<u8>,
    stream: &mut FileStream,
) -> Result<PathBuf, Error> {
    let write_error = |source: io::Error| Error::Write {
        path: folder.to_owned(),
        source,
    };
    let copy_folder = folder.to_owned();
    let (file, temp_path) = tokio::task::spawn_blocking(move || -> io::Result<_> {
        make_copy_folder(&copy_folder)?;
        Ok(tempfile::Builder::new()
            .prefix(PDF_PREFIX)
            .suffix(PDF_SUFFIX)
            .rand_bytes(RANDOM_COUNT)
            .tempfile_in(&copy_folder)?
            .into_parts())
    })
    .await?
    .map_err(write_error)?;
    let mut file = tokio::fs::File::from_std(file);
    file.write_all(&first_chunk).await.map_err(write_error)?;
    while let Some(chunk) = stream.next_chunk().await? {
        file.write_all(&chunk).await.map_err(write_error)?;
    }
    file.flush().await.map_err(write_error)?;
    // the path deletes the file when it is dropped, which every `?` above does
    temp_path.keep().map_err(|err| write_error(err.error))
}
