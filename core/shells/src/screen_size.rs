//! screen_size.rs — the size of the screen that the page reports
//! - A size is checked against limits before it reaches the terminal

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use crate::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Far above any window, and low enough that a wrong number cannot make the server work hard
pub const MAX_ROW_COUNT: u16 = 500;

/// Far above any window, and low enough that a wrong number cannot make the server work hard
pub const MAX_COLUMN_COUNT: u16 = 1000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The size of the screen in character cells, as the page measures it
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenSize {
    pub row_count: u16,
    pub column_count: u16,
}

//////////////////////////////////////////////////////////////////////
// CHECK SCREEN SIZE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Checks a size against the limits and turns it into the size that the terminal takes
///
/// # Arguments
/// - `size`: the size that the page reported
///
/// # Returns
/// - the size for the terminal
///
/// # Errors
/// - `Error::BadSize` when a side is `0` or above its limit
///
/// # Example
/// - Input: `ScreenSize { row_count: 24, column_count: 80 }`
/// - Output: `Ok` with a terminal size of 24 rows and 80 columns
pub(crate) fn check_screen_size(size: ScreenSize) -> Result<pty_process::Size, Error> {
    let is_good = (1..=MAX_ROW_COUNT).contains(&size.row_count)
        && (1..=MAX_COLUMN_COUNT).contains(&size.column_count);
    if is_good {
        Ok(pty_process::Size::new(size.row_count, size.column_count))
    } else {
        Err(Error::BadSize {
            row_count: size.row_count,
            column_count: size.column_count,
        })
    }
}
