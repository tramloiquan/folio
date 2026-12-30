//! local_folder.rs — lists and reads files on this computer
//! - Every function blocks, and `folder_source.rs` runs it away from the async threads
//! - Every file in the folder is untrusted, so each list and read has a limit

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, File, FileType, Metadata},
    io::{ErrorKind, Read},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use rustix::fs::{Mode, OFlags};
use serde::{Deserialize, Serialize};

use crate::{
    EntryPath, Error,
    image_type::{ImageType, detect_image_type},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// A longer list would stall the tree, and nobody finds a file in it by eye
pub const MAX_ENTRY_COUNT: usize = 10_000;

/// Covers a large photo, and keeps a page of images under the memory target
pub const MAX_IMAGE_BYTE_COUNT: u64 = 20 * 1024 * 1024;

/// Process variable that sends deleted items into a folder, for tests and trial runs
pub const TRASH_FOLDER_VAR: &str = "FOLIO_TRASH_DIR";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What an entry is; a link counts as what it leads to
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    Folder,
    File,
    /// A device, a pipe, a socket, or a link that leads nowhere
    Other,
}

/// One name in a folder
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub kind: EntryKind,
    pub is_link: bool,
}

/// The entries of one folder, sorted by the bytes of their names
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderListing {
    pub entry_list: Vec<Entry>,
    /// Names left out because they are unsafe or not UTF-8
    pub skipped_count: usize,
    /// Whether the folder holds more than `MAX_ENTRY_COUNT` names
    pub is_cut: bool,
}

/// What tells whether a file changed: its size, the time of its last change, and its file number
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stamp {
    pub byte_count: u64,
    pub modified_sec: i64,
    pub modified_nanosec: i64,
    pub file_number: u64,
}

impl From<&Metadata> for Stamp {
    /// - Takes the stamp out of what the operating system says about a file
    ///
    /// # Arguments
    /// - `metadata`: the metadata of the file, not of a link to it
    ///
    /// # Returns
    /// - the stamp, which a rename does not change
    ///
    /// # Example
    /// - Input: the metadata of a file holding `hi`
    /// - Output: a stamp with `byte_count: 2`
    fn from(metadata: &Metadata) -> Self {
        Self {
            byte_count: metadata.len(),
            modified_sec: metadata.mtime(),
            modified_nanosec: metadata.mtime_nsec(),
            file_number: metadata.ino(),
        }
    }
}

/// A whole file and its stamp from before the first byte was read
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileContent {
    pub content: Vec<u8>,
    pub stamp: Stamp,
}

/// A picture and the kind its content shows
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    pub image_type: ImageType,
    pub content: Vec<u8>,
}

//////////////////////////////////////////////////////////////////////
// LOCAL FOLDER MANAGER
//////////////////////////////////////////////////////////////////////

/// A folder of this computer, held by its real path
#[derive(Debug)]
pub(crate) struct LocalFolder {
    root: PathBuf,
    root_text: String,
    trash_folder: Option<PathBuf>,
}

