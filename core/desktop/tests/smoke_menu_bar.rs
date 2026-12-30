//! smoke_menu_bar.rs — reads the lines of the menu bar on both systems from the real program
//! - The program prints the lines of one system and ends, so no window opens and no store is read

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::process::Command;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The lines that the right-click menus, the switch of the Markdown tab, the toolbars, and the
/// sidebar carry, and that no shown menu holds
const REMOVED_LINE_LIST: [&str; 13] = [
    "New File",
    "New Folder",
    "Rename",
    "Delete",
    "Page",
    "Side by Side",
    "Source",
    "Files",
    "Light Page",
    "Open in Browser",
    "Go to Page",
    "Zoom In",
    "Zoom Out",
];

/// The hidden menu of macOS: every key it carries works with no line in sight
const KEY_MENU_LINES: [&str; 17] = [
    "Undo (Cmd+Z)",
    "Redo (Cmd+Shift+Z)",
    "Cut",
    "Copy",
    "Paste",
    "Select All",
    "Find (Cmd+F)",
    "Replace (Cmd+Alt+F)",
    "Search in Folder (Cmd+Shift+F)",
    "Files (Cmd+Shift+E)",
    "Go to Page (Ctrl+G)",
    "Zoom In (Cmd+=)",
    "Zoom Out (Cmd+-)",
    "Hide Folio",
    "Hide Others",
    "Show All",
    "Enter Full Screen",
];

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts the built program in its menu mode for one system
///
/// # Arguments
/// - `system`: `macos` or `ubuntu`
///
/// # Returns
/// - the menus, each as its title and its lines
///
/// # Example
/// - Input: `ubuntu`
/// - Output: `[("File", [..]), ("View", [..])]`
fn read_menu_list(system: &str) -> Vec<(String, Vec<String>)> {
    let output = Command::new(env!("CARGO_BIN_EXE_folio"))
        .env("FOLIO_TEST_MENU", system)
        .output()
        .expect("the program should start in its menu mode");
    assert!(output.status.success(), "the menu mode should end with 0");
    String::from_utf8(output.stdout)
        .expect("the menu text should be UTF-8")
        .lines()
        .map(|line| {
            let (title, rest) = line
                .split_once(": ")
                .expect("a menu line should hold its title");
            let entry_list = rest.split(" | ").map(str::to_owned).collect();
            (title.to_owned(), entry_list)
        })
        .collect()
}

/// - Finds the lines of one menu
///
/// # Arguments
/// - `menu_list`: every menu of a system
/// - `title`: the menu
///
/// # Returns
/// - its lines, with the key of each in brackets
fn lines_of<'a>(menu_list: &'a [(String, Vec<String>)], title: &str) -> &'a [String] {
    &menu_list
        .iter()
        .find(|(name, _)| name == title)
        .unwrap_or_else(|| panic!("the bar should hold the menu {title}"))
        .1
}

/// - Checks that no line of a shown menu is one of those that other places carry, key or no key
///
/// # Arguments
/// - `menu_list`: every menu of a system
fn assert_removed_lines_gone(menu_list: &[(String, Vec<String>)]) {
    let shown_list = menu_list
        .iter()
        .filter(|(title, _)| !title.ends_with("(hidden)"));
    for (title, entry_list) in shown_list {
        for entry in entry_list {
            let name = entry.split(" (").next().unwrap_or(entry);
            let name = name.split(" [").next().unwrap_or(name);
            assert!(
                !REMOVED_LINE_LIST.contains(&name),
                "{title} should not hold {name}"
            );
        }
    }
}

