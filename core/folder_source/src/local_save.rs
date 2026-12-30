//! local_save.rs — the write steps of a save on this computer
//! - A replacement is written beside the target and renamed over it, so a file is never half written
//! - `documents` decides the order of the steps, and each step here refuses a target that changed

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, File, Metadata, Permissions},
    io::{self, ErrorKind, Write},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};

#[cfg(target_os = "linux")]
use rustix::fs::{AtFlags, CWD, StatxAttributes, StatxFlags, statx};
use rustix::{
    fs::{Access, Gid, Mode, OFlags},
    process::{getegid, geteuid, getgroups},
};
use tempfile::{NamedTempFile, TempPath};

use crate::{EntryPath, Error, Stamp};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Starts the name of Folio's own file beside a target, so the watcher can leave it out
pub(crate) const TEMP_PREFIX: &str = ".folio-";

/// Ends the name of Folio's own file beside a target
pub(crate) const TEMP_SUFFIX: &str = ".tmp";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// How a file must be saved
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteMethod {
    /// Write beside the target, then swap
    Replace,
    /// Write into the existing file, since a new one would break something
    InPlace,
}

/// New content that waits beside its target on this computer; dropping it deletes the waiting file
#[derive(Debug)]
pub(crate) struct LocalPending {
    path: EntryPath,
    target: PathBuf,
    temp_path: TempPath,
    stamp: Stamp,
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether a name is that of Folio's own waiting file, which nothing shows
///
/// # Arguments
/// - `name`: the bytes of a file name
///
/// # Returns
/// - `true` for a name that a save makes
///
/// # Example
/// - Input: `.folio-x7Kd02LmPq9a.tmp`
/// - Output: `true`
pub(crate) fn is_waiting_name(name: &[u8]) -> bool {
    name.starts_with(TEMP_PREFIX.as_bytes()) && name.ends_with(TEMP_SUFFIX.as_bytes())
}

/// - Follows links to the file a save reaches, and checks that it may be written
/// - A read-only file is refused here, since a rename over it would work all the same
///
/// # Arguments
/// - `path`: the file, for messages
/// - `full_path`: where it is on this computer, with links left as they are
///
/// # Returns
/// - the real path, and the metadata of the file, or `None` when no file is there yet
///
/// # Errors
/// - `Error::NotFound` for a missing folder or a link that leads nowhere
/// - `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
///
/// # Example
/// - Input: `a.md`, a link to `/srv/b.md`
/// - Output: `/srv/b.md` and its metadata
fn find_target(path: &EntryPath, full_path: &Path) -> Result<(PathBuf, Option<Metadata>), Error> {
    let save_error = |err| Error::from_io("save", path, err);
    match fs::canonicalize(full_path) {
        Ok(target) => {
            let metadata = fs::metadata(&target).map_err(save_error)?;
            if metadata.is_file() {
                rustix::fs::access(&target, Access::WRITE_OK)
                    .map_err(|err| save_error(err.into()))?;
                Ok((target, Some(metadata)))
            } else {
                Err(Error::NotAFile {
                    path: path.to_string(),
                })
            }
        }
        // Nothing may sit at the path itself, or the link that leads nowhere would be replaced
        Err(err) if err.kind() == ErrorKind::NotFound && !full_path.is_symlink() => {
            match (full_path.parent(), full_path.file_name()) {
                (Some(folder), Some(name)) => {
                    let folder = fs::canonicalize(folder).map_err(save_error)?;
                    Ok((folder.join(name), None))
                }
                _ => Err(save_error(err)),
            }
        }
        Err(err) => Err(save_error(err)),
    }
}

//////////////////////////////////////////////////////////////////////
// CHOOSE WRITE METHOD FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether the file is a mount of its own, which cannot be renamed over
/// - On Linux the kernel says so, even for a mount from the same disk
///
/// # Arguments
/// - `target`: the real path of the file
///
/// # Returns
/// - whether it is a mount
///
/// # Errors
/// - the operating system error when the file cannot be checked
///
/// # Example
/// - Input: `/etc/hosts` inside a container
/// - Output: `true`
#[cfg(target_os = "linux")]
fn cwm_is_mount(target: &Path, _metadata: &Metadata) -> io::Result<bool> {
    let status = statx(CWD, target, AtFlags::empty(), StatxFlags::BASIC_STATS)?;
    Ok(status.stx_attributes.contains(StatxAttributes::MOUNT_ROOT))
}

/// - Tells whether the file is a mount of its own, which cannot be renamed over
/// - On macOS a mount always comes from another disk than the folder around it
///
/// # Arguments
/// - `target`: the real path of the file
/// - `metadata`: its metadata
///
/// # Returns
/// - whether it is a mount
///
/// # Errors
/// - the operating system error when the folder cannot be checked
///
/// # Example
/// - Input: an ordinary file
/// - Output: `false`
#[cfg(target_os = "macos")]
fn cwm_is_mount(target: &Path, metadata: &Metadata) -> io::Result<bool> {
    let folder = target.parent().unwrap_or(target);
    Ok(fs::metadata(folder)?.dev() != metadata.dev())
}

/// - Tells whether the file has permissions beyond owner, group, and mode
/// - Linux keeps them in a file attribute
///
/// # Arguments
/// - `target`: the real path of the file
///
/// # Returns
/// - whether it has any; a disk that knows none counts as no
///
/// # Errors
/// - the operating system error when the attributes cannot be read
///
/// # Example
/// - Input: a file after `setfacl -m u:www-data:r a.md`
/// - Output: `true`
#[cfg(target_os = "linux")]
fn cwm_has_extended_permissions(target: &Path) -> io::Result<bool> {
    match xattr::list(target) {
        Ok(mut name_iter) => Ok(name_iter.any(|name| name == "system.posix_acl_access")),
        Err(err) if err.kind() == ErrorKind::Unsupported => Ok(false),
        Err(err) => Err(err),
    }
}

/// - Tells whether the file has permissions beyond owner, group, and mode
///
/// # Arguments
/// - `target`: the real path of the file
///
/// # Returns
/// - whether it has any; a disk that knows none counts as no
///
/// # Errors
/// - the operating system error when the permissions cannot be read
///
/// # Example
/// - Input: a file after `chmod +a "staff allow read" a.md`
/// - Output: `true`
#[cfg(target_os = "macos")]
fn cwm_has_extended_permissions(target: &Path) -> io::Result<bool> {
    match exacl::getfacl(target, None) {
        Ok(entry_list) => Ok(!entry_list.is_empty()),
        Err(err) if err.kind() == ErrorKind::Unsupported => Ok(false),
        Err(err) => Err(err),
    }
}

/// - Picks a replacement, unless a new file would break something the old one has
/// - That is a second hard link, another owner, a group the operator is not in, extended
///   permissions, a folder that takes no new file, or a mount
///
/// # Arguments
/// - `path`: the file, for messages
/// - `full_path`: where it is on this computer
///
/// # Returns
/// - how to save it; a missing file is always `Replace`
///
/// # Errors
/// - the errors of `find_target`
///
/// # Example
/// - Input: a file with two hard links
/// - Output: `WriteMethod::InPlace`
pub(crate) fn choose_write_method(
    path: &EntryPath,
    full_path: &Path,
) -> Result<WriteMethod, Error> {
    let save_error = |err| Error::from_io("save", path, err);
    let (target, metadata) = find_target(path, full_path)?;
    let is_in_place = match metadata {
        None => false,
        Some(metadata) => {
            let folder = target.parent().unwrap_or(&target);
            let group = metadata.gid();
            metadata.nlink() > 1
                || metadata.uid() != geteuid().as_raw()
                || (group != getegid().as_raw()
                    && !getgroups()
                        .map_err(|err| save_error(err.into()))?
                        .contains(&Gid::from_raw(group)))
                || rustix::fs::access(folder, Access::WRITE_OK | Access::EXEC_OK).is_err()
                || cwm_is_mount(&target, &metadata).map_err(save_error)?
                || cwm_has_extended_permissions(&target).map_err(save_error)?
        }
    };
    Ok(if is_in_place {
        WriteMethod::InPlace
    } else {
        WriteMethod::Replace
    })
}

//////////////////////////////////////////////////////////////////////
// WRITE BESIDE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the new file the group, attributes, and mode of the one it will replace
/// - An attribute that cannot be carried over is logged, since the text matters more
///
/// # Arguments
/// - `file`: the new file
/// - `target`: the file it will replace
/// - `metadata`: the metadata of that file
///
/// # Errors
/// - the operating system error when the group or the mode cannot be set
///
/// # Example
/// - Input: a script with mode `755` and a red Finder tag
/// - Output: the new file has both
fn wb_copy_attributes(file: &NamedTempFile, target: &Path, metadata: &Metadata) -> io::Result<()> {
    if file.as_file().metadata()?.gid() != metadata.gid() {
        rustix::fs::fchown(file, None, Some(Gid::from_raw(metadata.gid())))?;
    }
    match xattr::list(target) {
        // Linux sets the names of these two groups itself
        Ok(name_iter) => name_iter
            .filter(|name| {
                let name = name.to_string_lossy();
                !name.starts_with("system.") && !name.starts_with("security.")
            })
            .for_each(|name| {
                let outcome = xattr::get(target, &name)
                    .and_then(|value| xattr::set(file.path(), &name, &value.unwrap_or_default()));
                if let Err(err) = outcome {
                    tracing::warn!(target = %target.display(), attribute = ?name, error = %err, "attribute_not_kept");
                }
            }),
        Err(err) => {
            tracing::warn!(target = %target.display(), error = %err, "attributes_not_read");
        }
    }
    file.as_file()
        .set_permissions(Permissions::from_mode(metadata.mode() & 0o7777))
}

/// - Writes and flushes the new content to a hidden file beside the target
/// - Only the operator can read that file until it has the mode of the old one
///
/// # Arguments
/// - `path`: the file, for messages
/// - `full_path`: where it is on this computer
/// - `content`: the whole new content
///
/// # Returns
/// - the waiting file
///
/// # Errors
/// - the errors of `find_target`, and `Error::Io` for a full disk
///
/// # Example
/// - Input: `a.md` and the bytes `new`
/// - Output: a waiting file with 3 bytes, and `a.md` as before
pub(crate) fn write_beside(
    path: &EntryPath,
    full_path: &Path,
    content: &[u8],
) -> Result<LocalPending, Error> {
    let save_error = |err| Error::from_io("save", path, err);
    let (target, metadata) = find_target(path, full_path)?;
    let mut builder = tempfile::Builder::new();
    builder
        .prefix(TEMP_PREFIX)
        .suffix(TEMP_SUFFIX)
        .rand_bytes(12);
    if metadata.is_none() {
        // A file with no older version gets the usual mode, which the system narrows by its mask
        builder.permissions(Permissions::from_mode(0o666));
    }
    let mut file = builder
        .tempfile_in(target.parent().unwrap_or(&target))
        .map_err(save_error)?;
    file.write_all(content).map_err(save_error)?;
    if let Some(metadata) = metadata {
        wb_copy_attributes(&file, &target, &metadata).map_err(save_error)?;
    }
    file.as_file().sync_all().map_err(save_error)?;
    let stamp = Stamp::from(&file.as_file().metadata().map_err(save_error)?);
    Ok(LocalPending {
        path: path.clone(),
        target,
        temp_path: file.into_temp_path(),
        stamp,
    })
}

//////////////////////////////////////////////////////////////////////
// SWAP IN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Compares the target's stamp and renames the new file over it, with nothing in between
/// - Any failure deletes the waiting file and leaves the target as it was
///
/// # Arguments
/// - `pending`: the waiting file
/// - `expected`: the stamp the target must have, or `None` when no file may be there
///
/// # Returns
/// - the stamp of the new file, taken before the swap so that a later write still shows
///
/// # Errors
/// - `Error::Changed` when the stamp differs
/// - `Error::NoPermission` or `Error::Io` when the check or the rename fails
///
/// # Example
/// - Input: a waiting file, and the stamp of a target that was saved elsewhere since
/// - Output: `Error::Changed`
pub(crate) fn swap_in(pending: LocalPending, expected: Option<Stamp>) -> Result<Stamp, Error> {
    let LocalPending {
        path,
        target,
        temp_path,
        stamp,
    } = pending;
    let changed = || Error::Changed {
        path: path.to_string(),
    };
    let current = match fs::symlink_metadata(&target) {
        Ok(metadata) => Ok(Some(Stamp::from(&metadata))),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(Error::from_io("save", &path, err)),
    }?;
    if current == expected {
        let outcome = if expected.is_some() {
            temp_path.persist(&target)
        } else {
            temp_path.persist_noclobber(&target)
        };
        outcome.map_err(|err| match err.error.kind() {
            ErrorKind::AlreadyExists => changed(),
            _ => Error::from_io("save", &path, err.error),
        })?;
        // The save is done; this only makes the new name survive a power cut at once
        let folder = target.parent().unwrap_or(&target);
        if let Err(err) = File::open(folder).and_then(|folder| folder.sync_all()) {
            tracing::warn!(path = %folder.display(), error = %err, "folder_not_flushed");
        }
        Ok(stamp)
    } else {
        Err(changed())
    }
}

//////////////////////////////////////////////////////////////////////
// WRITE IN PLACE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Compares the stamp of the open file, then writes over its content
/// - Cuts the file to its new length last, so it is never empty on the way
///
/// # Arguments
/// - `path`: the file, for messages
/// - `full_path`: where it is on this computer
/// - `content`: the whole new content
/// - `expected`: the stamp the file must have
///
/// # Returns
/// - the new stamp
///
/// # Errors
/// - `Error::Changed` when the stamp differs or the file is gone, with nothing written
/// - the errors of `find_target`, and `Error::Io` for a write that stopped halfway
///
/// # Example
/// - Input: a file holding `old text`, the bytes `new`, and its stamp
/// - Output: the file holds `new` and keeps its file number
pub(crate) fn write_in_place(
    path: &EntryPath,
    full_path: &Path,
    content: &[u8],
    expected: Stamp,
) -> Result<Stamp, Error> {
    let save_error = |err| Error::from_io("save", path, err);
    let changed = || Error::Changed {
        path: path.to_string(),
    };
    let (target, metadata) = find_target(path, full_path)?;
    metadata.ok_or_else(changed)?;
    let flags = OFlags::WRONLY | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let mut file: File = rustix::fs::open(&target, flags, Mode::empty())
        .map_err(|err| save_error(err.into()))?
        .into();
    if Stamp::from(&file.metadata().map_err(save_error)?) == expected {
        let byte_count = u64::try_from(content.len()).unwrap_or(u64::MAX);
        file.write_all(content).map_err(save_error)?;
        file.set_len(byte_count).map_err(save_error)?;
        file.sync_all().map_err(save_error)?;
        Ok(Stamp::from(&file.metadata().map_err(save_error)?))
    } else {
        Err(changed())
    }
}
