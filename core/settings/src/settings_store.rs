//! settings_store.rs — reads and writes the one settings file
//! - A missing or damaged file gives the defaults
//! - A save writes a new file and swaps it in, so the file is never half written

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{DirBuilder, File},
    io::{ErrorKind, Read, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use crate::error::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The screen design remembers the last 10 folders
pub const MAX_RECENT_FOLDER_COUNT: usize = 10;

/// Process variable that moves the settings folder, so a test never touches the operator's file
pub const SETTINGS_FOLDER_VAR: &str = "FOLIO_SETTINGS_DIR";

/// Folder of Folio inside the operating system's settings folder
const APP_FOLDER_NAME: &str = "folio";

/// The one file in the settings folder
const SETTINGS_FILE_NAME: &str = "settings.json";

/// Format of the file; a later format raises it
const FORMAT_VERSION: u32 = 1;

/// Default font of the screen design, which ships with Folio
pub const DEFAULT_FONT: &str = "JetBrains Mono";

/// Default font size of the screen design, in px
pub const DEFAULT_FONT_SIZE: u8 = 14;

/// Smallest font size of the screen design, in px
pub const MIN_FONT_SIZE: u8 = 10;

/// Largest font size of the screen design, in px
pub const MAX_FONT_SIZE: u8 = 24;

/// Longer than any family name, and short enough to log
const MAX_FONT_NAME_LENGTH: usize = 100;

/// Characters that end a quoted name, a declaration, or a rule, or start an address
const REFUSED_FONT_CHARS: &str = "\"'`\\;{}<>(),/@:";

/// Nobody picks an environment for more notebooks than this, and the file stays small
const MAX_NOTEBOOK_CHOICE_COUNT: usize = 200;

/// The longest path Linux takes
const MAX_CHOICE_PATH_BYTE_COUNT: usize = 4096;

/// A larger file is not one Folio wrote, so it counts as damaged
const MAX_FILE_BYTE_COUNT: u64 = 1024 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One folder the operator opened: its path, and the server's name when it is remote
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecentFolder {
    pub path: String,
    pub host: Option<String>,
}

/// The uv environment the operator picked for one notebook, by host and full paths
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NotebookChoice {
    /// The server, or none for this computer
    pub host: Option<String>,
    /// Full path of the notebook on its machine
    pub notebook_path: String,
    /// Full path of the folder that holds the environment's `.venv`
    pub environment_folder: String,
}

/// The operator's choices; its default is what a first run shows
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub font: String,
    pub font_size: u8,
    pub page_light: bool,
    pub contents_shown: bool,
    pub recent_folder_list: Vec<RecentFolder>,
    /// Newest first, at most `MAX_NOTEBOOK_CHOICE_COUNT`
    pub notebook_choice_list: Vec<NotebookChoice>,
}

impl Default for Settings {
    /// - Gives the choices of a first run
    ///
    /// # Returns
    /// - the default font and size, the dark Markdown page with its contents shown, no recent
    ///   folder, and no environment picked for a notebook
    ///
    /// # Example
    /// - Input: `Settings::default()`
    /// - Output: font `JetBrains Mono`, size `14`, `page_light` false, `contents_shown` true,
    ///   and two empty lists
    fn default() -> Self {
        Self {
            font: DEFAULT_FONT.to_owned(),
            font_size: DEFAULT_FONT_SIZE,
            page_light: false,
            contents_shown: true,
            recent_folder_list: Vec::new(),
            notebook_choice_list: Vec::new(),
        }
    }
}

/// The one field read before the rest, to tell which format the file has
#[derive(Debug, Deserialize)]
struct FileHeader {
    version: u32,
}

/// The whole file as it is written
#[derive(Debug, Serialize)]
struct FileContent<'a> {
    version: u32,
    #[serde(flatten)]
    settings: &'a Settings,
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether a text can be the name of the font
/// - The name reaches a style rule of the window page, so it holds nothing that could end one
///
/// # Arguments
/// - `font`: the text
///
/// # Returns
/// - whether it has 1 to 100 characters, no space at either end, no control character, and none
///   of the refused ones
///
/// # Example
/// - Input: `Fira Code`, and then `a;b`
/// - Output: `true`, and then `false`
pub(crate) fn is_font_name(font: &str) -> bool {
    (1..=MAX_FONT_NAME_LENGTH).contains(&font.chars().count())
        && font.trim() == font
        && !font
            .chars()
            .any(|one| one.is_control() || REFUSED_FONT_CHARS.contains(one))
}

/// - Tells whether a text can be a path of a notebook choice
///
/// # Arguments
/// - `path`: the text
///
/// # Returns
/// - whether it is a full path of 1 to 4,096 bytes with no control character
///
/// # Example
/// - Input: `/srv/research`, and then `research`
/// - Output: `true`, and then `false`
fn is_choice_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= MAX_CHOICE_PATH_BYTE_COUNT
        && !path.chars().any(char::is_control)
}

