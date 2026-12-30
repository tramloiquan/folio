//! menu_bar.rs — the menu bar and its shortcuts

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

#[cfg(all(debug_assertions, target_os = "macos"))]
use std::{fs::OpenOptions, io::Write, path::PathBuf, time::Duration};

#[cfg(target_os = "macos")]
use objc2::{MainThreadMarker, runtime::AnyObject};
#[cfg(target_os = "macos")]
use objc2_app_kit::NSApplication;
#[cfg(target_os = "macos")]
use objc2_foundation::{NSDictionary, NSNumber, NSString, NSUserDefaults};
use tauri::{
    AppHandle, Manager, Wry,
    menu::{IsMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu},
};

use bridge::{Bridge, FirstView, MenuCommand, Notice};

use crate::{app_window::request_window, closing::Closer};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The id of **New Window**, which the program carries out itself
const NEW_WINDOW_ID: &str = "new_window";

/// The id of **Quit**, which the program carries out itself
const QUIT_ID: &str = "quit";

/// **Settings…**, which sits in the Folio menu on macOS and at the end of File on Ubuntu
const SETTINGS_ENTRY: MenuEntry = MenuEntry::Command {
    command: MenuCommand::OpenSettings,
    label: "Settings…",
    shortcut: Some(("Cmd+,", "Ctrl+,")),
};

/// The menu that macOS gives every program, with Settings… above Quit
const FOLIO_MENU: &[MenuEntry] = &[SETTINGS_ENTRY, MenuEntry::Separator, MenuEntry::Quit];

/// - The defaults of AppKit that keep its own lines out of the menus, with their values
/// - They are: Start Dictation…, Emoji & Symbols, by the third one Writing Tools and AutoFill,
///   and Enter Full Screen, which AppKit would add to View
#[cfg(target_os = "macos")]
const SYSTEM_LINE_DEFAULTS: [(&str, bool); 4] = [
    ("NSDisabledDictationMenuItem", true),
    ("NSDisabledCharacterPaletteMenuItem", true),
    ("NSAutoFillSystemInsertMenuEnabled", false),
    ("NSFullScreenMenuItemEverywhere", false),
];

/// The time between two readings of the menu bar in a test
#[cfg(all(debug_assertions, target_os = "macos"))]
const MENU_READ_PAUSE: Duration = Duration::from_millis(200);

const FILE_MENU: &[MenuEntry] = &[
    MenuEntry::NewWindow,
    MenuEntry::Command {
        command: MenuCommand::OpenFolder,
        label: "Open Folder…",
        shortcut: None,
    },
    MenuEntry::Command {
        command: MenuCommand::ConnectToServer,
        label: "Connect to Server…",
        shortcut: None,
    },
    MenuEntry::Separator,
    MenuEntry::Command {
        command: MenuCommand::GoToFile,
        label: "Go to File…",
        shortcut: Some(("Cmd+P", "Ctrl+P")),
    },
    MenuEntry::Separator,
    MenuEntry::Command {
        command: MenuCommand::CloseTab,
        label: "Close Tab",
        shortcut: Some(("Cmd+W", "Ctrl+W")),
    },
    // Ubuntu has no Folio menu, so Settings… ends File there
    MenuEntry::OnUbuntu(&MenuEntry::Separator),
    MenuEntry::OnUbuntu(&SETTINGS_ENTRY),
];

const VIEW_MENU: &[MenuEntry] = &[
    MenuEntry::Command {
        command: MenuCommand::ToggleSidebar,
        label: "Sidebar",
        shortcut: Some(("Cmd+B", "Ctrl+B")),
    },
    MenuEntry::Command {
        command: MenuCommand::ToggleTerminal,
        label: "Terminal",
        shortcut: Some(("Ctrl+`", "Ctrl+`")),
    },
];

/// Every menu of the bar, from the left; Ubuntu leaves out the first one
const MENU_LIST: [(&str, &[MenuEntry]); 3] = [
    ("Folio", FOLIO_MENU),
    ("File", FILE_MENU),
    ("View", VIEW_MENU),
];

/// The title of the menu that macOS keeps hidden, and that a test finds it by
const KEY_MENU_TITLE: &str = "Keys";

