//! file_actions.rs — what the file actions report, and the checks of a rename and a move
//! - Both versions of the interface share these shapes and checks
//! - Every function is a plain `fn`

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use crate::{EntryKind, EntryPath, Error};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// A count beyond it helps nobody in a dialog, and the walk of a larger folder stalls
pub const MAX_MEASURE_COUNT: u64 = 100_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Where a deleted entry went
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    /// The system trash of this computer, from which the operator can get it back
    Trashed,
    /// A delete on a server, which has no way back
    Erased,
}

/// What a delete would take with it
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Measure {
    pub kind: EntryKind,
    pub is_link: bool,
    /// Items below a folder, folders included; `0` for a file and for a link
    pub item_count: u64,
    /// Whether the folder holds more than `MAX_MEASURE_COUNT` items
    pub is_cut: bool,
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Refuses the open folder itself, which no action may touch
///
/// # Arguments
/// - `path`: the entry an action was asked to work on
///
/// # Errors
/// - `Error::BadPath` for the empty path
///
/// # Example
/// - Input: the empty path
/// - Output: `Error::BadPath`
pub(crate) fn check_not_top(path: &EntryPath) -> Result<(), Error> {
    if path.as_str().is_empty() {
        Err(Error::BadPath {
            path: String::new(),
        })
    } else {
        Ok(())
    }
}

//////////////////////////////////////////////////////////////////////
// PLAN RENAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the path an entry has after a rename
/// - The new name goes through `EntryPath::join`, so it cannot hold a `/` or climb out of the folder
///
/// # Arguments
/// - `path`: the entry
/// - `new_name`: the name it should have
///
/// # Returns
/// - the new path, which is the old one when the name does not change
///
/// # Errors
/// - `Error::BadPath` for the open folder itself, and for an empty name, `.`, `..`, or a name
///   with a `/` or a zero byte
///
/// # Example
/// - Input: `docs/a.md` and `b.md`
/// - Output: `docs/b.md`
pub(crate) fn plan_rename(path: &EntryPath, new_name: &str) -> Result<EntryPath, Error> {
    check_not_top(path)?;
    path.parent().unwrap_or_default().join(new_name)
}

//////////////////////////////////////////////////////////////////////
// PLAN MOVE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the path an entry has after a move into another folder, under the same name
///
/// # Arguments
/// - `path`: the entry
/// - `folder`: the folder that should hold it
///
/// # Returns
/// - the new path, which is the old one when the folder already holds the entry
///
/// # Errors
/// - `Error::BadPath` for the open folder itself
/// - `Error::IntoItself` when `folder` is the entry or lies below it
///
/// # Example
/// - Input: `a.md` and the folder `docs`
/// - Output: `docs/a.md`
pub(crate) fn plan_move(path: &EntryPath, folder: &EntryPath) -> Result<EntryPath, Error> {
    check_not_top(path)?;
    if folder.is_inside(path) {
        Err(Error::IntoItself {
            path: path.to_string(),
        })
    } else {
        folder.join(path.name().unwrap_or_default())
    }
}
