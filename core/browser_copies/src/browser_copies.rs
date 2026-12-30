//! browser_copies.rs — keeps the folder of the copies that the web browser reads
//! - Folio picks every file name, and deletes only files whose name has its own form

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, DirBuilder},
    io::{self, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use folder_source::{EntryPath, FolderSource};

use crate::{
    error::Error,
    opener::Opener,
    page::{build_page, build_pdf_page},
    pdf_copy::{HomeRule, find_own_path, has_pdf_head, write_pdf_copy},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Process variable that moves the folder of the copies, for tests and trial runs
pub const COPIES_FOLDER_VAR: &str = "FOLIO_BROWSER_COPIES_DIR";

/// Covers many large pictures, and stops an endless body
pub const MAX_PAGE_BYTE_COUNT: u64 = 100 * 1024 * 1024;

/// A copy of a PDF would fill the downloads folder beyond this size
pub const MAX_PDF_BYTE_COUNT: u64 = 512 * 1024 * 1024;

/// A copy older than this is deleted at the next start
const MAX_COPY_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Start of the name of a page copy
const PAGE_PREFIX: &str = "folio-page-";

/// End of the name of a page copy
const PAGE_SUFFIX: &str = ".html";

/// Start of the name of a PDF copy
pub(crate) const PDF_PREFIX: &str = "folio-pdf-";

/// End of the name of a PDF copy, which tells the browser it is a PDF
pub(crate) const PDF_SUFFIX: &str = ".pdf";

/// Count of random letters and digits in a name
pub(crate) const RANDOM_COUNT: usize = 16;

//////////////////////////////////////////////////////////////////////
// BROWSER COPIES MANAGER
//////////////////////////////////////////////////////////////////////

/// The folder of the copies and the program that opens them
#[derive(Debug, Clone)]
pub struct BrowserCopies {
    folder: PathBuf,
    opener: Opener,
    home_rule: HomeRule,
}

impl BrowserCopies {
    /// - Uses the given folder and opener
    /// - Touches no disk, and the folder is made at the first copy
    /// - Lets the browser read a PDF in any place, until `with_home_rule` says otherwise
    ///
    /// # Arguments
    /// - `folder`: where the copies go
    /// - `opener`: the program that opens a copy
    ///
    /// # Returns
    /// - the copies, with the folder as an absolute path
    ///
    /// # Example
    /// - Input: `/tmp/t1` and `Opener::new("true")`
    /// - Output: copies in `/tmp/t1` that nothing shows
    pub fn new(folder: &Path, opener: Opener) -> Self {
        // It fails only for an empty path, which the first write then reports
        let folder = std::path::absolute(folder).unwrap_or_else(|_| folder.to_owned());
        Self {
            folder,
            opener,
            home_rule: HomeRule::Anywhere,
        }
    }

    /// - Uses another rule for where a PDF may be opened from its own path
    ///
    /// # Arguments
    /// - `home_rule`: the rule
    ///
    /// # Returns
    /// - the same copies, with that rule
    ///
    /// # Example
    /// - Input: copies and `HomeRule::Nowhere`
    /// - Output: copies that make a copy of every PDF
    #[must_use]
    pub fn with_home_rule(self, home_rule: HomeRule) -> Self {
        Self { home_rule, ..self }
    }

    /// - Uses the folder named by `FOLIO_BROWSER_COPIES_DIR`, and the system opener
    /// - When the variable is unset or empty, uses the cache folder on macOS and the downloads
    ///   folder elsewhere, since a browser packaged as a snap cannot read a hidden folder
    ///
    /// # Returns
    /// - the copies the program runs with, with `HomeRule::Anywhere` on macOS, and on Ubuntu
    ///   `HomeRule::Inside` the real path of the home folder, or `HomeRule::Nowhere` without one
    ///
    /// # Errors
    /// - `Error::NoCopyFolder` when the operating system names no such folder
    ///
    /// # Example
    /// - Input: `open_default()` on Ubuntu with the variable unset
    /// - Output: copies in `~/Downloads/Folio`
    pub fn open_default() -> Result<Self, Error> {
        let folder = match std::env::var_os(COPIES_FOLDER_VAR).filter(|value| !value.is_empty()) {
            Some(value) => PathBuf::from(value),
            None if cfg!(target_os = "macos") => dirs::cache_dir()
                .ok_or(Error::NoCopyFolder)?
                .join("folio/browser_copies"),
            None => dirs::download_dir()
                .or_else(|| dirs::home_dir().map(|home| home.join("Downloads")))
                .ok_or(Error::NoCopyFolder)?
                .join("Folio"),
        };
        let home_rule = if cfg!(target_os = "macos") {
            HomeRule::Anywhere
        } else {
            dirs::home_dir()
                .and_then(|home| fs::canonicalize(home).ok())
                .map_or(HomeRule::Nowhere, HomeRule::Inside)
        };
        Ok(Self::new(&folder, Opener::system()).with_home_rule(home_rule))
    }

    /// - Writes the page with this title, body, and page mode to a new file, and opens it
    /// - A copy whose opening failed stays, and is deleted with the others
    ///
    /// # Arguments
    /// - `title`: the name the browser tab shows
    /// - `body`: the content of the page, with its own styles, fonts, and pictures
    /// - `page_light`: the body is the light page, so the head sets the light background
    ///
    /// # Returns
    /// - the path of the copy
    ///
    /// # Errors
    /// - `Error::TooLarge` over `MAX_PAGE_BYTE_COUNT`, and `Error::Write` when the file cannot
    ///   be made
    /// - `Error::Start` or `Error::Refused` when the page cannot be opened
    ///
    /// # Example
    /// - Input: `notes.md`, `<h1>Notes</h1>`, and `false`
    /// - Output: the browser shows the page, and the path of `folio-page-….html`
    pub async fn open_page(
        &self,
        title: &str,
        body: String,
        page_light: bool,
    ) -> Result<PathBuf, Error> {
        let byte_count = u64::try_from(body.len()).unwrap_or(u64::MAX);
        if byte_count > MAX_PAGE_BYTE_COUNT {
            return Err(Error::TooLarge {
                byte_count,
                max_byte_count: MAX_PAGE_BYTE_COUNT,
            });
        }
        let (folder, title) = (self.folder.clone(), title.to_owned());
        let path = tokio::task::spawn_blocking(move || {
            op_write_copy(&folder, &build_page(&title, &body, page_light)).map_err(|source| {
                Error::Write {
                    path: folder,
                    source,
                }
            })
        })
        .await??;
        self.opener.open(&path).await?;
        tracing::info!(path = %path.display(), "browser_copy_opened");
        Ok(path)
    }

    /// - Opens a PDF of the folder in the web browser, in a page that frames it
    /// - The frame shows the file in its place when the browser may read it there, and a copy when
    ///   the folder is on a server, the name does not end in `.pdf`, or the home rule refuses
    ///
    /// # Arguments
    /// - `source`: the open folder, local or remote
    /// - `path`: the PDF
    ///
    /// # Returns
    /// - the path of the PDF that the page frames, which is the file itself or its copy
    ///
    /// # Errors
    /// - `Error::NotPdf` when the first 1,024 bytes hold no `%PDF-`, with nothing written
    /// - `Error::Folder` for a file that is missing, too large, changed, or on a lost connection
    /// - `Error::Write` when a file of the copies cannot be made, and `Error::Start` or
    ///   `Error::Refused` when the page cannot be opened
    ///
    /// # Example
    /// - Input: `docs/a.pdf` of a folder on a server
    /// - Output: a copy `folio-pdf-….pdf`, and the browser shows a page that frames it
    pub async fn open_pdf(
        &self,
        source: &FolderSource,
        path: &EntryPath,
    ) -> Result<PathBuf, Error> {
        let mut stream = source.read_stream(path, MAX_PDF_BYTE_COUNT).await?;
        let first_chunk = stream
            .next_chunk()
            .await?
            .filter(|chunk| has_pdf_head(chunk))
            .ok_or_else(|| Error::NotPdf {
                path: path.to_string(),
            })?;
        let pdf_path = match find_own_path(source, path, &self.home_rule).await {
            Some(own_path) => own_path,
            None => write_pdf_copy(&self.folder, first_chunk, &mut stream).await?,
        };
        drop(stream);
        let (folder, page) = (
            self.folder.clone(),
            build_pdf_page(path.name().unwrap_or_default(), &pdf_path),
        );
        let page_path = tokio::task::spawn_blocking(move || {
            op_write_copy(&folder, &page).map_err(|source| Error::Write {
                path: folder,
                source,
            })
        })
        .await??;
        self.opener.open(&page_path).await?;
        tracing::info!(path = %pdf_path.display(), "browser_pdf_opened");
        Ok(pdf_path)
    }

    /// - Deletes Folio's own copies that are older than 1 day
    /// - Every other file of the folder stays, and a copy that cannot be deleted is logged
    ///
    /// # Returns
    /// - the count of copies deleted, which is `0` when the folder is not there
    ///
    /// # Errors
    /// - `Error::Stopped` when the runtime ends first
    ///
    /// # Example
    /// - Input: a folder with one old copy, one new copy, and `notes.html`
    /// - Output: `Ok(1)`
    pub async fn delete_old_copies(&self) -> Result<usize, Error> {
        let folder = self.folder.clone();
        let deleted_count =
            tokio::task::spawn_blocking(move || doc_delete_in(&folder, SystemTime::now())).await?;
        Ok(deleted_count)
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether a file name is one that Folio gives a copy, of a page or of a PDF
///
/// # Arguments
/// - `name`: the file name
///
/// # Returns
/// - whether it has a prefix, 16 letters and digits, and the suffix that goes with the prefix
///
/// # Example
/// - Input: `folio-page-notes.html`
/// - Output: `false`
fn is_copy_name(name: &str) -> bool {
    [(PAGE_PREFIX, PAGE_SUFFIX), (PDF_PREFIX, PDF_SUFFIX)]
        .iter()
        .any(|(prefix, suffix)| {
            name.strip_prefix(prefix)
                .and_then(|rest| rest.strip_suffix(suffix))
                .is_some_and(|random| {
                    random.len() == RANDOM_COUNT
                        && random.bytes().all(|byte| byte.is_ascii_alphanumeric())
                })
        })
}

/// - Makes the folder of the copies for the operator alone
/// - The folders above it keep the usual mode, since one of them may be the downloads folder
///
/// # Arguments
/// - `folder`: the folder of the copies
///
/// # Errors
/// - the error of the operating system
///
/// # Example
/// - Input: `/tmp/t1/copies`
/// - Output: the folder, with the mode `0o700`
pub(crate) fn make_copy_folder(folder: &Path) -> io::Result<()> {
    if let Some(parent) = folder.parent() {
        fs::create_dir_all(parent)?;
    }
    DirBuilder::new().recursive(true).mode(0o700).create(folder)
}

//////////////////////////////////////////////////////////////////////
// OPEN PAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes the page to a new file that only the operator can read
/// - A write that fails leaves no file
///
/// # Arguments
/// - `folder`: the folder of the copies, made here when it is missing
/// - `page`: the whole page
///
/// # Returns
/// - the path of the file
///
/// # Errors
/// - the error of the operating system
///
/// # Example
/// - Input: `/tmp/t1` and a page
/// - Output: `/tmp/t1/folio-page-Ab3….html`
pub(crate) fn op_write_copy(folder: &Path, page: &str) -> io::Result<PathBuf> {
    make_copy_folder(folder)?;
    let mut file = tempfile::Builder::new()
        .prefix(PAGE_PREFIX)
        .suffix(PAGE_SUFFIX)
        .rand_bytes(RANDOM_COUNT)
        .tempfile_in(folder)?;
    file.write_all(page.as_bytes())?;
    let (_, path) = file.keep()?;
    Ok(path)
}

//////////////////////////////////////////////////////////////////////
// DELETE OLD COPIES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Deletes each copy of the folder that is older than 1 day, and follows no link
///
/// # Arguments
/// - `folder`: the folder of the copies
/// - `now`: the time the age is counted from
///
/// # Returns
/// - the count of copies deleted
///
/// # Example
/// - Input: a folder that is not there
/// - Output: `0`
fn doc_delete_in(folder: &Path, now: SystemTime) -> usize {
    let entry_iter = match fs::read_dir(folder) {
        Ok(entry_iter) => Some(entry_iter),
        Err(err) => {
            // No folder yet means no copy yet
            if err.kind() != io::ErrorKind::NotFound {
                tracing::warn!(path = %folder.display(), error = %err, "copy_folder_unreadable");
            }
            None
        }
    };
    entry_iter
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_str().is_some_and(is_copy_name))
        .filter(|entry| {
            // `metadata` of an entry describes a link itself, and a future time keeps the file
            entry.metadata().is_ok_and(|metadata| {
                metadata.is_file()
                    && metadata.modified().is_ok_and(|modified| {
                        now.duration_since(modified)
                            .is_ok_and(|age| age > MAX_COPY_AGE)
                    })
            })
        })
        .filter(|entry| {
            fs::remove_file(entry.path())
                .inspect_err(|err| {
                    tracing::warn!(path = %entry.path().display(), error = %err, "copy_not_deleted");
                })
                .is_ok()
        })
        .count()
}