/// - The lines whose keys work with no line in sight: macOS hides their menu at the end of the bar
/// - The web view of macOS takes Cut, Copy, Paste, and Select All from the menu alone
/// - Ubuntu builds no such menu, since its web view and the page listen for these keys themselves
const KEY_MENU: &[MenuEntry] = &[
    MenuEntry::Command {
        command: MenuCommand::Undo,
        label: "Undo",
        shortcut: Some(("Cmd+Z", "Ctrl+Z")),
    },
    MenuEntry::Command {
        command: MenuCommand::Redo,
        label: "Redo",
        shortcut: Some(("Cmd+Shift+Z", "Ctrl+Y")),
    },
    MenuEntry::System("Cut", PredefinedMenuItem::cut),
    MenuEntry::System("Copy", PredefinedMenuItem::copy),
    MenuEntry::System("Paste", PredefinedMenuItem::paste),
    MenuEntry::System("Select All", PredefinedMenuItem::select_all),
    MenuEntry::Command {
        command: MenuCommand::Find,
        label: "Find",
        shortcut: Some(("Cmd+F", "Ctrl+F")),
    },
    MenuEntry::Command {
        command: MenuCommand::Replace,
        label: "Replace",
        shortcut: Some(("Cmd+Alt+F", "Ctrl+H")),
    },
    MenuEntry::Command {
        command: MenuCommand::SearchInFolder,
        label: "Search in Folder",
        shortcut: Some(("Cmd+Shift+F", "Ctrl+Shift+F")),
    },
    MenuEntry::Command {
        command: MenuCommand::ShowFiles,
        label: "Files",
        shortcut: Some(("Cmd+Shift+E", "Ctrl+Shift+E")),
    },
    MenuEntry::Command {
        command: MenuCommand::GoToPage,
        label: "Go to Page",
        shortcut: Some(("Ctrl+G", "Ctrl+G")),
    },
    MenuEntry::Command {
        command: MenuCommand::ZoomIn,
        label: "Zoom In",
        shortcut: Some(("Cmd+=", "Ctrl+=")),
    },
    MenuEntry::Command {
        command: MenuCommand::ZoomOut,
        label: "Zoom Out",
        shortcut: Some(("Cmd+-", "Ctrl+-")),
    },
    MenuEntry::System("Hide Folio", PredefinedMenuItem::hide),
    MenuEntry::System("Hide Others", PredefinedMenuItem::hide_others),
    MenuEntry::System("Show All", PredefinedMenuItem::show_all),
    MenuEntry::System("Enter Full Screen", PredefinedMenuItem::fullscreen),
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Makes an entry that the system carries out itself
type SystemEntry = fn(&AppHandle, Option<&str>) -> tauri::Result<PredefinedMenuItem<Wry>>;

/// The key of a line on macOS, and on Ubuntu
type Shortcut = Option<(&'static str, &'static str)>;

/// One line of a menu
enum MenuEntry {
    /// A command that the page carries out
    Command {
        command: MenuCommand,
        label: &'static str,
        shortcut: Shortcut,
    },
    /// A command that the system carries out, such as Copy in the text with the focus, by its name
    System(&'static str, SystemEntry),
    /// A line that only Ubuntu shows
    OnUbuntu(&'static MenuEntry),
    /// Opens a window on Start, also while the page of the window with the focus hangs
    NewWindow,
    /// Closes every window through its page, which the Quit of the system would not do
    Quit,
    Separator,
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the id by which a chosen command is found again
///
/// # Arguments
/// - `command`: the command
///
/// # Returns
/// - the name of the command
///
/// # Example
/// - Input: `MenuCommand::CloseTab`
/// - Output: `CloseTab`
fn command_id(command: MenuCommand) -> String {
    format!("{command:?}")
}

/// - Picks the key of one system
///
/// # Arguments
/// - `shortcut`: the keys of a line
/// - `is_mac`: the keys are those of macOS
///
/// # Returns
/// - the key, or `None` for a line with no key
///
/// # Example
/// - Input: `Some(("Cmd+B", "Ctrl+B"))` and `false`
/// - Output: `Some("Ctrl+B")`
fn key_of(shortcut: Shortcut, is_mac: bool) -> Option<&'static str> {
    shortcut.map(|(mac_key, linux_key)| if is_mac { mac_key } else { linux_key })
}

/// - Lists the menus that this system builds, the hidden one of macOS last
///
/// # Arguments
/// - `is_mac`: the system is macOS
///
/// # Returns
/// - each menu as its title and its lines
///
/// # Example
/// - Input: `false`
/// - Output: File and View
fn built_menu_list(is_mac: bool) -> Vec<(&'static str, &'static [MenuEntry])> {
    let skipped_count = usize::from(!is_mac);
    let key_menu = is_mac.then_some((KEY_MENU_TITLE, KEY_MENU));
    MENU_LIST
        .into_iter()
        .skip(skipped_count)
        .chain(key_menu)
        .collect()
}

/// - Lists the lines of a menu that this system shows, with the lines for Ubuntu alone opened
///
/// # Arguments
/// - `entry_list`: the lines of the table
/// - `is_mac`: the system is macOS
///
/// # Returns
/// - the lines, in order
///
/// # Example
/// - Input: the lines of File, and `false`
/// - Output: the lines of File with the separator and **Settings…** at the end
fn shown_entry_list(entry_list: &[MenuEntry], is_mac: bool) -> Vec<&MenuEntry> {
    entry_list
        .iter()
        .filter_map(|entry| match entry {
            MenuEntry::OnUbuntu(inner) => (!is_mac).then_some(*inner),
            _ => Some(entry),
        })
        .collect()
}

/// - Lists every command of the tables, whatever system shows it
///
/// # Returns
/// - the commands that a page carries out
fn every_command() -> Vec<MenuCommand> {
    MENU_LIST
        .iter()
        .map(|(_, entry_list)| *entry_list)
        .chain([KEY_MENU])
        .flat_map(|entry_list| entry_list.iter())
        .filter_map(|entry| match entry {
            MenuEntry::Command { command, .. }
            | MenuEntry::OnUbuntu(MenuEntry::Command { command, .. }) => Some(*command),
            _ => None,
        })
        .collect()
}

/// - Writes the lines of each menu of a system as plain text, for a test to read
/// - A separator is `-`, a line with a key ends with the key in brackets, and the hidden menu of
///   macOS has `(hidden)` behind its title
///
/// # Arguments
/// - `is_mac`: the system is macOS, or Ubuntu
///
/// # Returns
/// - one line of text for each menu, such as `File: New Window (Cmd+Shift+N) | Open Folder…`
///
/// # Example
/// - Input: `false`
/// - Output: two lines, for File and View
pub(crate) fn menu_text(is_mac: bool) -> String {
    let pick = |mac_key, linux_key| if is_mac { mac_key } else { linux_key };
    built_menu_list(is_mac)
        .into_iter()
        .map(|(title, entry_list)| {
            let line_list: Vec<String> = shown_entry_list(entry_list, is_mac)
                .into_iter()
                .map(|entry| match entry {
                    MenuEntry::Command {
                        label, shortcut, ..
                    } => match key_of(*shortcut, is_mac) {
                        Some(key) => format!("{label} ({key})"),
                        None => (*label).to_owned(),
                    },
                    MenuEntry::System(label, _) => (*label).to_owned(),
                    MenuEntry::NewWindow => {
                        format!("New Window ({})", pick("Cmd+Shift+N", "Ctrl+Shift+N"))
                    }
                    MenuEntry::Quit => "Quit Folio (Cmd+Q)".to_owned(),
                    MenuEntry::Separator => "-".to_owned(),
                    MenuEntry::OnUbuntu(_) => String::new(),
                })
                .collect();
            let mark = if title == KEY_MENU_TITLE {
                " (hidden)"
            } else {
                ""
            };
            format!("{title}{mark}: {}\n", line_list.join(" | "))
        })
        .collect()
}

//////////////////////////////////////////////////////////////////////
// BUILD MENU FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Makes one line of a menu
///
/// # Arguments
/// - `app`: the program
/// - `entry`: the line
///
/// # Returns
/// - the line as Tauri takes it
///
/// # Errors
/// - the error of Tauri, such as a shortcut it cannot read
///
/// # Example
/// - Input: the command **Sidebar** on macOS
/// - Output: the line `Sidebar` with `Cmd+B`
fn bm_make_item(app: &AppHandle, entry: &MenuEntry) -> tauri::Result<Box<dyn IsMenuItem<Wry>>> {
    let is_mac = cfg!(target_os = "macos");
    let pick = |mac_key, linux_key| if is_mac { mac_key } else { linux_key };
    Ok(match entry {
        MenuEntry::Command {
            command,
            label,
            shortcut,
        } => Box::new(MenuItem::with_id(
            app,
            command_id(*command),
            label,
            true,
            key_of(*shortcut, is_mac),
        )?),
        MenuEntry::System(_, make_entry) => Box::new(make_entry(app, None)?),
        MenuEntry::OnUbuntu(inner) => bm_make_item(app, inner)?,
        MenuEntry::NewWindow => Box::new(MenuItem::with_id(
            app,
            NEW_WINDOW_ID,
            "New Window",
            true,
            Some(pick("Cmd+Shift+N", "Ctrl+Shift+N")),
        )?),
        MenuEntry::Quit => Box::new(MenuItem::with_id(
            app,
            QUIT_ID,
            "Quit Folio",
            true,
            Some("Cmd+Q"),
        )?),
        MenuEntry::Separator => Box::new(PredefinedMenuItem::separator(app)?),
    })
}

/// - Makes one menu of the bar
///
/// # Arguments
/// - `app`: the program
/// - `title`: the word in the bar
/// - `entry_list`: its lines, from the top
///
/// # Returns
/// - the menu
///
/// # Errors
/// - the error of Tauri
///
/// # Example
/// - Input: `File` and its lines
/// - Output: a menu with **Open Folder…** and **Close Tab**
fn bm_make_submenu(
    app: &AppHandle,
    title: &str,
    entry_list: &[MenuEntry],
) -> tauri::Result<Submenu<Wry>> {
    let submenu = Submenu::new(app, title, true)?;
    shown_entry_list(entry_list, cfg!(target_os = "macos"))
        .into_iter()
        .try_for_each(|entry| submenu.append(bm_make_item(app, entry)?.as_ref()))?;
    Ok(submenu)
}

/// - Builds the menu bar of this system
/// - On macOS the menu of keys comes last, and `hide_key_menu` hides it once AppKit holds the bar
///
/// # Arguments
/// - `app`: the program
///
/// # Returns
/// - the menu bar: on macOS at the top of the screen, on Ubuntu at the top of each window
///
/// # Errors
/// - the error of Tauri
///
/// # Example
/// - Input: the program on Ubuntu
/// - Output: a bar with File and View
pub(crate) fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    built_menu_list(cfg!(target_os = "macos"))
        .into_iter()
        .try_for_each(|(title, entry_list)| {
            menu.append(&bm_make_submenu(app, title, entry_list)?)
        })?;
    Ok(menu)
}

//////////////////////////////////////////////////////////////////////
// KEEP SYSTEM LINES OUT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Keeps the lines that macOS adds by itself out of every menu
/// - The values live in the memory of this process alone, so no setting on the disk changes
/// - Call it before AppKit starts, which reads them once it has the menu bar
///
/// # Example
/// - Input: a start of Folio on macOS
/// - Output: View ends with **Terminal**
#[cfg(target_os = "macos")]
#[expect(unsafe_code, reason = "registerDefaults: has no safe binding")]
pub(crate) fn keep_system_lines_out() {
    let key_list = SYSTEM_LINE_DEFAULTS.map(|(key, _)| NSString::from_str(key));
    let value_list = SYSTEM_LINE_DEFAULTS.map(|(_, value)| NSNumber::new_bool(value));
    let registered = NSDictionary::<NSString, AnyObject>::from_slices(
        &key_list.each_ref().map(|key| &**key),
        &value_list.each_ref().map(|value| -> &AnyObject { value }),
    );
    // SAFETY: every value is an NSNumber, which is a property list value, as the call asks
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&registered) };
}

