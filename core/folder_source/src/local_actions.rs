//! local_actions.rs — creates, renames, deletes, and measures entries on this computer
//! - Every function blocks, and `folder_source.rs` runs it away from the async threads
//! - Nothing here replaces a file, and a link is only ever the link itself

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, OpenOptions},
    io::{self, ErrorKind},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

use rustix::{
    fs::{CWD, RenameFlags, renameat_with},
    io::Errno,
};
#[cfg(target_os = "macos")]
use trash::macos::{DeleteMethod, TrashContextExtMacos};
use walkdir::WalkDir;

use crate::{EntryPath, Error, MAX_MEASURE_COUNT, Measure, Removal, local_folder::kind_of};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Start of the name of the folder that holds one item in that folder
const TRASH_ITEM_PREFIX: &str = "folio-trash-";

/// The mode of any file the operator makes, which the mask of the process narrows
const NEW_FILE_MODE: u32 = 0o666;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Makes a new empty file that must not exist yet
/// - Never follows a link at its name, so a link that leads nowhere is a name that is taken
///
/// # Arguments
/// - `path`: the new file, for messages
/// - `full_path`: where it is on this computer
///
/// # Errors
/// - `Error::AlreadyExists` when anything is at the name
/// - `Error::NotFound` or `Error::NotAFolder` for the folder above, and `Error::NoPermission`
///
/// # Example
/// - Input: `notes.md` in a folder that has no such name
/// - Output: an empty file `notes.md`
pub(crate) fn create_file(path: &EntryPath, full_path: &Path) -> Result<(), Error> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(NEW_FILE_MODE)
        .open(full_path)
        .map(|_file| ())
        .map_err(|err| Error::from_io("create", path, err))
}

/// - Makes a new empty folder that must not exist yet
///
/// # Arguments
/// - `path`: the new folder, for messages
/// - `full_path`: where it is on this computer
///
/// # Errors
/// - `Error::AlreadyExists` when anything is at the name
/// - `Error::NotFound` or `Error::NotAFolder` for the folder above, and `Error::NoPermission`
///
/// # Example
/// - Input: `drafts` in a folder that has no such name
/// - Output: an empty folder `drafts`
pub(crate) fn create_folder(path: &EntryPath, full_path: &Path) -> Result<(), Error> {
    fs::create_dir(full_path).map_err(|err| Error::from_io("create", path, err))
}

//////////////////////////////////////////////////////////////////////
// RENAME ENTRY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether the two names are one file that differs in the case of its name only
/// - A disk that does not tell the cases apart finds the old file at the new name
///
/// # Arguments
/// - `from_full`: the old path
/// - `to_full`: the new path
///
/// # Returns
/// - whether both names lead to the same file and are the same word in different cases
///
/// # Errors
/// - the error of the operating system
///
/// # Example
/// - Input: `Notes.md` and `notes.md` on a disk that ignores case
/// - Output: `Ok(true)`
fn re_is_case_change(from_full: &Path, to_full: &Path) -> io::Result<bool> {
    let (from, to) = (
        fs::symlink_metadata(from_full)?,
        fs::symlink_metadata(to_full)?,
    );
    let lower_name = |path: &Path| {
        path.file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
    };
    Ok(from.dev() == to.dev()
        && from.ino() == to.ino()
        && lower_name(from_full) == lower_name(to_full))
}

/// - Renames, and fails when anything is at the new name
/// - A disk that does not know the flag for it gets a check of the new name first
///
/// # Arguments
/// - `from_full`: the old path
/// - `to_full`: the new path
///
/// # Errors
/// - an error of the kind `AlreadyExists` when the new name is taken
/// - any other error of the operating system
///
/// # Example
/// - Input: `a.md` and `b.md`, with no `b.md`
/// - Output: `Ok(())`, and the file is `b.md`
fn re_rename_new(from_full: &Path, to_full: &Path) -> io::Result<()> {
    match renameat_with(CWD, from_full, CWD, to_full, RenameFlags::NOREPLACE) {
        Err(err)
            if matches!(err, Errno::INVAL | Errno::NOSYS)
                || err == Errno::NOTSUP
                || err == Errno::OPNOTSUPP =>
        {
            match fs::symlink_metadata(to_full) {
                Ok(_) => Err(ErrorKind::AlreadyExists.into()),
                Err(check) if check.kind() == ErrorKind::NotFound => fs::rename(from_full, to_full),
                Err(check) => Err(check),
            }
        }
        outcome => outcome.map_err(io::Error::from),
    }
}