/// - Gives a host as the file keeps it, with anything before an `@` cut off, so no login is
///   stored
///
/// # Arguments
/// - `host`: the server as the operator named it
///
/// # Returns
/// - the server's name alone
///
/// # Example
/// - Input: `me@example-host`
/// - Output: `example-host`
fn stored_host(host: &str) -> String {
    host.rsplit('@').next().unwrap_or_default().to_owned()
}

/// - Takes the default for a font or a size that fails its check, and keeps the rest
/// - Drops a notebook choice that fails its check, and every one past the limit
/// - A hand-edited file cannot put a style rule into the window page this way
///
/// # Arguments
/// - `settings`: the settings as read
///
/// # Returns
/// - the settings with a good font, a good size, and good choices only
///
/// # Example
/// - Input: font `a;b` and size `99`, with one recent folder
/// - Output: the default font and size, with the same recent folder
fn sanitize_choices(settings: Settings) -> Settings {
    let defaults = Settings::default();
    Settings {
        font: if is_font_name(&settings.font) {
            settings.font
        } else {
            defaults.font
        },
        font_size: if (MIN_FONT_SIZE..=MAX_FONT_SIZE).contains(&settings.font_size) {
            settings.font_size
        } else {
            defaults.font_size
        },
        page_light: settings.page_light,
        contents_shown: settings.contents_shown,
        recent_folder_list: settings.recent_folder_list,
        notebook_choice_list: settings
            .notebook_choice_list
            .into_iter()
            .filter(|choice| {
                is_choice_path(&choice.notebook_path) && is_choice_path(&choice.environment_folder)
            })
            .take(MAX_NOTEBOOK_CHOICE_COUNT)
            .collect(),
    }
}

//////////////////////////////////////////////////////////////////////
// SETTINGS STORE MANAGER
//////////////////////////////////////////////////////////////////////

/// The settings file of one folder, shared by every window
#[derive(Debug)]
pub struct SettingsStore {
    file_path: PathBuf,
    write_lock: Mutex<()>,
}

impl SettingsStore {
    /// - Uses the settings file of the given folder
    /// - Touches no disk, and the folder is made at the first save
    ///
    /// # Arguments
    /// - `folder`: the folder that holds, or will hold, the file
    ///
    /// # Returns
    /// - the store
    ///
    /// # Example
    /// - Input: `new(Path::new("/tmp/t1"))`
    /// - Output: a store of `/tmp/t1/settings.json`
    pub fn new(folder: &Path) -> Self {
        Self {
            file_path: folder.join(SETTINGS_FILE_NAME),
            write_lock: Mutex::new(()),
        }
    }

    /// - Uses the folder named by `FOLIO_SETTINGS_DIR`
    /// - When that is unset or empty, uses `folio` in the operating system's settings folder
    ///
    /// # Returns
    /// - the store the program runs with
    ///
    /// # Errors
    /// - `Error::NoSettingsFolder` when the operating system names no settings folder
    ///
    /// # Example
    /// - Input: `open_default()` on macOS with the variable unset
    /// - Output: a store of `~/Library/Application Support/folio/settings.json`
    pub fn open_default() -> Result<Self, Error> {
        let folder = match std::env::var_os(SETTINGS_FOLDER_VAR).filter(|value| !value.is_empty()) {
            Some(value) => PathBuf::from(value),
            None => dirs::config_dir()
                .ok_or(Error::NoSettingsFolder)?
                .join(APP_FOLDER_NAME),
        };
        Ok(Self::new(&folder))
    }

    /// - Gives the saved settings
    /// - A file that cannot be used gives the defaults, and the reason is logged
    ///
    /// # Returns
    /// - the saved or the default settings
    ///
    /// # Example
    /// - Input: a folder with no file
    /// - Output: `Settings::default()`
    pub fn load(&self) -> Settings {
        self.read_settings().unwrap_or_else(|err| {
            tracing::warn!(error = ?err, "settings_unusable");
            Settings::default()
        })
    }

    /// - Puts the folder first in the recent list and saves
    /// - A folder already listed moves up, and the list keeps the newest 10
    /// - Anything before an `@` in the host is cut off, so no login is stored
    ///
    /// # Arguments
    /// - `folder`: the folder that was just opened
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: `/srv/site` on `me@example-host`, with an empty list
    /// - Output: a list holding `/srv/site` on `example-host`
    pub fn add_recent_folder(&self, folder: RecentFolder) -> Result<Settings, Error> {
        let new_folder = RecentFolder {
            host: folder.host.as_deref().map(stored_host),
            path: folder.path,
        };
        self.change_settings(|settings| {
            settings.recent_folder_list.retain(|old| *old != new_folder);
            settings.recent_folder_list.insert(0, new_folder);
            settings
                .recent_folder_list
                .truncate(MAX_RECENT_FOLDER_COUNT);
        })
    }