//////////////////////////////////////////////////////////////////////
// HIDE KEY MENU FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Hides the menu of keys in the bar of macOS, and keeps the key of each of its lines alive
/// - AppKit honours the key of a hidden line only when the line allows it, and the menu of the
///   bar is a line too
/// - Call it on the main thread once the program is built, which gives AppKit the bar
///
/// # Example
/// - Input: the built program on macOS
/// - Output: the bar shows Folio, File, and View, and `Cmd+C` still copies
#[cfg(target_os = "macos")]
pub(crate) fn hide_key_menu() {
    let main_menu = MainThreadMarker::new()
        .and_then(|marker| NSApplication::sharedApplication(marker).mainMenu());
    let key_item = main_menu.and_then(|main_menu| {
        main_menu.itemArray().iter().find(|item| {
            item.submenu()
                .is_some_and(|menu| menu.title().to_string() == KEY_MENU_TITLE)
        })
    });
    match key_item {
        Some(key_item) => {
            if let Some(key_menu) = key_item.submenu() {
                for item in key_menu.itemArray().iter() {
                    item.setAllowsKeyEquivalentWhenHidden(true);
                }
            }
            key_item.setAllowsKeyEquivalentWhenHidden(true);
            key_item.setHidden(true);
        }
        None => tracing::error!("key_menu_not_found"),
    }
}