impl LocalFolder {
    /// - Resolves the links of the path, and checks that it is a folder that can be listed
    ///
    /// # Arguments
    /// - `path`: the folder the operator picked
    ///
    /// # Returns
    /// - the folder
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFolder`, `Error::NoPermission`, or `Error::Io`
    /// - `Error::BadPath` when the real path is not UTF-8
    ///
    /// # Example
    /// - Input: a link to `/srv/site`
    /// - Output: the folder `/srv/site`
    pub(crate) fn open(path: &Path) -> Result<Self, Error> {
        let open_error = |err| Error::from_io("open", path.display(), err);
        let root = fs::canonicalize(path).map_err(open_error)?;
        fs::read_dir(&root).map_err(open_error)?;
        let root_text = root
            .to_str()
            .ok_or_else(|| Error::BadPath {
                path: path.display().to_string(),
            })?
            .to_owned();
        let trash_folder = std::env::var_os(TRASH_FOLDER_VAR)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        Ok(Self {
            root,
            root_text,
            trash_folder,
        })
    }

    /// - Makes the same folder with another place for deleted items
    ///
    /// # Arguments
    /// - `folder`: the folder that takes a deleted item in place of the system trash
    ///
    /// # Returns
    /// - the folder, which differs only in that place
    ///
    /// # Example
    /// - Input: a folder `/srv/site` and `/tmp/trash`
    /// - Output: the folder `/srv/site`, whose deleted items go to `/tmp/trash`
    pub(crate) fn with_trash_folder(&self, folder: &Path) -> Self {
        Self {
            root: self.root.clone(),
            root_text: self.root_text.clone(),
            trash_folder: Some(folder.to_owned()),
        }
    }

    /// - Gives the folder that takes deleted items in place of the system trash
    ///
    /// # Returns
    /// - the folder, or `None` when the system trash takes them
    ///
    /// # Example
    /// - Input: a folder opened with `FOLIO_TRASH_DIR` unset
    /// - Output: `None`
    pub(crate) fn trash_folder(&self) -> Option<&Path> {
        self.trash_folder.as_deref()
    }

    /// - Gives the real path as text
    ///
    /// # Returns
    /// - the path
    ///
    /// # Example
    /// - Input: the folder `/srv/site`
    /// - Output: `/srv/site`
    pub(crate) fn root_path(&self) -> &str {
        &self.root_text
    }

    /// - Gives the path of an entry on this computer, with links left as they are
    ///
    /// # Arguments
    /// - `path`: the entry
    ///
    /// # Returns
    /// - the full path
    ///
    /// # Example
    /// - Input: `a.md` in the folder `/srv/site`
    /// - Output: `/srv/site/a.md`
    pub(crate) fn full_path(&self, path: &EntryPath) -> PathBuf {
        self.root.join(path.as_str())
    }

    /// - Lists one folder, sorted by name, and marks symbolic links
    ///
    /// # Arguments
    /// - `path`: the folder
    ///
    /// # Returns
    /// - the listing, of at most `MAX_ENTRY_COUNT` names
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFolder`, `Error::NoPermission`, or `Error::Io`
    ///
    /// # Example
    /// - Input: a folder with `b.md` and a link `a` to a folder
    /// - Output: `a` as a folder with `is_link: true`, then `b.md`
    pub(crate) fn list(&self, path: &EntryPath) -> Result<FolderListing, Error> {
        let list_error = |err| Error::from_io("list", path, err);
        let mut listing = FolderListing {
            entry_list: Vec::new(),
            skipped_count: 0,
            is_cut: false,
        };
        for item in fs::read_dir(self.full_path(path)).map_err(list_error)? {
            if listing.entry_list.len() + listing.skipped_count == MAX_ENTRY_COUNT {
                listing.is_cut = true;
                break;
            }
            let item = item.map_err(list_error)?;
            let safe_name = item
                .file_name()
                .into_string()
                .ok()
                .filter(|name| path.join(name).is_ok());
            match (safe_name, item.file_type()) {
                (None, _) => listing.skipped_count += 1,
                // The entry was deleted while the folder was read
                (_, Err(err)) if err.kind() == ErrorKind::NotFound => {}
                (_, Err(err)) => Err(list_error(err))?,
                (Some(name), Ok(file_type)) => {
                    let is_link = file_type.is_symlink();
                    // A link that leads nowhere has no target type
                    let target_type = if is_link {
                        fs::metadata(item.path()).ok().map(|meta| meta.file_type())
                    } else {
                        Some(file_type)
                    };
                    listing.entry_list.push(Entry {
                        name,
                        kind: kind_of(target_type),
                        is_link,
                    });
                }
            }
        }
        listing.entry_list.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(listing)
    }

    /// - Reads a whole file up to the limit, through a link if there is one
    ///
    /// # Arguments
    /// - `path`: the file
    /// - `max_byte_count`: the largest size to read
    ///
    /// # Returns
    /// - the bytes and the stamp from before the read
    ///
    /// # Errors
    /// - the errors of `read_up_to`
    ///
    /// # Example
    /// - Input: `a.md` holding `hi`, with a limit of `1`
    /// - Output: `Error::TooLarge` with `byte_count: 2`
    pub(crate) fn read_file(
        &self,
        path: &EntryPath,
        max_byte_count: u64,
    ) -> Result<FileContent, Error> {
        read_up_to(path, &self.full_path(path), max_byte_count)
    }

    /// - Reads a picture, for a Markdown file that may be hostile
    /// - Resolves links first, then refuses a place outside the folder and a file that is no picture
    ///
    /// # Arguments
    /// - `path`: the picture
    ///
    /// # Returns
    /// - the kind of picture and its bytes
    ///
    /// # Errors
    /// - `Error::OutsideFolder` or `Error::NotAnImage`, and the errors of `read_up_to`
    ///
    /// # Example
    /// - Input: `a.png`, a link to `~/.ssh/id_ed25519`
    /// - Output: `Error::OutsideFolder`
    pub(crate) fn read_image(&self, path: &EntryPath) -> Result<Image, Error> {
        let real_path = fs::canonicalize(self.full_path(path))
            .map_err(|err| Error::from_io("read", path, err))?;
        if real_path.starts_with(&self.root) {
            let content = read_up_to(path, &real_path, MAX_IMAGE_BYTE_COUNT)?.content;
            let image_type = detect_image_type(&content).ok_or_else(|| Error::NotAnImage {
                path: path.to_string(),
            })?;
            Ok(Image {
                image_type,
                content,
            })
        } else {
            Err(Error::OutsideFolder {
                path: path.to_string(),
            })
        }
    }

