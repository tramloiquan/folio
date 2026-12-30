//! remote_save.rs — the write steps of a save on a server
//! - The new content travels to a file beside the target, and one command swaps it in
//! - A connection that drops at any point leaves the old file whole or the new file whole

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::OsString,
    io,
    os::unix::ffi::{OsStrExt, OsStringExt},
    path::PathBuf,
    sync::Arc,
};

use tokio::runtime::Handle;

use crate::{
    EntryPath, Error, Stamp, WriteMethod,
    local_save::{TEMP_PREFIX, TEMP_SUFFIX},
    remote_folder::RemoteFolder,
    server_script::{SWAP_SCRIPT, TARGET_SCRIPT, read_stamp, run_script, write_stamp},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The usual mode of a file with no older version, which the server narrows by its mask
const NEW_FILE_MODE: u32 = 0o666;

/// The operator alone can read the new content until it has the mode of the old file
const WAITING_FILE_MODE: u32 = 0o600;

/// Random bytes in the name of a waiting file, written as 12 letters and digits
const NAME_BYTE_COUNT: usize = 6;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The file that a save reaches, with what a new file must take over from it
#[derive(Debug, Clone, PartialEq, Eq)]
struct RemoteTarget {
    method: WriteMethod,
    real_path: PathBuf,
    /// The group and the mode, as the server wrote them; both are empty for a missing file
    group: Vec<u8>,
    mode: Vec<u8>,
}

/// Folio's own file on the server; dropping it has the file deleted, at the latest after a reconnect
#[derive(Debug)]
struct WaitingFile {
    folder: Arc<RemoteFolder>,
    waiting_path: PathBuf,
    is_gone: bool,
}

impl Drop for WaitingFile {
    /// - Remembers the file as a leftover, and starts to delete it
    /// - A drop cannot wait for a server, so a task of its own does the work
    ///
    /// # Example
    /// - Input: the connection dropped during a save
    /// - Output: the file is deleted with the first call after the next login
    fn drop(&mut self) {
        if !self.is_gone {
            self.folder
                .sftp
                .add_leftover(std::mem::take(&mut self.waiting_path));
            // without a runtime the program is ending, and no task can run any more
            if let Ok(runtime) = Handle::try_current() {
                let folder = Arc::clone(&self.folder);
                runtime.spawn(async move { folder.sftp.delete_leftovers().await });
            }
        }
    }
}

/// New content that waits beside its target on the server
#[derive(Debug)]
pub(crate) struct RemotePending {
    path: EntryPath,
    target: RemoteTarget,
    file: WaitingFile,
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Follows links to the file a save reaches, checks that it may be written, and chooses how
/// - A replacement is chosen unless the file has a second hard link, another owner, a group the
///   operator is not in, extended permissions, a closed folder, or a mount
///
/// # Arguments
/// - `folder`: the open folder
/// - `path`: the file, which may be missing
///
/// # Returns
/// - the real path, the write method, and what a new file must take over
///
/// # Errors
/// - `Error::NotFound` for a missing folder or a link that leads nowhere
/// - `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
/// - `Error::ConnectionLost` or `Error::ServerRefused`
///
/// # Example
/// - Input: `a.md`, a link to `/srv/b.md` with mode `640`
/// - Output: `/srv/b.md`, `WriteMethod::Replace`, and the mode `640`
async fn find_target(folder: &RemoteFolder, path: &EntryPath) -> Result<RemoteTarget, Error> {
    let [method, group, mode, real_path] = run_script(
        &folder.connection,
        TARGET_SCRIPT,
        &[folder.full_path(path).as_os_str().as_bytes()],
        "save",
        path,
    )
    .await?;
    Ok(RemoteTarget {
        // any other word than this one asks for the way that breaks nothing
        method: if method == b"replace" {
            WriteMethod::Replace
        } else {
            WriteMethod::InPlace
        },
        real_path: PathBuf::from(OsString::from_vec(real_path)),
        group,
        mode,
    })
}

//////////////////////////////////////////////////////////////////////
// CHOOSE WRITE METHOD FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Picks a replacement, unless a new file would break something the old one has
///
/// # Arguments
/// - `folder`: the open folder
/// - `path`: the file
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
pub(crate) async fn choose_write_method(
    folder: &RemoteFolder,
    path: &EntryPath,
) -> Result<WriteMethod, Error> {
    find_target(folder, path).await.map(|target| target.method)
}

//////////////////////////////////////////////////////////////////////
// WRITE BESIDE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes and flushes the new content to a hidden file beside the target
/// - The file is remembered before it is made, so no failure can leave it unknown
///
/// # Arguments
/// - `folder`: the open folder
/// - `path`: the file to save, which may be missing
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
pub(crate) async fn write_beside(
    folder: Arc<RemoteFolder>,
    path: &EntryPath,
    content: &[u8],
) -> Result<RemotePending, Error> {
    let target = find_target(&folder, path).await?;
    let mut random_part = [0; NAME_BYTE_COUNT];
    getrandom::fill(&mut random_part)
        .map_err(|err| Error::from_io("save", path, io::Error::other(err)))?;
    let random_text: String = random_part
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let waiting_name = format!("{TEMP_PREFIX}{random_text}{TEMP_SUFFIX}");
    let mode = if target.mode.is_empty() {
        NEW_FILE_MODE
    } else {
        WAITING_FILE_MODE
    };
    let channel = folder.sftp.open().await?;
    let file = WaitingFile {
        waiting_path: target.real_path.with_file_name(waiting_name),
        folder: Arc::clone(&folder),
        is_gone: false,
    };
    let outcome = channel.write_new(&file.waiting_path, mode, content).await;
    folder.sftp.settle(&channel, "save", path, outcome).await?;
    Ok(RemotePending {
        path: path.clone(),
        target,
        file,
    })
}

//////////////////////////////////////////////////////////////////////
// SWAP IN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Hands over group, attributes, and mode, compares the stamp, and renames, all in one command
/// - Any failure leaves the target whole, and has the waiting file deleted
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
/// - `Error::NoPermission` or `Error::Io` when a step fails
/// - `Error::ConnectionLost`, and then nobody knows whether the file was swapped
///
/// # Example
/// - Input: a waiting file, and the stamp of a target that was saved elsewhere since
/// - Output: `Error::Changed`
pub(crate) async fn swap_in(
    pending: RemotePending,
    expected: Option<Stamp>,
) -> Result<Stamp, Error> {
    let RemotePending {
        path,
        target,
        mut file,
    } = pending;
    let folder = Arc::clone(&file.folder);
    let [stamp, attribute_note] = run_script(
        &folder.connection,
        SWAP_SCRIPT,
        &[
            file.waiting_path.as_os_str().as_bytes(),
            target.real_path.as_os_str().as_bytes(),
            write_stamp(expected).as_bytes(),
            &target.group,
            &target.mode,
        ],
        "save",
        &path,
    )
    .await?;
    file.is_gone = true;
    if attribute_note != b"kept" {
        tracing::warn!(path = %path, "attributes_not_kept");
    }
    // The save is done; this only makes the new name survive a power cut at once
    if let Some(parent) = target.real_path.parent()
        && let Ok(channel) = folder.sftp.open().await
    {
        let outcome = channel.flush_folder(parent).await;
        if let Err(err) = folder.sftp.settle(&channel, "flush", &path, outcome).await {
            tracing::warn!(path = %path, error = %err, "folder_not_flushed");
        }
    }
    read_stamp(&stamp).map_err(|err| Error::from_io("save", &path, err))
}

//////////////////////////////////////////////////////////////////////
// WRITE IN PLACE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Opens the file, compares its stamp, then writes over its content
/// - The stamp is checked after the opening, so a file that was replaced before shows as changed
///
/// # Arguments
/// - `folder`: the open folder
/// - `path`: the file, which must exist
/// - `content`: the whole new content
/// - `expected`: the stamp the file must have
///
/// # Returns
/// - the new stamp
///
/// # Errors
/// - `Error::Changed` when the stamp differs or the file is gone, with nothing written
/// - the errors of `find_target`, and `Error::Io` or `Error::ConnectionLost` for a write that
///   stopped halfway
///
/// # Example
/// - Input: a file holding `old text`, the bytes `new`, and its stamp
/// - Output: the file holds `new` and keeps its file number
pub(crate) async fn write_in_place(
    folder: &RemoteFolder,
    path: &EntryPath,
    content: &[u8],
    expected: Stamp,
) -> Result<Stamp, Error> {
    let changed = || Error::Changed {
        path: path.to_string(),
    };
    let target = find_target(folder, path).await?;
    if target.mode.is_empty() {
        Err(changed())?;
    }
    // a handle belongs to its session, so every step below uses this one
    let channel = folder.sftp.open().await?;
    let outcome = channel.open_existing(&target.real_path).await;
    let handle = folder.sftp.settle(&channel, "save", path, outcome).await?;
    // a link that leads elsewhere by now must not pass the check for the file that is open
    let present = folder.find_file("save", path).await;
    let is_same = matches!(
        &present,
        Ok(found) if found.stamp == expected && found.real_path == target.real_path
    );
    if is_same {
        let outcome = channel.write_over(handle, content).await;
        folder.sftp.settle(&channel, "save", path, outcome).await?;
        Ok(folder.find_file("save", path).await?.stamp)
    } else {
        let outcome = channel.close(handle).await;
        folder.sftp.settle(&channel, "save", path, outcome).await?;
        Err(present.err().unwrap_or_else(changed))
    }
}
