//! file_requests.rs — the requests that change what is in the open folder
//! - None asks the operator, since the page has asked, and none touches a text that is open
//! - Each change holds the end of the program up, so none is cut in the middle

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use folder_source::{EntryPath, Measure as SourceMeasure, Removal as SourceRemoval};

use crate::{
    bridge::Bridge,
    contract::{EntryArgs, EntryMeasure, MoveArgs, Removal, RenameArgs},
    requests::{Reply, find_entry},
    window::Window,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

impl From<SourceMeasure> for EntryMeasure {
    /// - Puts the size of a delete into the form of the contract
    ///
    /// # Arguments
    /// - `measure`: what the folder counted
    ///
    /// # Returns
    /// - the same count
    ///
    /// # Example
    /// - Input: a folder with 14 items
    /// - Output: `kind: "folder"` and `item_count: 14`
    fn from(measure: SourceMeasure) -> Self {
        Self {
            kind: measure.kind.into(),
            is_link: measure.is_link,
            item_count: measure.item_count,
            is_cut: measure.is_cut,
        }
    }
}

impl From<SourceRemoval> for Removal {
    /// - Puts the way an entry went into the form of the contract
    ///
    /// # Arguments
    /// - `removal`: where the folder put it
    ///
    /// # Returns
    /// - the same place
    ///
    /// # Example
    /// - Input: `Trashed`
    /// - Output: `Trashed`, which the page reads as `"trashed"`
    fn from(removal: SourceRemoval) -> Self {
        match removal {
            SourceRemoval::Trashed => Self::Trashed,
            SourceRemoval::Erased => Self::Erased,
        }
    }
}

//////////////////////////////////////////////////////////////////////
// FILE REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Makes a new empty file
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the new path, in a folder that exists
///
/// # Returns
/// - nothing
///
/// # Errors
/// - the errors of `find_entry`
/// - `CallError::AlreadyExists` when the name is taken, `CallError::NotFound`, or
///   `CallError::NoPermission`
///
/// # Example
/// - Input: `docs/new.md`
/// - Output: an empty file `docs/new.md`
pub(crate) async fn create_file(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<()> {
    let _guard = bridge.hold_open().await;
    let (folder, path) = find_entry(window, &args)?;
    folder.source.create_file(&path).await?;
    folder.file_index.mark_outdated();
    Ok(((), ()))
}

/// - Makes a new empty folder
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the new path, in a folder that exists
///
/// # Returns
/// - nothing
///
/// # Errors
/// - the errors of `create_file`
///
/// # Example
/// - Input: `drafts`
/// - Output: an empty folder `drafts`
pub(crate) async fn create_folder(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<()> {
    let _guard = bridge.hold_open().await;
    let (folder, path) = find_entry(window, &args)?;
    folder.source.create_folder(&path).await?;
    Ok(((), ()))
}

/// - Gives an entry a new name in its own folder
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the entry and its new name
///
/// # Returns
/// - the new path of the entry
///
/// # Errors
/// - the errors of `find_entry`, and `CallError::BadPath` for a name that is a path
/// - `CallError::AlreadyExists`, `CallError::NotFound`, or `CallError::NoPermission`
///
/// # Example
/// - Input: `docs/a.md` and `b.md`
/// - Output: `docs/b.md`
pub(crate) async fn rename_entry(
    bridge: &Bridge,
    window: &Window,
    args: RenameArgs,
    (): (),
) -> Reply<String> {
    let _guard = bridge.hold_open().await;
    let folder = window.folder(args.folder_number)?;
    let path = EntryPath::parse(&args.path)?;
    let new_path = folder.source.rename(&path, &args.new_name).await?;
    folder.file_index.mark_outdated();
    Ok((new_path.as_str().to_owned(), ()))
}

/// - Puts an entry into another folder of the open folder, under the same name
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the entry and the folder that should hold it
///
/// # Returns
/// - the new path of the entry
///
/// # Errors
/// - the errors of `find_entry`
/// - `CallError::IntoItself`, `CallError::AlreadyExists`, `CallError::NotFound`,
///   `CallError::NotAFolder`, or `CallError::NoPermission`
///
/// # Example
/// - Input: `a.md` and the folder `docs`
/// - Output: `docs/a.md`
pub(crate) async fn move_entry(
    bridge: &Bridge,
    window: &Window,
    args: MoveArgs,
    (): (),
) -> Reply<String> {
    let _guard = bridge.hold_open().await;
    let folder = window.folder(args.folder_number)?;
    let path = EntryPath::parse(&args.path)?;
    let target_path = EntryPath::parse(&args.target_path)?;
    let new_path = folder.source.move_to(&path, &target_path).await?;
    folder.file_index.mark_outdated();
    Ok((new_path.as_str().to_owned(), ()))
}

/// - Says what a delete would take with it, for the question before it
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the entry
///
/// # Returns
/// - the kind, whether it is a link, and the count of items below a folder
///
/// # Errors
/// - the errors of `find_entry`, `CallError::NotFound`, or `CallError::NoPermission`
///
/// # Example
/// - Input: the folder `drafts` with 14 items in it
/// - Output: `kind: "folder"` and `item_count: 14`
pub(crate) async fn measure_entry(
    _: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<EntryMeasure> {
    let (folder, path) = find_entry(window, &args)?;
    Ok((folder.source.measure(&path).await?.into(), ()))
}

/// - Deletes an entry, which the page has asked the operator about
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the entry
///
/// # Returns
/// - whether it went to the trash of this computer or is gone for good on a server
///
/// # Errors
/// - the errors of `find_entry`, `CallError::NotFound`, or `CallError::NoPermission`
/// - `CallError::TrashFailed` when the trash does not take it, and then it is still there
///
/// # Example
/// - Input: `old.md` in a folder of this computer
/// - Output: `trashed`
pub(crate) async fn delete_entry(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<Removal> {
    let _guard = bridge.hold_open().await;
    let (folder, path) = find_entry(window, &args)?;
    let deletion = folder.source.delete(&path).await;
    // A delete on a server that breaks off can have taken a part with it
    folder.file_index.mark_outdated();
    Ok((deletion?.into(), ()))
}