    /// - Takes one folder off the recent list and saves
    /// - Touches the list only: no folder or file it names is opened, listed, or deleted
    /// - A row that the list does not hold changes nothing, since another window may have taken
    ///   it first
    ///
    /// # Arguments
    /// - `folder`: the row to take off, compared by its path and its host as stored
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: `/srv/b` on this computer, from a list of `/srv/a`, `/srv/b`, `/srv/c`
    /// - Output: a list of `/srv/a` and `/srv/c`
    pub fn remove_recent_folder(&self, folder: &RecentFolder) -> Result<Settings, Error> {
        self.change_settings(|settings| settings.recent_folder_list.retain(|old| old != folder))
    }

    /// - Takes every folder off the recent list and saves
    /// - Touches the list only, like `remove_recent_folder`
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: a list of `/srv/a` and `/srv/b`
    /// - Output: an empty list
    pub fn clear_recent_folders(&self) -> Result<Settings, Error> {
        self.change_settings(|settings| settings.recent_folder_list.clear())
    }

    /// - Chooses the font and saves
    /// - A font that is not installed is accepted, and the window falls back to the system's
    ///
    /// # Arguments
    /// - `font`: the family name, 1 to 100 characters and none that could end a style rule
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::BadFont` when the name fails the check, with the file untouched
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: `Menlo`
    /// - Output: settings whose font is `Menlo`
    pub fn set_font(&self, font: &str) -> Result<Settings, Error> {
        if is_font_name(font) {
            self.change_settings(|settings| font.clone_into(&mut settings.font))
        } else {
            Err(Error::BadFont {
                font: font.to_owned(),
            })
        }
    }

    /// - Chooses the font size and saves
    ///
    /// # Arguments
    /// - `font_size`: the size in px, from `MIN_FONT_SIZE` to `MAX_FONT_SIZE`
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::BadFontSize` when the size is out of range, with the file untouched
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: `16`
    /// - Output: settings whose font size is `16`
    pub fn set_font_size(&self, font_size: u8) -> Result<Settings, Error> {
        if (MIN_FONT_SIZE..=MAX_FONT_SIZE).contains(&font_size) {
            self.change_settings(|settings| settings.font_size = font_size)
        } else {
            Err(Error::BadFontSize {
                font_size,
                min: MIN_FONT_SIZE,
                max: MAX_FONT_SIZE,
            })
        }
    }

    /// - Chooses the light or the dark Markdown page and saves
    ///
    /// # Arguments
    /// - `page_light`: true for the light page, false for the dark page
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: `true`
    /// - Output: settings whose `page_light` is `true`
    pub fn set_page_light(&self, page_light: bool) -> Result<Settings, Error> {
        self.change_settings(|settings| settings.page_light = page_light)
    }

    /// - Shows or hides the contents beside the Markdown page and saves
    ///
    /// # Arguments
    /// - `contents_shown`: true to stand the contents beside the page when there is room
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: `false`
    /// - Output: settings whose `contents_shown` is `false`
    pub fn set_contents_shown(&self, contents_shown: bool) -> Result<Settings, Error> {
        self.change_settings(|settings| settings.contents_shown = contents_shown)
    }

