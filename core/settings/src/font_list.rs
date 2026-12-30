//! font_list.rs — lists the fixed-width fonts of this machine
//! - A web page cannot list the fonts of a computer, so the core reads the font files
//! - Every name in the list is one that `SettingsStore::set_font` accepts

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::collections::BTreeSet;

use crate::settings_store::{DEFAULT_FONT, is_font_name};

//////////////////////////////////////////////////////////////////////
// LIST FONTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the font that ships with Folio, then the fixed-width families of the machine
/// - Blocks while it reads the font files, which takes up to a second
///
/// # Returns
/// - `JetBrains Mono` first, then every other fixed-width family once, in alphabetical order
///   without regard to case, and none whose name `set_font` would refuse
///
/// # Example
/// - Input: a Mac with `Menlo`, `Monaco`, and `Courier New` installed
/// - Output: `JetBrains Mono`, `Courier New`, `Menlo`, `Monaco`, and the other fixed-width ones
pub fn list_fonts() -> Vec<String> {
    let mut database = fontdb::Database::new();
    database.load_system_fonts();
    let family_set: BTreeSet<String> = database
        .faces()
        .filter(|face| face.monospaced)
        .filter_map(|face| face.families.first().map(|(name, _)| name.clone()))
        .filter(|name| is_font_name(name) && name != DEFAULT_FONT)
        .collect();
    let mut family_list: Vec<String> = family_set.into_iter().collect();
    family_list.sort_by_key(|name| name.to_lowercase());
    family_list.insert(0, DEFAULT_FONT.to_owned());
    family_list
}