    /// - Gives the present stamp of a file, through a link if there is one
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the stamp, or `None` when no file is there
    ///
    /// # Errors
    /// - `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
    ///
    /// # Example
    /// - Input: a name that does not exist
    /// - Output: `Ok(None)`
    pub(crate) fn stamp(&self, path: &EntryPath) -> Result<Option<Stamp>, Error> {
        match fs::metadata(self.full_path(path)) {
            Ok(metadata) if metadata.is_file() => Ok(Some(Stamp::from(&metadata))),
            Ok(_) => Err(Error::NotAFile {
                path: path.to_string(),
            }),
            // A parent that is now a file means the same: nothing is at this path
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                Ok(None)
            }
            Err(err) => Err(Error::from_io("check", path, err)),
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the kind of an entry from the type of what it is, or of what its link leads to
///
/// # Arguments
/// - `target_type`: the type, or `None` for a link that leads nowhere
///
/// # Returns
/// - `Folder`, `File`, or `Other` for a device, a pipe, a socket, or no target
///
/// # Example
/// - Input: the type of a folder
/// - Output: `EntryKind::Folder`
pub(crate) fn kind_of(target_type: Option<FileType>) -> EntryKind {
    match target_type {
        Some(target) if target.is_dir() => EntryKind::Folder,
        Some(target) if target.is_file() => EntryKind::File,
        _ => EntryKind::Other,
    }
}

/// - Opens an ordinary file without waiting, so a pipe placed in the folder cannot hang a read
///
/// # Arguments
/// - `path`: the file, for messages
/// - `full_path`: where it is on this computer
///
/// # Returns
/// - the open file and its metadata, taken before the first byte is read
///
/// # Errors
/// - `Error::NotFound`, `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
///
/// # Example
/// - Input: a file holding `hi`
/// - Output: the open file, and metadata with a length of `2`
pub(crate) fn open_file(path: &EntryPath, full_path: &Path) -> Result<(File, Metadata), Error> {
    let read_error = |err| Error::from_io("read", path, err);
    let flags = OFlags::RDONLY | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let file: File = rustix::fs::open(full_path, flags, Mode::empty())
        .map_err(|err| read_error(err.into()))?
        .into();
    let metadata = file.metadata().map_err(read_error)?;
    if metadata.is_file() {
        Ok((file, metadata))
    } else {
        Err(Error::NotAFile {
            path: path.to_string(),
        })
    }
}

/// - Reads an ordinary file up to the limit
///
/// # Arguments
/// - `path`: the file, for messages
/// - `full_path`: where it is on this computer
/// - `max_byte_count`: the largest size to read
///
/// # Returns
/// - the bytes, and the stamp from before the first byte
///
/// # Errors
/// - `Error::TooLarge` when the file is, or grows, over the limit
/// - `Error::NotFound`, `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
///
/// # Example
/// - Input: a file holding `hi`, with a limit of `10`
/// - Output: the bytes `hi` and a stamp with `byte_count: 2`
fn read_up_to(
    path: &EntryPath,
    full_path: &Path,
    max_byte_count: u64,
) -> Result<FileContent, Error> {
    let (file, metadata) = open_file(path, full_path)?;
    let too_large = |byte_count| Error::TooLarge {
        path: path.to_string(),
        byte_count,
        max_byte_count,
    };
    if metadata.len() > max_byte_count {
        Err(too_large(metadata.len()))
    } else {
        // One byte past the limit shows a file that grew since its size was read
        let mut content =
            Vec::with_capacity(usize::try_from(metadata.len()).unwrap_or_default() + 1);
        let read_count = file
            .take(max_byte_count.saturating_add(1))
            .read_to_end(&mut content)
            .map_err(|err| Error::from_io("read", path, err))?;
        let byte_count = u64::try_from(read_count).unwrap_or(u64::MAX);
        if byte_count > max_byte_count {
            Err(too_large(byte_count))
        } else {
            Ok(FileContent {
                content,
                stamp: Stamp::from(&metadata),
            })
        }
    }
}
