//! remote_actions.rs — creates, renames, deletes, and measures entries on a server
//! - Each action is one fixed script, and every path reaches it as an argument that starts with `/`
//! - Nothing here replaces a file, and a link is only ever the link itself

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{io::ErrorKind, os::unix::ffi::OsStrExt};

use crate::{
    EntryKind, EntryPath, Error, MAX_MEASURE_COUNT, Measure, Removal,
    remote_folder::RemoteFolder,
    server_script::{CREATE_SCRIPT, DELETE_SCRIPT, MEASURE_SCRIPT, RENAME_SCRIPT, run_script},
};

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Runs `CREATE_SCRIPT` for a new file or folder
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `kind`: `file` or `folder`
/// - `path`: the new entry
///
/// # Errors
/// - `Error::AlreadyExists` when anything is at the name
/// - `Error::NotFound`, `Error::NotAFolder`, or `Error::NoPermission` for the folder above
/// - `Error::ConnectionLost` or `Error::ServerRefused`
///
/// # Example
/// - Input: `folder` and `drafts`
/// - Output: an empty folder `drafts` on the server
async fn create_entry(
    remote: &RemoteFolder,
    kind: &'static str,
    path: &EntryPath,
) -> Result<(), Error> {
    let full_path = remote.full_path(path);
    let [] = run_script(
        &remote.connection,
        CREATE_SCRIPT,
        &[kind.as_bytes(), full_path.as_os_str().as_bytes()],
        "create",
        path,
    )
    .await?;
    Ok(())
}

//////////////////////////////////////////////////////////////////////
// CREATE FILE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Makes a new empty file on the server
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `path`: the new file
///
/// # Errors
/// - the errors of `create_entry`
///
/// # Example
/// - Input: `notes.md`
/// - Output: an empty file `notes.md`
pub(crate) async fn create_file(remote: &RemoteFolder, path: &EntryPath) -> Result<(), Error> {
    create_entry(remote, "file", path).await
}

//////////////////////////////////////////////////////////////////////
// CREATE FOLDER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Makes a new empty folder on the server
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `path`: the new folder
///
/// # Errors
/// - the errors of `create_entry`
///
/// # Example
/// - Input: `drafts`
/// - Output: an empty folder `drafts`
pub(crate) async fn create_folder(remote: &RemoteFolder, path: &EntryPath) -> Result<(), Error> {
    create_entry(remote, "folder", path).await
}

//////////////////////////////////////////////////////////////////////
// RENAME ENTRY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Renames or moves an entry to a path where nothing is
/// - A link is renamed as the link itself
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `from`: the entry
/// - `to`: its new path
///
/// # Errors
/// - `Error::AlreadyExists` when anything is at the new path, named by the new path
/// - `Error::NotFound` when the entry or the new folder is gone, and `Error::NoPermission`
/// - `Error::ConnectionLost` or `Error::ServerRefused`
///
/// # Example
/// - Input: `a.md` and `docs/a.md`
/// - Output: the file is `docs/a.md`
pub(crate) async fn rename_entry(
    remote: &RemoteFolder,
    from: &EntryPath,
    to: &EntryPath,
) -> Result<(), Error> {
    let (from_full, to_full) = (remote.full_path(from), remote.full_path(to));
    let outcome = run_script::<0>(
        &remote.connection,
        RENAME_SCRIPT,
        &[
            from_full.as_os_str().as_bytes(),
            to_full.as_os_str().as_bytes(),
        ],
        "rename",
        from,
    )
    .await;
    match outcome {
        Err(Error::AlreadyExists { .. }) => Err(Error::AlreadyExists {
            path: to.to_string(),
        }),
        outcome => outcome.map(|[]| ()),
    }
}

//////////////////////////////////////////////////////////////////////
// DELETE ENTRY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Deletes an entry for good, and a link without what it leads to
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `path`: the entry
///
/// # Returns
/// - `Removal::Erased`
///
/// # Errors
/// - `Error::NotFound` when nothing is at the path, and `Error::NoPermission`
/// - `Error::ConnectionLost` or `Error::ServerRefused`
///
/// # Example
/// - Input: `old.md`
/// - Output: `Removal::Erased`, and the file is gone
pub(crate) async fn delete_entry(
    remote: &RemoteFolder,
    path: &EntryPath,
) -> Result<Removal, Error> {
    let full_path = remote.full_path(path);
    let [] = run_script(
        &remote.connection,
        DELETE_SCRIPT,
        &[full_path.as_os_str().as_bytes()],
        "delete",
        path,
    )
    .await?;
    tracing::info!(host = remote.host(), path = %path, "entry_erased");
    Ok(Removal::Erased)
}

//////////////////////////////////////////////////////////////////////
// MEASURE ENTRY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Says what the entry is, and how many items lie below it
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `path`: the entry
///
/// # Returns
/// - the kind, whether it is a link, and the count of items below a folder
///
/// # Errors
/// - `Error::NotFound` when nothing is at the path, and `Error::NoPermission`
/// - `Error::Io` for an answer that is none
/// - `Error::ConnectionLost` or `Error::ServerRefused`
///
/// # Example
/// - Input: a folder `drafts` with 14 items in it
/// - Output: a folder with `item_count: 14`
pub(crate) async fn measure_entry(
    remote: &RemoteFolder,
    path: &EntryPath,
) -> Result<Measure, Error> {
    let full_path = remote.full_path(path);
    let limit = MAX_MEASURE_COUNT.to_string();
    let [link, kind, count, cut] = run_script(
        &remote.connection,
        MEASURE_SCRIPT,
        &[full_path.as_os_str().as_bytes(), limit.as_bytes()],
        "measure",
        path,
    )
    .await?;
    let item_count = std::str::from_utf8(&count)
        .ok()
        .and_then(|text| text.parse::<u64>().ok())
        .ok_or_else(|| Error::from_io("measure", path, ErrorKind::InvalidData.into()))?;
    Ok(Measure {
        kind: match kind.as_slice() {
            b"dir" => EntryKind::Folder,
            b"file" => EntryKind::File,
            _ => EntryKind::Other,
        },
        is_link: link == b"1",
        item_count,
        is_cut: cut == b"1",
    })
}
