//! settings_requests.rs — the requests about the font and the page mode, and the notice that every
//! window gets
//! - A change goes to the settings file first, and then to the page of every window

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use settings::{Error as SettingsError, RecentFolder as StoredFolder, Settings, SettingsStore};

use crate::{
    bridge::Bridge,
    call_error::CallError,
    contract::{
        ContentsShownArgs, FontArgs, FontSizeArgs, Notice, PageLightArgs, RecentFolder,
        RecentRemoveArgs,
    },
    requests::Reply,
    window::Window,
};

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Changes the settings file, and tells every window what it holds now
/// - Two changes at once go one after the other, so the last notice holds what the file holds
/// - The tick of **Light Page** in the menu bar follows each change
///
/// # Arguments
/// - `bridge`: the bridge
/// - `change`: the change of the store
///
/// # Returns
/// - nothing
///
/// # Errors
/// - the error of the change, and then no window hears of it
///
/// # Example
/// - Input: the font size 16, with two windows open
/// - Output: both pages get `settings_changed` with `font_size: 16`
async fn change_font(
    bridge: &Bridge,
    change: impl FnOnce(&SettingsStore) -> Result<Settings, SettingsError> + Send + 'static,
) -> Reply<()> {
    let _turn = bridge.settings_turn().await;
    let settings = bridge.with_settings(change).await??;
    bridge.send_to_all(&font_notice(&settings));
    Ok(((), ()))
}

/// - Puts the settings into the notice that every window gets
///
/// # Arguments
/// - `settings`: what the settings file holds
///
/// # Returns
/// - the notice `settings_changed`
///
/// # Example
/// - Input: the defaults
/// - Output: `font: "JetBrains Mono"`, `font_size: 14`, `page_light: false`, `contents_shown: true`,
///   and no recent folder
pub(crate) fn font_notice(settings: &Settings) -> Notice {
    Notice::SettingsChanged {
        font: settings.font.clone(),
        font_size: settings.font_size,
        page_light: settings.page_light,
        contents_shown: settings.contents_shown,
        recent_folder_list: settings
            .recent_folder_list
            .iter()
            .map(|folder| RecentFolder {
                path: folder.path.clone(),
                host: folder.host.clone(),
            })
            .collect(),
    }
}

/// - Puts a folder that was just opened first in the recent list, and tells every window
///
/// # Arguments
/// - `bridge`: the bridge
/// - `folder`: the folder, on this computer or on a server
///
/// # Errors
/// - `CallError::Failed` when the settings file cannot be written or the program is ending
///
/// # Example
/// - Input: `/srv/site` on this computer
/// - Output: every Start shows `/srv/site` first
pub(crate) async fn remember_folder(
    bridge: &Bridge,
    folder: StoredFolder,
) -> Result<(), CallError> {
    change_font(bridge, move |store| store.add_recent_folder(folder))
        .await
        .map(|_| ())
}

//////////////////////////////////////////////////////////////////////
// SETTINGS REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Lists the fixed-width fonts of this computer, which a page cannot do
///
/// # Returns
/// - the names, with `JetBrains Mono` first
///
/// # Errors
/// - `CallError::Failed` when the program is ending
///
/// # Example
/// - Input: a Mac with its own fonts only
/// - Output: `["JetBrains Mono", "Courier New", "Menlo", "Monaco"]`
pub(crate) async fn list_fonts(_: &Bridge, _: &Window, (): (), (): ()) -> Reply<Vec<String>> {
    let font_list = tokio::task::spawn_blocking(settings::list_fonts).await?;
    Ok((font_list, ()))
}

/// - Sets the font of every window
///
/// # Arguments
/// - `bridge`: the bridge
/// - `args`: the name of the font
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::BadFont` for a text that cannot be the name of a font
/// - `CallError::Failed` when the settings file cannot be written
///
/// # Example
/// - Input: `Menlo`
/// - Output: every page gets `settings_changed` with `Menlo`
pub(crate) async fn set_font(bridge: &Bridge, _: &Window, args: FontArgs, (): ()) -> Reply<()> {
    change_font(bridge, move |store| store.set_font(&args.font)).await
}

/// - Sets the font size of every window
///
/// # Arguments
/// - `bridge`: the bridge
/// - `args`: the size in px
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::BadFontSize` for a size out of range
/// - `CallError::Failed` when the settings file cannot be written
///
/// # Example
/// - Input: `16`
/// - Output: every page gets `settings_changed` with `16`
pub(crate) async fn set_font_size(
    bridge: &Bridge,
    _: &Window,
    args: FontSizeArgs,
    (): (),
) -> Reply<()> {
    change_font(bridge, move |store| store.set_font_size(args.font_size)).await
}

/// - Sets the light or the dark Markdown page of every window
/// - Goes through `change_font` like the font, so a flip in one window reaches every window in
///   the order of the writes
///
/// # Arguments
/// - `bridge`: the bridge
/// - `args`: the page mode
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::Failed` when the settings file cannot be written
///
/// # Example
/// - Input: `page_light: true`
/// - Output: every page gets `settings_changed` with `page_light: true`, and the menu ticks
///   **Light Page**
pub(crate) async fn set_page_light(
    bridge: &Bridge,
    _: &Window,
    args: PageLightArgs,
    (): (),
) -> Reply<()> {
    change_font(bridge, move |store| store.set_page_light(args.page_light)).await
}

/// - Shows or hides the contents beside the Markdown page of every window, and saves the choice
///
/// # Arguments
/// - `bridge`: the bridge, which holds the settings
/// - `args`: the choice
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::Failed` when the settings file cannot be written
///
/// # Example
/// - Input: `contents_shown: false`
/// - Output: every page gets `settings_changed` with `contents_shown: false`
pub(crate) async fn set_contents_shown(
    bridge: &Bridge,
    _: &Window,
    args: ContentsShownArgs,
    (): (),
) -> Reply<()> {
    change_font(bridge, move |store| {
        store.set_contents_shown(args.contents_shown)
    })
    .await
}

/// - Takes one folder off the recent list of every window
/// - Changes the settings file only: the folder and its files, here or on a server, are never
///   opened, listed, or deleted
/// - A row that is not listed changes nothing, since another window may have taken it first
///
/// # Arguments
/// - `bridge`: the bridge
/// - `args`: the path and the host of the row
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::Failed` when the settings file cannot be written
///
/// # Example
/// - Input: `/srv/site` on this computer, which is listed
/// - Output: every page gets `settings_changed` without the row
pub(crate) async fn remove_recent_folder(
    bridge: &Bridge,
    _: &Window,
    args: RecentRemoveArgs,
    (): (),
) -> Reply<()> {
    let folder = StoredFolder {
        path: args.path,
        host: args.host,
    };
    change_font(bridge, move |store| store.remove_recent_folder(&folder)).await
}

/// - Takes every folder off the recent list of every window, and touches no folder
///
/// # Arguments
/// - `bridge`: the bridge
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::Failed` when the settings file cannot be written
///
/// # Example
/// - Input: a list of three rows
/// - Output: every page gets `settings_changed` with an empty list
pub(crate) async fn clear_recent_folders(bridge: &Bridge, _: &Window, (): (), (): ()) -> Reply<()> {
    change_font(bridge, SettingsStore::clear_recent_folders).await
}