//////////////////////////////////////////////////////////////////////
// RECORD MENU BAR FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads the menu bar as macOS holds it, with the lines the system added, hidden ones too
/// - Brings each menu up to date first, as AppKit does before it shows one
///
/// # Returns
/// - each menu as `Title: lines`, a hidden menu or line with `(hidden)` behind its title, the
///   menus joined by ` / `, or `None` off the main thread or with no menu
///
/// # Example
/// - Input: the running program
/// - Output: `Folio: Settings… | - | Quit Folio / File: ... / Keys (hidden): Undo | ...`
#[cfg(all(debug_assertions, target_os = "macos"))]
fn rmb_read_menu_bar() -> Option<String> {
    let main_menu = NSApplication::sharedApplication(MainThreadMarker::new()?).mainMenu()?;
    let mark = |is_hidden: bool| if is_hidden { " (hidden)" } else { "" };
    let menu_list: Vec<String> = main_menu
        .itemArray()
        .iter()
        .filter_map(|bar_item| {
            let menu = bar_item.submenu()?;
            menu.update();
            let line_list: Vec<String> = menu
                .itemArray()
                .iter()
                .map(|item| {
                    if item.isSeparatorItem() {
                        "-".to_owned()
                    } else {
                        format!("{}{}", item.title(), mark(item.isHidden()))
                    }
                })
                .collect();
            Some(format!(
                "{}{}: {}",
                menu.title(),
                mark(bar_item.isHidden()),
                line_list.join(" | ")
            ))
        })
        .collect();
    Some(menu_list.join(" / "))
}