/// - Tells whether a name is still in the folder, by listing it
/// - A disk that ignores case answers a look at a path for either spelling, so only a list tells
///
/// # Arguments
/// - `full_path`: the path whose last name is looked for
///
/// # Returns
/// - whether the folder lists exactly that name
///
/// # Errors
/// - the error of the operating system
///
/// # Example
/// - Input: `/srv/Notes.md` after it was renamed to `notes.md`
/// - Output: `Ok(false)`
fn re_still_listed(full_path: &Path) -> io::Result<bool> {
    let (folder, name) = (full_path.parent(), full_path.file_name());
    match (folder, name) {
        (Some(folder), Some(name)) => {
            let mut is_listed = false;
            for item in fs::read_dir(folder)? {
                is_listed |= item?.file_name() == name;
            }
            Ok(is_listed)
        }
        _ => Ok(false),
    }
}

/// - Renames or moves an entry to a path where nothing is, and never replaces what is there
/// - A link is renamed as the link itself
///
/// # Arguments
/// - `from`: the entry, for messages
/// - `from_full`: where it is on this computer
/// - `to`: its new path, for messages
/// - `to_full`: where it goes on this computer
///
/// # Errors
/// - `Error::AlreadyExists` when anything is at the new path
/// - `Error::NotFound` when the entry or the new folder is gone, and `Error::NoPermission`
/// - `Error::Io` for a move to another disk
///
/// # Example
/// - Input: `a.md` and `b.md`, with no `b.md`
/// - Output: the file is `b.md`
pub(crate) fn rename_entry(
    from: &EntryPath,
    from_full: &Path,
    to: &EntryPath,
    to_full: &Path,
) -> Result<(), Error> {
    let outcome = match re_rename_new(from_full, to_full) {
        Err(err)
            if err.kind() == ErrorKind::AlreadyExists
                && re_is_case_change(from_full, to_full).unwrap_or(false) =>
        {
            fs::rename(from_full, to_full).and_then(|()| {
                // two hard links to one file make `rename` do nothing and report success
                if re_still_listed(from_full)? {
                    Err(ErrorKind::AlreadyExists.into())
                } else {
                    Ok(())
                }
            })
        }
        outcome => outcome,
    };
    outcome.map_err(|err| {
        let culprit = if err.kind() == ErrorKind::AlreadyExists {
            to
        } else {
            from
        };
        Error::from_io("rename", culprit, err)
    })
}

//////////////////////////////////////////////////////////////////////
// DELETE ENTRY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Moves the entry into a folder of its own inside the given trash folder
///
/// # Arguments
/// - `full_path`: the entry
/// - `trash_folder`: the folder that takes the item, made when it is missing
///
/// # Errors
/// - the error of the operating system
///
/// # Example
/// - Input: `/srv/a.md` and `/tmp/trash`
/// - Output: the file is `/tmp/trash/folio-trash-x7Kd02/a.md`
fn de_move_into(full_path: &Path, trash_folder: &Path) -> io::Result<()> {
    fs::create_dir_all(trash_folder)?;
    let item_folder = tempfile::Builder::new()
        .prefix(TRASH_ITEM_PREFIX)
        .tempdir_in(trash_folder)?
        .keep();
    let name = full_path
        .file_name()
        .ok_or_else(|| io::Error::from(ErrorKind::InvalidInput))?;
    fs::rename(full_path, item_folder.join(name))
}

