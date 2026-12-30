//! settings — keeps the font, the font size, the mode of the Markdown page, the recent folders, and the environment of each notebook between runs

mod error;
mod font_list;
mod settings_store;

pub use error::Error;
pub use font_list::list_fonts;
pub use settings_store::{
    DEFAULT_FONT, DEFAULT_FONT_SIZE, MAX_FONT_SIZE, MAX_RECENT_FOLDER_COUNT, MIN_FONT_SIZE,
    NotebookChoice, RecentFolder, SETTINGS_FOLDER_VAR, Settings, SettingsStore,
};