    /// - Keeps the environment picked for a notebook first in the list, in place of its old one,
    ///   and saves
    /// - Anything before an `@` in the host is cut off, so no login is stored
    ///
    /// # Arguments
    /// - `choice`: the notebook and the folder of its environment, both as full paths
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::BadNotebookChoice` when a path fails its check, with the file untouched
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: `/srv/research/a.ipynb` with `/srv/research`, on `me@example-host`
    /// - Output: a list that starts with this choice, on `example-host`
    pub fn set_notebook_choice(&self, choice: NotebookChoice) -> Result<Settings, Error> {
        if !is_choice_path(&choice.notebook_path) || !is_choice_path(&choice.environment_folder) {
            return Err(Error::BadNotebookChoice {
                reason: "a path is not a full path that can be stored",
            });
        }
        let new_choice = NotebookChoice {
            host: choice.host.as_deref().map(stored_host),
            ..choice
        };
        self.change_settings(|settings| {
            settings.notebook_choice_list.retain(|old| {
                old.host != new_choice.host || old.notebook_path != new_choice.notebook_path
            });
            settings.notebook_choice_list.insert(0, new_choice);
            settings
                .notebook_choice_list
                .truncate(MAX_NOTEBOOK_CHOICE_COUNT);
        })
    }

    /// - Gives the environment folder that was picked for a notebook
    ///
    /// # Arguments
    /// - `host`: the server, or `None` for this computer
    /// - `notebook_path`: the full path of the notebook on its machine
    ///
    /// # Returns
    /// - the full path of the folder, or `None` when the notebook has no choice
    ///
    /// # Example
    /// - Input: `None` and `/Users/me/research/a.ipynb`, picked before
    /// - Output: `Some("/Users/me/research")`
    pub fn notebook_choice(&self, host: Option<&str>, notebook_path: &str) -> Option<String> {
        let host = host.map(stored_host);
        self.load()
            .notebook_choice_list
            .into_iter()
            .find(|choice| choice.host == host && choice.notebook_path == notebook_path)
            .map(|choice| choice.environment_folder)
    }

    /// - Reads the file, lets the closure change the settings, and saves them
    /// - The lock holds the two steps together, so two windows never lose each other's change
    ///
    /// # Arguments
    /// - `change`: the change to make
    ///
    /// # Returns
    /// - the settings as saved
    ///
    /// # Errors
    /// - `Error::Read` or `Error::NewerVersion` when the old file must not be replaced
    /// - `Error::Write` when the new file cannot be saved
    ///
    /// # Example
    /// - Input: a change that sets the font size to `16`
    /// - Output: the settings with that size, saved
    fn change_settings(&self, change: impl FnOnce(&mut Settings)) -> Result<Settings, Error> {
        // The lock guards no data, so one left by a panic is still good
        let _guard = self
            .write_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let mut settings = self.read_settings()?;
        change(&mut settings);
        self.write_settings(&settings)?;
        Ok(settings)
    }

    /// - Reads the file and checks its format version
    /// - A missing or damaged file gives the defaults
    ///
    /// # Returns
    /// - the settings, with at most 10 recent folders
    ///
    /// # Errors
    /// - `Error::Read` when the file is there and cannot be read
    /// - `Error::NewerVersion` when a later Folio wrote it
    ///
    /// # Example
    /// - Input: a file holding `not json`
    /// - Output: `Ok(Settings::default())`
    fn read_settings(&self) -> Result<Settings, Error> {
        let read_error = |source| Error::Read {
            path: self.file_path.clone(),
            source,
        };
        // A missing file is a first run, not a fault
        let file = match File::open(&self.file_path) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Settings::default()),
            Err(err) => return Err(read_error(err)),
        };
        let mut content = Vec::new();
        file.take(MAX_FILE_BYTE_COUNT + 1)
            .read_to_end(&mut content)
            .map_err(read_error)?;
        // The version decides first, since a newer format may not fit today's fields
        let header = serde_json::from_slice::<FileHeader>(&content)
            .ok()
            .filter(|_| content.len() as u64 <= MAX_FILE_BYTE_COUNT);
        let saved = match header {
            Some(FileHeader { version }) if version > FORMAT_VERSION => Err(Error::NewerVersion {
                path: self.file_path.clone(),
                version,
            }),
            Some(FileHeader {
                version: FORMAT_VERSION,
            }) => Ok(serde_json::from_slice::<Settings>(&content).ok()),
            _ => Ok(None),
        }?;
        let mut settings = sanitize_choices(saved.unwrap_or_else(|| {
            tracing::warn!(path = %self.file_path.display(), "settings_file_damaged");
            Settings::default()
        }));
        settings
            .recent_folder_list
            .truncate(MAX_RECENT_FOLDER_COUNT);
        Ok(settings)
    }

    /// - Writes a new file beside the old one, then renames it over the old one
    /// - The folder and the file are readable by the operator's account only
    ///
    /// # Arguments
    /// - `settings`: what the file will hold
    ///
    /// # Errors
    /// - `Error::Write` when any step fails, which leaves the old file as it was
    ///
    /// # Example
    /// - Input: the default settings
    /// - Output: `settings.json` starting with `"version": 1`
    fn write_settings(&self, settings: &Settings) -> Result<(), Error> {
        let write_error = |source| Error::Write {
            path: self.file_path.clone(),
            source,
        };
        let folder = self.file_path.parent().unwrap_or(Path::new("."));
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(folder)
            .map_err(write_error)?;
        let content = serde_json::to_vec_pretty(&FileContent {
            version: FORMAT_VERSION,
            settings,
        })
        .map_err(|err| write_error(err.into()))?;
        let mut new_file = NamedTempFile::new_in(folder).map_err(write_error)?;
        new_file.write_all(&content).map_err(write_error)?;
        new_file.as_file().sync_all().map_err(write_error)?;
        new_file
            .persist(&self.file_path)
            .map_err(|err| write_error(err.error))?;
        Ok(())
    }
}