/// - Moves the entry to the system trash
/// - On macOS it asks the file manager, so that no permission to control Finder is needed
///
/// # Arguments
/// - `full_path`: the entry; a link is moved as a link, since only the folder above is resolved
///
/// # Errors
/// - the error of the trash, such as a disk that has none
///
/// # Example
/// - Input: `/srv/a.md`
/// - Output: the file is in the trash of the operator
fn de_trash_by_system(full_path: &Path) -> Result<(), trash::Error> {
    #[cfg(target_os = "macos")]
    {
        let mut context = trash::TrashContext::default();
        context.set_delete_method(DeleteMethod::NsFileManager);
        context.delete(full_path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        trash::delete(full_path)
    }
}

/// - Moves an entry to the trash, and never deletes it for good
/// - A link goes as the link, and what it leads to stays
///
/// # Arguments
/// - `path`: the entry, for messages
/// - `full_path`: where it is on this computer
/// - `trash_folder`: a folder that takes the item in place of the system trash, for tests
///
/// # Returns
/// - `Removal::Trashed`
///
/// # Errors
/// - `Error::NotFound` when nothing is at the path, and `Error::NoPermission`
/// - `Error::Trash` when the system trash cannot take it, and then it stays
///
/// # Example
/// - Input: `old.md`
/// - Output: `Removal::Trashed`, and the operator finds the file in the trash
pub(crate) fn delete_entry(
    path: &EntryPath,
    full_path: &Path,
    trash_folder: Option<&Path>,
) -> Result<Removal, Error> {
    let delete_error = |err| Error::from_io("delete", path, err);
    // a link to nowhere has no target, but it is still an entry
    fs::symlink_metadata(full_path).map_err(delete_error)?;
    match trash_folder {
        Some(folder) => de_move_into(full_path, folder).map_err(delete_error)?,
        None => de_trash_by_system(full_path).map_err(|source| Error::Trash {
            path: path.to_string(),
            source,
        })?,
    }
    tracing::info!(path = %path, "entry_trashed");
    Ok(Removal::Trashed)
}

//////////////////////////////////////////////////////////////////////
// MEASURE ENTRY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Counts the items below a folder on foot, and never goes through a link
/// - A folder that cannot be read is passed over and logged, so the count is as far as it goes
///
/// # Arguments
/// - `full_path`: the folder
/// - `is_stopped`: set when the caller stopped waiting
///
/// # Returns
/// - the count, at most `MAX_MEASURE_COUNT`, and whether there were more
///
/// # Example
/// - Input: a folder with `a.md` and a folder `b` that holds `c.md`
/// - Output: `(3, false)`
fn me_count_below(full_path: &Path, is_stopped: &AtomicBool) -> (u64, bool) {
    let mut item_count = 0;
    let mut is_cut = false;
    let item_iter = WalkDir::new(full_path).follow_links(false).min_depth(1);
    for item in item_iter {
        if item_count == MAX_MEASURE_COUNT || is_stopped.load(Ordering::Relaxed) {
            is_cut = true;
            break;
        }
        match item {
            Ok(_) => item_count += 1,
            Err(err) => tracing::warn!(error = %err, "measure_folder_unreadable"),
        }
    }
    (item_count, is_cut)
}

/// - Says what the entry is, and how many items lie below it
/// - A link counts as one item with nothing below it
///
/// # Arguments
/// - `path`: the entry, for messages
/// - `full_path`: where it is on this computer
/// - `is_stopped`: set when the caller stopped waiting
///
/// # Returns
/// - the kind, whether it is a link, and the count of items below a folder
///
/// # Errors
/// - `Error::NotFound` when nothing is at the path, and `Error::NoPermission`
///
/// # Example
/// - Input: a folder `drafts` with 14 items in it
/// - Output: a folder with `item_count: 14`
pub(crate) fn measure_entry(
    path: &EntryPath,
    full_path: &Path,
    is_stopped: &AtomicBool,
) -> Result<Measure, Error> {
    let metadata =
        fs::symlink_metadata(full_path).map_err(|err| Error::from_io("measure", path, err))?;
    let is_link = metadata.is_symlink();
    let target_type = if is_link {
        fs::metadata(full_path)
            .ok()
            .map(|target| target.file_type())
    } else {
        Some(metadata.file_type())
    };
    let kind = kind_of(target_type);
    let (item_count, is_cut) = if metadata.is_dir() {
        me_count_below(full_path, is_stopped)
    } else {
        (0, false)
    };
    Ok(Measure {
        kind,
        is_link,
        item_count,
        is_cut,
    })
}