/// - Checks that no menu starts or ends with a separator, and no two separators stand together
///
/// # Arguments
/// - `menu_list`: every menu of a system
fn assert_separators_right(menu_list: &[(String, Vec<String>)]) {
    for (title, entry_list) in menu_list {
        assert_ne!(
            entry_list.first().map(String::as_str),
            Some("-"),
            "{title} should not start with a separator"
        );
        assert_ne!(
            entry_list.last().map(String::as_str),
            Some("-"),
            "{title} should not end with a separator"
        );
        assert!(
            entry_list
                .windows(2)
                .all(|pair| pair[0] != "-" || pair[1] != "-"),
            "{title} should hold no two separators together"
        );
    }
}

//////////////////////////////////////////////////////////////////////
// DESKTOP TESTS
//////////////////////////////////////////////////////////////////////

/// - Reads the menu bar of macOS: Settings… and Quit in the Folio menu, no Edit menu, View with
///   Sidebar and Terminal alone, and a hidden menu that carries every other key
///
/// # Example
/// - Input: the program with `FOLIO_TEST_MENU=macos`
/// - Output: the log shows `menu_read` with four menus, the last one hidden, and the test passes
#[test]
fn macos_menus_hold_the_short_lists() {
    sysconf::init_logging();
    let menu_list = read_menu_list("macos");
    tracing::info!(menu_count = menu_list.len(), "menu_read");
    let titles: Vec<&str> = menu_list.iter().map(|(title, _)| title.as_str()).collect();
    assert_eq!(
        titles,
        ["Folio", "File", "View", "Keys (hidden)"],
        "the bar of macOS has no Edit menu, and its menu of keys is hidden"
    );
    assert_eq!(
        lines_of(&menu_list, "Folio"),
        ["Settings… (Cmd+,)", "-", "Quit Folio (Cmd+Q)"],
        "the Folio menu holds Settings… and Quit"
    );
    assert_eq!(
        lines_of(&menu_list, "File"),
        [
            "New Window (Cmd+Shift+N)",
            "Open Folder…",
            "Connect to Server…",
            "-",
            "Go to File… (Cmd+P)",
            "-",
            "Close Tab (Cmd+W)",
        ],
        "File holds no file action and no Settings…"
    );
    assert_eq!(
        lines_of(&menu_list, "View"),
        ["Sidebar (Cmd+B)", "Terminal (Ctrl+`)"],
        "View holds the two panels alone"
    );
    assert_eq!(
        lines_of(&menu_list, "Keys (hidden)"),
        KEY_MENU_LINES,
        "the hidden menu carries every key of a line that is not shown"
    );
    assert_removed_lines_gone(&menu_list);
    assert_separators_right(&menu_list);
}

/// - Reads the menu bar of Ubuntu: no Folio menu, no Edit menu, Settings… ends File with `Ctrl+,`,
///   and View holds Sidebar and Terminal alone
///
/// # Example
/// - Input: the program with `FOLIO_TEST_MENU=ubuntu`
/// - Output: the log shows `menu_read` with two menus, and the test passes
#[test]
fn ubuntu_menus_hold_the_short_lists() {
    sysconf::init_logging();
    let menu_list = read_menu_list("ubuntu");
    tracing::info!(menu_count = menu_list.len(), "menu_read");
    let titles: Vec<&str> = menu_list.iter().map(|(title, _)| title.as_str()).collect();
    assert_eq!(
        titles,
        ["File", "View"],
        "Ubuntu has no Folio and no Edit menu"
    );
    assert_eq!(
        lines_of(&menu_list, "File"),
        [
            "New Window (Ctrl+Shift+N)",
            "Open Folder…",
            "Connect to Server…",
            "-",
            "Go to File… (Ctrl+P)",
            "-",
            "Close Tab (Ctrl+W)",
            "-",
            "Settings… (Ctrl+,)",
        ],
        "Settings… stays at the end of File"
    );
    assert_eq!(
        lines_of(&menu_list, "View"),
        ["Sidebar (Ctrl+B)", "Terminal (Ctrl+`)"],
        "View is the same as on macOS"
    );
    assert_removed_lines_gone(&menu_list);
    assert_separators_right(&menu_list);
}