/// - Writes the menu bar to a file each time it changes, for a test to read
///
/// # Arguments
/// - `app`: the program
/// - `path`: the file, which gets one line of text for each change
///
/// # Example
/// - Input: a walk that opens a second window
/// - Output: a file with one line, since the bar never changed
#[cfg(all(debug_assertions, target_os = "macos"))]
pub(crate) fn record_menu_bar(app: &AppHandle, path: PathBuf) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let mut last_text = String::new();
        loop {
            tokio::time::sleep(MENU_READ_PAUSE).await;
            let sender = sender.clone();
            let is_asked = app.run_on_main_thread(move || {
                // The reader waits for each answer, so the channel has room
                let _ = sender.try_send(rmb_read_menu_bar());
            });
            let Some(answer) = receiver.recv().await.filter(|_| is_asked.is_ok()) else {
                break;
            };
            if let Some(text) = answer.filter(|text| *text != last_text) {
                let written = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)
                    .and_then(|mut file| writeln!(file, "{text}"));
                if let Err(err) = written {
                    tracing::error!(error = %err, "menu_bar_not_recorded");
                }
                last_text = text;
            }
        }
    });
}

//////////////////////////////////////////////////////////////////////
// PASS MENU EVENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Opens a window, quits, or passes a chosen command to the page of the window with the focus
///
/// # Arguments
/// - `app`: the program
/// - `bridge`: sends the command to the page, and serves a new window
/// - `closer`: closes the windows at Quit
/// - `event`: names the chosen line
///
/// # Example
/// - Input: `Cmd+F`, the key of the hidden line **Find**
/// - Output: the page gets the notice `menu_command` with `find`
pub(crate) fn pass_menu_event(
    app: &AppHandle,
    bridge: &Bridge,
    closer: &Closer,
    event: &MenuEvent,
) {
    tracing::info!(id = %event.id().0, "menu_chosen");
    if event.id() == QUIT_ID {
        closer.request_close_all(app);
    } else if event.id() == NEW_WINDOW_ID {
        request_window(app, bridge, FirstView::Start, None);
    } else {
        let command = every_command()
            .into_iter()
            .find(|command| *event.id() == command_id(*command));
        let window = app
            .webview_windows()
            .into_values()
            .find(|window| window.is_focused().unwrap_or(false));
        if let (Some(command), Some(window)) = (command, window) {
            bridge.send_notice(window.label(), &Notice::MenuCommand { command });
        }
    }
}
