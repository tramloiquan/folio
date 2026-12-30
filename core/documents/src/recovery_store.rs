//! recovery_store.rs — the recovery copies on this computer
//! - A copy is one line of JSON, then the edit, then the texts of a direct write that is not proven yet
//! - The JSON comes first, so a copy that was cut short still names its file

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeSet,
    fs::{self, DirBuilder, File},
    io::{self, BufRead, BufReader, ErrorKind, Read, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use folder_source::{EntryPath, Stamp};

use crate::{Error, text_format::LineEnding};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Process variable that moves the data folder, so a test never touches the operator's copies
pub const DATA_FOLDER_VAR: &str = "FOLIO_DATA_DIR";

/// Folder of Folio inside the operating system's data folder
const APP_FOLDER_NAME: &str = "folio";

/// Folder of the copies inside the data folder
const COPY_FOLDER_NAME: &str = "recovery";

/// Ends the name of a copy that waits
const COPY_SUFFIX: &str = ".edit";

/// Ends the name of a damaged copy, so it is reported only once
const DAMAGED_SUFFIX: &str = ".damaged";

/// Starts the name of a copy that is being written, which a crash can leave behind
const TEMP_PREFIX: &str = ".new-";

/// Format of a copy; a later format raises it
const FORMAT_VERSION: u32 = 1;

/// Room for the longest path; a longer first line is damage
const MAX_HEADER_BYTE_COUNT: u64 = 64 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The size and digest of a content, which stand for it in a comparison
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct TextMark {
    pub(crate) byte_count: u64,
    digest: [u8; 32],
}

impl TextMark {
    /// - Measures a content, so it can be recognized without keeping it
    ///
    /// # Arguments
    /// - `content`: the bytes of a file
    ///
    /// # Returns
    /// - the size and the SHA-256 digest
    ///
    /// # Example
    /// - Input: the bytes `hi`
    /// - Output: `byte_count: 2` and the digest of `hi`
    pub(crate) fn of(content: &[u8]) -> Self {
        Self {
            byte_count: u64::try_from(content.len()).unwrap_or(u64::MAX),
            digest: Sha256::digest(content).into(),
        }
    }
}

/// The version of a file that an edit started from
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct BaseText {
    pub(crate) stamp: Stamp,
    pub(crate) mark: TextMark,
}

/// Which folder a copy belongs to: its server, or none for this computer, and its full path
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FolderId {
    pub(crate) host: Option<String>,
    pub(crate) root: String,
}

/// A direct write that started and is not proven yet
#[derive(Debug, Clone)]
pub(crate) struct HalfWrite {
    /// What the file held when this write started
    pub(crate) old_content: Arc<Vec<u8>>,
    pub(crate) new_content: Arc<Vec<u8>>,
    /// The last whole text of the file, which a second failed write leaves as it was
    pub(crate) whole_content: Arc<Vec<u8>>,
}

impl HalfWrite {
    /// - Tells whether Folio's own write explains what a file holds
    /// - A write goes from the first byte to the last, so a cut leaves new text, then old text
    ///
    /// # Arguments
    /// - `content`: what the file holds
    ///
    /// # Returns
    /// - whether it is the start of the new text followed by the rest of the old one
    ///
    /// # Example
    /// - Input: `NEWer text`, for the new text `NEW TEXT` written over `older text`
    /// - Output: `true`
    pub(crate) fn explains(&self, content: &[u8]) -> bool {
        let new_count = content
            .iter()
            .zip(self.new_content.iter())
            .take_while(|(present, new)| present == new)
            .count();
        let old_rest = self.old_content.get(new_count..).unwrap_or_default();
        content.get(new_count..) == Some(old_rest)
    }
}

/// The texts of a direct write inside a copy; one that repeats an earlier text is left out
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct HalfWriteMarks {
    old_mark: TextMark,
    /// Missing when it is the edit itself
    new_mark: Option<TextMark>,
    /// Missing when it is the old text
    whole_mark: Option<TextMark>,
}

/// An edit that has not reached its file, as a copy holds it
#[derive(Debug, Clone)]
pub(crate) struct WaitingEdit {
    pub(crate) folder: FolderId,
    pub(crate) path: EntryPath,
    pub(crate) line_ending: LineEnding,
    /// Missing when the version that the edit grew from is no longer known
    pub(crate) base: Option<BaseText>,
    pub(crate) mark: TextMark,
    pub(crate) content: Arc<Vec<u8>>,
    pub(crate) half_write: Option<HalfWrite>,
    /// The text of a remote save whose answer was lost, which the file may hold by now
    pub(crate) unanswered: Option<TextMark>,
}

/// The first line of a copy
#[derive(Debug, Serialize, Deserialize)]
struct CopyHeader {
    version: u32,
    folder: FolderId,
    path: String,
    line_ending: LineEnding,
    base: Option<BaseText>,
    mark: TextMark,
    half_write: Option<HalfWriteMarks>,
    /// Missing in a copy of the first release, which reads as no lost answer
    unanswered: Option<TextMark>,
}

/// The one field read before the rest, to tell which format a copy has
#[derive(Debug, Deserialize)]
struct HeaderVersion {
    version: u32,
}

/// A copy that cannot be brought back; the path of its file is missing when the copy does not tell it
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnreadableCopy {
    pub path: Option<String>,
    pub copy_path: PathBuf,
}

/// What a folder's copies hold
#[derive(Debug, Default)]
pub(crate) struct FoundCopies {
    pub(crate) waiting_list: Vec<(CopySlot, WaitingEdit)>,
    pub(crate) unreadable_list: Vec<UnreadableCopy>,
}

impl FoundCopies {
    /// - Stands for copies that cannot even be listed
    ///
    /// # Arguments
    /// - `store`: the store whose folder failed
    ///
    /// # Returns
    /// - no edit, and the folder as the one unreadable copy
    ///
    /// # Example
    /// - Input: a store in `/tmp/t1`
    /// - Output: an unreadable copy at `/tmp/t1`, with no path
    pub(crate) fn unlisted(store: &RecoveryStore) -> Self {
        Self {
            waiting_list: Vec::new(),
            unreadable_list: vec![UnreadableCopy {
                path: None,
                copy_path: store.folder.path.clone(),
            }],
        }
    }
}

/// What reading one copy gave
#[derive(Debug)]
enum CopyState {
    Waiting(Box<WaitingEdit>),
    OtherFolder,
    /// The path is there when the first line could still be read
    Damaged(Option<String>),
    NewerVersion,
}

/// The folder of the copies, and the names in use by an open window
#[derive(Debug)]
struct CopyFolder {
    path: PathBuf,
    used_name_set: Mutex<BTreeSet<String>>,
}

impl CopyFolder {
    /// - Locks the names in use, which also keeps a write and a search apart
    ///
    /// # Returns
    /// - the names, until the guard is dropped
    ///
    /// # Example
    /// - Input: a store with one waiting edit
    /// - Output: a set with one name
    fn lock(&self) -> MutexGuard<'_, BTreeSet<String>> {
        // Each change of the set is one call, so a panic elsewhere leaves it whole
        self.used_name_set
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

//////////////////////////////////////////////////////////////////////
// RECOVERY STORE MANAGER
//////////////////////////////////////////////////////////////////////

/// The recovery copies of every window; a clone is cheap and means the same store
#[derive(Debug, Clone)]
pub struct RecoveryStore {
    folder: Arc<CopyFolder>,
}

impl RecoveryStore {
    /// - Uses the given folder
    /// - Touches no disk, and the folder is made at the first copy
    ///
    /// # Arguments
    /// - `folder`: the folder that holds, or will hold, the copies
    ///
    /// # Returns
    /// - the store
    ///
    /// # Example
    /// - Input: `new(Path::new("/tmp/t1"))`
    /// - Output: a store whose copies are in `/tmp/t1`
    pub fn new(folder: &Path) -> Self {
        Self {
            folder: Arc::new(CopyFolder {
                path: folder.to_owned(),
                used_name_set: Mutex::default(),
            }),
        }
    }

    /// - Uses `recovery` in the data folder named by `FOLIO_DATA_DIR`
    /// - When that is unset or empty, uses `folio/recovery` in the operating system's data folder
    ///
    /// # Returns
    /// - the store the program runs with
    ///
    /// # Errors
    /// - `Error::NoDataFolder` when the operating system names no data folder
    ///
    /// # Example
    /// - Input: `open_default()` on Ubuntu with the variable unset
    /// - Output: a store in `~/.local/share/folio/recovery`
    pub fn open_default() -> Result<Self, Error> {
        Ok(Self::new(&data_folder()?.join(COPY_FOLDER_NAME)))
    }

    /// - Reserves a new name for the copies of one file
    /// - The name says nothing about the file, which may come from a hostile server
    ///
    /// # Returns
    /// - the place of the copy, with nothing written yet
    ///
    /// # Example
    /// - Input: `new_slot()`
    /// - Output: a slot named such as `1798012800123456789-4242-0.edit`
    pub(crate) fn new_slot(&self) -> CopySlot {
        let mut used_name_set = self.folder.lock();
        let nanosecond_count = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let stem = format!("{nanosecond_count}-{}", process::id());
        let name = (0_u32..)
            .map(|number| format!("{stem}-{number}{COPY_SUFFIX}"))
            .find(|name| !used_name_set.contains(name))
            .unwrap_or_default();
        used_name_set.insert(name.clone());
        CopySlot {
            folder: Arc::clone(&self.folder),
            name,
        }
    }

    /// - Finds the waiting edits of a folder that no open window uses, the newest one for each file
    /// - Sets damaged copies aside, and deletes what a crash left half written
    ///
    /// # Arguments
    /// - `folder`: the folder that was opened
    ///
    /// # Returns
    /// - the edits, each with the slot that now holds its copy, and the copies that cannot be read
    ///
    /// # Errors
    /// - `Error::Recovery` when the folder of the copies is there and cannot be listed
    ///
    /// # Example
    /// - Input: `/srv/site`, with one good copy and one that was cut short
    /// - Output: one waiting edit, and one unreadable copy with its path
    pub(crate) fn take_waiting(&self, folder: &FolderId) -> Result<FoundCopies, Error> {
        let mut used_name_set = self.folder.lock();
        let list_error = copy_error("find", &self.folder.path);
        let item_list = match fs::read_dir(&self.folder.path) {
            Ok(item_iter) => item_iter.collect::<io::Result<Vec<_>>>(),
            // No copy was ever needed
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err),
        }
        .map_err(list_error)?;
        let mut copy_list = Vec::new();
        for item in item_list {
            let name = item.file_name().to_string_lossy().into_owned();
            if name.starts_with(TEMP_PREFIX) {
                if let Err(err) = fs::remove_file(item.path()) {
                    tracing::warn!(path = %item.path().display(), error = %err, "leftover_not_deleted");
                }
            } else if name.ends_with(COPY_SUFFIX) && !used_name_set.contains(&name) {
                let modified = item
                    .metadata()
                    .and_then(|metadata| metadata.modified())
                    .unwrap_or(UNIX_EPOCH);
                copy_list.push((modified, name));
            }
        }
        copy_list.sort_by(|a, b| b.cmp(a));
        let mut found = FoundCopies::default();
        for (_, name) in copy_list {
            let copy_path = self.folder.path.join(&name);
            let unreadable_path = match self.read_copy(&copy_path, folder) {
                Ok(CopyState::Waiting(edit)) => {
                    let is_older = found
                        .waiting_list
                        .iter()
                        .any(|(_, newer)| newer.path == edit.path);
                    if is_older {
                        tracing::warn!(copy = %copy_path.display(), "older_copy_left");
                    } else {
                        used_name_set.insert(name.clone());
                        let slot = CopySlot {
                            folder: Arc::clone(&self.folder),
                            name,
                        };
                        found.waiting_list.push((slot, *edit));
                    }
                    None
                }
                Ok(CopyState::OtherFolder) => None,
                Ok(CopyState::Damaged(path)) => {
                    let aside_path = self.folder.path.join(format!("{name}{DAMAGED_SUFFIX}"));
                    match fs::rename(&copy_path, &aside_path) {
                        Ok(()) => Some((path, aside_path)),
                        Err(err) => {
                            tracing::warn!(copy = %copy_path.display(), error = %err, "damaged_copy_not_set_aside");
                            Some((path, copy_path))
                        }
                    }
                }
                Ok(CopyState::NewerVersion) => Some((None, copy_path)),
                Err(err) => {
                    tracing::warn!(copy = %copy_path.display(), error = %err, "copy_not_read");
                    Some((None, copy_path))
                }
            };
            if let Some((path, copy_path)) = unreadable_path {
                tracing::warn!(path = ?path, copy = %copy_path.display(), "copy_unusable");
                found
                    .unreadable_list
                    .push(UnreadableCopy { path, copy_path });
            }
        }
        Ok(found)
    }

    /// - Reads one copy and checks that it is whole
    /// - Stops after the first line when the copy belongs to another folder
    ///
    /// # Arguments
    /// - `copy_path`: the copy
    /// - `folder`: the folder whose copies are wanted
    ///
    /// # Returns
    /// - the edit, or why there is none
    ///
    /// # Errors
    /// - the operating system error when the copy cannot be read
    ///
    /// # Example
    /// - Input: a copy of `a.md` that lost its last 10 bytes
    /// - Output: `CopyState::Damaged(Some("a.md"))`
    fn read_copy(&self, copy_path: &Path, folder: &FolderId) -> io::Result<CopyState> {
        let mut reader = BufReader::new(File::open(copy_path)?);
        let mut line = Vec::new();
        reader
            .by_ref()
            .take(MAX_HEADER_BYTE_COUNT)
            .read_until(b'\n', &mut line)?;
        // The version decides first, since a newer format may not fit today's fields
        let version = serde_json::from_slice::<HeaderVersion>(&line)
            .ok()
            .map(|header| header.version);
        let header = serde_json::from_slice::<CopyHeader>(&line).ok();
        Ok(match (version, header) {
            (Some(version), _) if version > FORMAT_VERSION => CopyState::NewerVersion,
            (_, Some(header)) if header.folder != *folder => CopyState::OtherFolder,
            (_, Some(header)) => {
                let mut body = Vec::new();
                reader.read_to_end(&mut body)?;
                match (EntryPath::parse(&header.path), split_body(&body, &header)) {
                    (Ok(path), Some((content, half_write))) => {
                        CopyState::Waiting(Box::new(WaitingEdit {
                            folder: header.folder,
                            path,
                            line_ending: header.line_ending,
                            base: header.base,
                            mark: header.mark,
                            content,
                            half_write,
                            unanswered: header.unanswered,
                        }))
                    }
                    _ => CopyState::Damaged(Some(header.path)),
                }
            }
            _ => CopyState::Damaged(None),
        })
    }
}

//////////////////////////////////////////////////////////////////////
// COPY SLOT MANAGER
//////////////////////////////////////////////////////////////////////

/// The place of one file's copy; dropping it leaves the copy for the next opening of the folder
#[derive(Debug)]
pub(crate) struct CopySlot {
    folder: Arc<CopyFolder>,
    name: String,
}

impl CopySlot {
    /// - Writes the edit beside the copy before it, then renames it over that one
    /// - The folder and the copy are readable by the operator's account only
    ///
    /// # Arguments
    /// - `edit`: the whole edit
    ///
    /// # Errors
    /// - `Error::Recovery` when any step fails, which leaves the copy before it as it was
    ///
    /// # Example
    /// - Input: an edit of `a.md`
    /// - Output: a file such as `1798012800123456789-4242-0.edit` with mode `600`
    pub(crate) fn write(&self, edit: &WaitingEdit) -> Result<(), Error> {
        let _guard = self.folder.lock();
        let copy_path = self.folder.path.join(&self.name);
        let write_error = copy_error("write", &copy_path);
        let mut part_list = vec![Arc::clone(&edit.content)];
        let half_write = edit.half_write.as_ref().map(|half| {
            let mut add_part = |part: &Arc<Vec<u8>>| {
                part_list.push(Arc::clone(part));
                TextMark::of(part)
            };
            HalfWriteMarks {
                old_mark: add_part(&half.old_content),
                new_mark: (half.new_content != edit.content).then(|| add_part(&half.new_content)),
                whole_mark: (half.whole_content != half.old_content)
                    .then(|| add_part(&half.whole_content)),
            }
        });
        let mut header = serde_json::to_vec(&CopyHeader {
            version: FORMAT_VERSION,
            folder: edit.folder.clone(),
            path: edit.path.to_string(),
            line_ending: edit.line_ending,
            base: edit.base,
            mark: edit.mark,
            half_write,
            unanswered: edit.unanswered,
        })
        .map_err(|err| write_error(err.into()))?;
        header.push(b'\n');
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.folder.path)
            .map_err(&write_error)?;
        let mut new_copy = tempfile::Builder::new()
            .prefix(TEMP_PREFIX)
            .tempfile_in(&self.folder.path)
            .map_err(&write_error)?;
        new_copy.write_all(&header).map_err(&write_error)?;
        for part in &part_list {
            new_copy.write_all(part).map_err(&write_error)?;
        }
        new_copy.as_file().sync_all().map_err(&write_error)?;
        new_copy
            .persist(&copy_path)
            .map_err(|err| write_error(err.error))?;
        // A direct write may follow at once, so the new name must survive a power cut too
        File::open(&self.folder.path)
            .and_then(|folder| folder.sync_all())
            .map_err(&write_error)
    }

    /// - Deletes the copy, if one was written
    ///
    /// # Errors
    /// - `Error::Recovery` when the copy is there and cannot be deleted
    ///
    /// # Example
    /// - Input: a slot with no copy
    /// - Output: `Ok(())`
    pub(crate) fn delete(&self) -> Result<(), Error> {
        let copy_path = self.folder.path.join(&self.name);
        match fs::remove_file(&copy_path) {
            Err(err) if err.kind() != ErrorKind::NotFound => {
                Err(copy_error("delete", &copy_path)(err))
            }
            _ => Ok(()),
        }
    }
}

impl Drop for CopySlot {
    /// - Gives the name back, so the next opening of the folder finds the copy
    ///
    /// # Example
    /// - Input: a window that closes while an edit waits
    /// - Output: the copy stays on the disk, and no window uses it
    fn drop(&mut self) {
        self.folder.lock().remove(&self.name);
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the folder that holds what Folio must not lose: the one `FOLIO_DATA_DIR` names
/// - When that is unset or empty, gives `folio` in the operating system's data folder
/// - Touches no disk, so the folder may not exist yet
///
/// # Returns
/// - the full path of the folder
///
/// # Errors
/// - `Error::NoDataFolder` when the operating system names no data folder
///
/// # Example
/// - Input: `data_folder()` on Ubuntu with the variable unset
/// - Output: `~/.local/share/folio`
pub fn data_folder() -> Result<PathBuf, Error> {
    let named_folder = std::env::var_os(DATA_FOLDER_VAR).filter(|value| !value.is_empty());
    match named_folder {
        Some(value) => Ok(PathBuf::from(value)),
        None => dirs::data_dir()
            .map(|folder| folder.join(APP_FOLDER_NAME))
            .ok_or(Error::NoDataFolder),
    }
}

/// - Names the step and the file of a failure
///
/// # Arguments
/// - `action`: the verb of the message, such as `write`
/// - `path`: the copy, or the folder of the copies
///
/// # Returns
/// - a function that wraps an operating system error
///
/// # Example
/// - Input: `write` and a copy, then "No space left on device"
/// - Output: `Error::Recovery` with both inside
fn copy_error(action: &'static str, path: &Path) -> impl Fn(io::Error) -> Error {
    let path = path.to_owned();
    move |source| Error::Recovery {
        action,
        path: path.clone(),
        source,
    }
}

/// - Splits what follows the first line of a copy into its texts, and checks each one
///
/// # Arguments
/// - `body`: the bytes after the first line
/// - `header`: the first line, with the size and digest of each text
///
/// # Returns
/// - the edit and its direct write, or `None` when a text is damaged or bytes are left over
///
/// # Example
/// - Input: `newold`, for an edit of 3 bytes and an old text of 3 bytes
/// - Output: the edit `new`, and a direct write over `old`
fn split_body(body: &[u8], header: &CopyHeader) -> Option<(Arc<Vec<u8>>, Option<HalfWrite>)> {
    let mut rest = body;
    let mut take_part = |mark: TextMark| {
        let (part, after) = rest.split_at_checked(usize::try_from(mark.byte_count).ok()?)?;
        rest = after;
        (TextMark::of(part) == mark).then(|| Arc::new(part.to_vec()))
    };
    let content = take_part(header.mark)?;
    let half_write = match header.half_write {
        Some(marks) => {
            let old_content = take_part(marks.old_mark)?;
            Some(HalfWrite {
                new_content: match marks.new_mark {
                    Some(mark) => take_part(mark)?,
                    None => Arc::clone(&content),
                },
                whole_content: match marks.whole_mark {
                    Some(mark) => take_part(mark)?,
                    None => Arc::clone(&old_content),
                },
                old_content,
            })
        }
        None => None,
    };
    rest.is_empty().then_some((content, half_write))
}
