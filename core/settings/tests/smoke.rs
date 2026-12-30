//! smoke.rs — runs the settings store against real files in temporary folders
//! - No test reads or writes the operator's own settings

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{fs, process::Command};

use settings::{
    DEFAULT_FONT, DEFAULT_FONT_SIZE, Error, MAX_FONT_SIZE, MAX_RECENT_FOLDER_COUNT, MIN_FONT_SIZE,
    NotebookChoice, RecentFolder, SETTINGS_FOLDER_VAR, Settings, SettingsStore, list_fonts,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Set in the second run of this test program, which then saves through the default store
const CHILD_VAR: &str = "FOLIO_SETTINGS_TEST_CHILD";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Builds one recent folder
///
/// # Arguments
/// - `path`: the folder's path
/// - `host`: the server's name, or `None` for this computer
///
/// # Returns
/// - the folder
///
/// # Example
/// - Input: `recent("/a", None)`
/// - Output: the local folder `/a`
fn recent(path: &str, host: Option<&str>) -> RecentFolder {
    RecentFolder {
        path: path.to_owned(),
        host: host.map(str::to_owned),
    }
}

//////////////////////////////////////////////////////////////////////
// SETTINGS TESTS
//////////////////////////////////////////////////////////////////////

/// - A saved folder comes back from a second store, and only one file is left
///
/// # Example
/// - Input: one remote folder typed with a user name
/// - Output: the run logs `round_trip` with 1 folder
#[test]
fn saved_folder_reads_back() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let folder = temp.path().join("new");
    let store = SettingsStore::new(&folder);
    assert_eq!(
        store.load(),
        Settings::default(),
        "no file should give the defaults"
    );
    store
        .add_recent_folder(recent("/srv/site", Some("me@example-host")))
        .expect("the folder should be saved");
    let saved = SettingsStore::new(&folder).load();
    tracing::info!(folder_count = saved.recent_folder_list.len(), "round_trip");
    assert_eq!(
        saved.recent_folder_list,
        [recent("/srv/site", Some("example-host"))],
        "the folder should read back without the user name"
    );
    assert_eq!(saved.font_size, 14, "the default size should be kept");
    let file_count = fs::read_dir(&folder)
        .expect("the folder should list")
        .count();
    assert_eq!(file_count, 1, "no temporary file should be left");
}

/// - A damaged file gives the defaults, and the next save replaces it
///
/// # Example
/// - Input: files that are not JSON, have no version, or hold a wrong type
/// - Output: the run logs `settings_file_damaged` for each
#[test]
fn damaged_file_gives_defaults() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    for content in ["not json", "{}", r#"{"version":1,"font_size":"big"}"#] {
        fs::write(temp.path().join("settings.json"), content).expect("the file should be written");
        assert_eq!(
            store.load(),
            Settings::default(),
            "{content} should count as damaged"
        );
    }
    let saved = store
        .add_recent_folder(recent("/a", None))
        .expect("a damaged file should be replaced");
    assert_eq!(store.load(), saved, "the new file should read back");
}

/// - The list keeps the newest 10 folders, and a folder opened again moves up
///
/// # Example
/// - Input: 12 local folders, then the fifth again, then the same path on a server
/// - Output: the run logs `limit_checked` with 10 folders
#[test]
fn recent_list_keeps_ten() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    for index in 0..12 {
        store
            .add_recent_folder(recent(&format!("/f{index}"), None))
            .expect("the folder should be saved");
    }
    store
        .add_recent_folder(recent("/f5", None))
        .expect("the folder should be saved");
    let saved = store
        .add_recent_folder(recent("/f5", Some("example-host")))
        .expect("the folder should be saved");
    let list = saved.recent_folder_list;
    tracing::info!(folder_count = list.len(), "limit_checked");
    assert_eq!(
        list.len(),
        MAX_RECENT_FOLDER_COUNT,
        "the list should stop at 10"
    );
    assert_eq!(
        list[..3],
        [
            recent("/f5", Some("example-host")),
            recent("/f5", None),
            recent("/f11", None)
        ],
        "the newest folder should be first, listed once per machine"
    );
}

/// - A recent folder comes off the list, the whole list clears, the file keeps the change, and
///   the folder of a row is never touched
///
/// # Example
/// - Input: a list of a, b, c, and a real folder; b removed, an unlisted row removed, all cleared
/// - Output: the run logs `recent_removal_checked`, and the real folder holds its file
#[test]
fn recent_folder_comes_off() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let kept = temp.path().join("kept");
    fs::create_dir(&kept).expect("the kept folder should be made");
    fs::write(kept.join("note.txt"), b"mine").expect("the kept file should be written");
    let store = SettingsStore::new(&temp.path().join("settings"));
    let kept_path = kept.to_string_lossy().into_owned();
    for path in ["/c", "/b", "/a", kept_path.as_str()] {
        store
            .add_recent_folder(recent(path, None))
            .expect("the folder should be saved");
    }

    let after = store
        .remove_recent_folder(&recent("/b", None))
        .expect("the folder should come off the list");
    let paths: Vec<&str> = after
        .recent_folder_list
        .iter()
        .map(|folder| folder.path.as_str())
        .collect();
    assert_eq!(paths, [kept_path.as_str(), "/a", "/c"], "only /b goes");
    let same = store
        .remove_recent_folder(&recent("/a", Some("web-01")))
        .expect("an unlisted row should change nothing");
    assert_eq!(same, after, "the same path on a server is another row");
    assert_eq!(
        SettingsStore::new(&temp.path().join("settings")).load(),
        after,
        "a second store should read the same list"
    );

    let cleared = store.clear_recent_folders().expect("the list should clear");
    assert!(cleared.recent_folder_list.is_empty(), "the list is empty");
    assert_eq!(
        fs::read(kept.join("note.txt")).expect("the kept file should still be there"),
        b"mine",
        "the folder of a row is never touched"
    );
    tracing::info!(
        folder_count = cleared.recent_folder_list.len(),
        "recent_removal_checked"
    );
}

/// - A file of a later format is left as it is
///
/// # Example
/// - Input: a file with `"version": 2`
/// - Output: the save fails with `NewerVersion`
#[test]
fn newer_file_is_not_replaced() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let file_path = temp.path().join("settings.json");
    let content = r#"{"version":2,"theme":"x"}"#;
    fs::write(&file_path, content).expect("the file should be written");
    let store = SettingsStore::new(temp.path());
    assert_eq!(
        store.load(),
        Settings::default(),
        "a newer file should give defaults"
    );
    let outcome = store.add_recent_folder(recent("/a", None));
    assert!(
        matches!(outcome, Err(Error::NewerVersion { version: 2, .. })),
        "the save should be refused: {outcome:?}"
    );
    let kept = fs::read_to_string(&file_path).expect("the file should read");
    assert_eq!(kept, content, "the newer file should be untouched");
}

/// - The variable moves the folder of the default store
/// - A second run of this test program gets the variable, since a test must not set its own
///
/// # Example
/// - Input: `FOLIO_SETTINGS_DIR` naming a temporary folder
/// - Output: `settings.json` appears there
#[test]
fn variable_moves_default_folder() {
    sysconf::init_logging();
    if std::env::var_os(CHILD_VAR).is_some() {
        SettingsStore::open_default()
            .expect("the named folder should be used")
            .add_recent_folder(recent("/a", None))
            .expect("the folder should be saved");
        return;
    }
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let status = Command::new(std::env::current_exe().expect("the test program has a path"))
        .args(["--exact", "variable_moves_default_folder"])
        .env(CHILD_VAR, "1")
        .env(SETTINGS_FOLDER_VAR, temp.path())
        .status()
        .expect("the second run should start");
    assert!(status.success(), "the second run should pass");
    assert!(
        temp.path().join("settings.json").is_file(),
        "the file should be in the named folder"
    );
}

/// - A chosen font and size come back from a second store, and the recent folders stay
///
/// # Example
/// - Input: one folder, then the font `Menlo` and the size `16`
/// - Output: the run logs `font_saved`, and a second store reads the same three values
#[test]
fn font_choices_are_saved() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    assert_eq!(
        (store.load().font, store.load().font_size),
        (DEFAULT_FONT.to_owned(), DEFAULT_FONT_SIZE),
        "a first run should show the defaults of the screen design"
    );
    store
        .add_recent_folder(recent("/a", None))
        .expect("the folder should be saved");
    store.set_font("Menlo").expect("the font should be saved");
    let saved = store.set_font_size(16).expect("the size should be saved");
    let second = SettingsStore::new(temp.path()).load();
    tracing::info!(font = %saved.font, font_size = saved.font_size, "font_saved");
    assert_eq!(saved, second, "the answer should be what the file holds");
    assert_eq!(
        (
            second.font.as_str(),
            second.font_size,
            second.recent_folder_list
        ),
        ("Menlo", 16, vec![recent("/a", None)]),
        "the font, the size, and the folder should all be kept"
    );
    for font_size in [MIN_FONT_SIZE, MAX_FONT_SIZE] {
        let edge = store
            .set_font_size(font_size)
            .expect("the ends of the range should be accepted");
        assert_eq!(edge.font_size, font_size, "the edge should be kept");
    }
}

/// - The light page comes back from a second store, and a file written before the page mode existed shows the dark page
///
/// # Example
/// - Input: the size `16`, then the light page; then a file with no `page_light`
/// - Output: the run logs `page_light_saved`, a second store reads the light page and the size, and the old file reads dark
#[test]
fn page_light_is_saved() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    assert!(
        !store.load().page_light,
        "a first run should show the dark page"
    );
    store.set_font_size(16).expect("the size should be saved");
    let saved = store
        .set_page_light(true)
        .expect("the light page should be saved");
    let second = SettingsStore::new(temp.path()).load();
    tracing::info!(page_light = second.page_light, "page_light_saved");
    assert_eq!(saved, second, "the answer should be what the file holds");
    assert_eq!(
        (second.page_light, second.font_size),
        (true, 16),
        "the light page and the size should both be kept"
    );
    let dark = store
        .set_page_light(false)
        .expect("the dark page should be saved");
    assert!(!dark.page_light, "the dark page should be kept");
    fs::write(
        temp.path().join("settings.json"),
        r#"{"version":1,"font":"Menlo","font_size":12,"recent_folder_list":[]}"#,
    )
    .expect("the file should be written");
    let old = store.load();
    assert_eq!(
        (old.font.as_str(), old.font_size, old.page_light),
        ("Menlo", 12, false),
        "an older file should keep its choices and show the dark page"
    );
}

/// - Hidden contents come back from a second store, and a file with no `contents_shown` shows them
///
/// # Example
/// - Input: hide the contents; then a file with no `contents_shown`
/// - Output: the run logs `contents_shown_saved`, a second store reads them hidden, and the old file shows them
#[test]
fn contents_choice_is_saved() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    assert!(
        store.load().contents_shown,
        "a first run should show the contents"
    );
    let saved = store
        .set_contents_shown(false)
        .expect("the hidden contents should be saved");
    let second = SettingsStore::new(temp.path()).load();
    tracing::info!(
        contents_shown = second.contents_shown,
        "contents_shown_saved"
    );
    assert_eq!(saved, second, "the answer should be what the file holds");
    assert!(!second.contents_shown, "the contents should stay hidden");
    fs::write(
        temp.path().join("settings.json"),
        r#"{"version":1,"font":"Menlo","font_size":12,"page_light":true,"recent_folder_list":[]}"#,
    )
    .expect("the file should be written");
    let old = store.load();
    assert_eq!(
        (old.page_light, old.contents_shown),
        (true, true),
        "an older file should keep its page mode and show the contents"
    );
}

/// - The environment picked for a notebook is kept by host and path, and a new pick replaces it
///
/// # Example
/// - Input: two picks for one notebook here, and one for the same path on a server
/// - Output: the run logs `notebook_choice` with 2 choices
#[test]
fn notebook_choice_is_kept_by_host_and_path() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    let pick = |host: Option<&str>, environment_folder: &str| NotebookChoice {
        host: host.map(str::to_owned),
        notebook_path: "/srv/research/a.ipynb".to_owned(),
        environment_folder: environment_folder.to_owned(),
    };
    for choice in [
        pick(None, "/srv/research"),
        pick(Some("me@example-host"), "/srv/other"),
        pick(None, "/srv"),
    ] {
        store
            .set_notebook_choice(choice)
            .expect("the choice should be saved");
    }
    let saved = SettingsStore::new(temp.path());
    let choice_count = saved.load().notebook_choice_list.len();
    tracing::info!(choice_count, "notebook_choice");
    assert_eq!(
        choice_count, 2,
        "a new pick should take the place of the old"
    );
    assert_eq!(
        saved
            .notebook_choice(None, "/srv/research/a.ipynb")
            .as_deref(),
        Some("/srv"),
        "the last pick here should come back"
    );
    assert_eq!(
        saved
            .notebook_choice(Some("example-host"), "/srv/research/a.ipynb")
            .as_deref(),
        Some("/srv/other"),
        "the pick on the server should come back without the user name"
    );
    assert_eq!(
        saved.notebook_choice(None, "/srv/research/b.ipynb"),
        None,
        "another notebook should have no choice"
    );
    assert!(
        matches!(
            saved.set_notebook_choice(pick(None, "relative")),
            Err(Error::BadNotebookChoice { .. })
        ),
        "a relative folder should be refused"
    );
}

/// - A font or a size that is not allowed is refused, and the file stays as it was
///
/// # Example
/// - Input: names with a quote, a brace, a semicolon, a line break, and a length of 101, and sizes 9 and 25
/// - Output: the run logs `choice_refused` for each, and no file is made
#[test]
fn bad_choices_are_refused() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    let long_name = "x".repeat(101);
    for font in [
        "",
        " ",
        " Menlo",
        "Menlo ",
        "a\"b",
        "a'b",
        "a;b",
        "a{b}",
        "a\nb",
        "a\\b",
        "a</style>b",
        "url(x)",
        "a,b",
        "a:b",
        &long_name,
    ] {
        let outcome = store.set_font(font);
        tracing::info!(font, outcome = ?outcome, "choice_refused");
        assert!(
            matches!(outcome, Err(Error::BadFont { .. })),
            "{font:?} should be refused: {outcome:?}"
        );
    }
    for font_size in [0, 9, 25, 255] {
        let outcome = store.set_font_size(font_size);
        assert!(
            matches!(
                outcome,
                Err(Error::BadFontSize {
                    min: 10,
                    max: 24,
                    ..
                })
            ),
            "the size {font_size} should be refused: {outcome:?}"
        );
    }
    assert!(
        !temp.path().join("settings.json").exists(),
        "a refused choice should leave no file"
    );
    store
        .set_font(&"x".repeat(100))
        .expect("the longest name should be accepted");
}

/// - A file with a font or a size that is not allowed keeps its other values
///
/// # Example
/// - Input: a file with the font `a;b`, the size `99`, and one folder
/// - Output: the default font and size, and the same folder
#[test]
fn unfit_choices_in_the_file_give_defaults() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let file_path = temp.path().join("settings.json");
    let store = SettingsStore::new(temp.path());
    let folders = r#""recent_folder_list":[{"path":"/a","host":null}]"#;
    fs::write(
        &file_path,
        format!(r#"{{"version":1,"font":"a;b","font_size":99,{folders}}}"#),
    )
    .expect("the file should be written");
    let loaded = store.load();
    assert_eq!(
        (
            loaded.font.as_str(),
            loaded.font_size,
            loaded.recent_folder_list
        ),
        (DEFAULT_FONT, DEFAULT_FONT_SIZE, vec![recent("/a", None)]),
        "a bad font and a bad size should give the defaults and keep the folder"
    );
    fs::write(
        &file_path,
        format!(r#"{{"version":1,"font":"Menlo","font_size":9,{folders}}}"#),
    )
    .expect("the file should be written");
    let loaded = store.load();
    assert_eq!(
        (loaded.font.as_str(), loaded.font_size),
        ("Menlo", DEFAULT_FONT_SIZE),
        "a good font should stay when only the size is bad"
    );
    let newer = r#"{"version":2,"font":"Menlo"}"#;
    fs::write(&file_path, newer).expect("the file should be written");
    let outcome = store.set_font("Monaco");
    assert!(
        matches!(outcome, Err(Error::NewerVersion { version: 2, .. })),
        "a newer file should not be changed: {outcome:?}"
    );
    assert_eq!(
        fs::read_to_string(&file_path).expect("the file should read"),
        newer,
        "the newer file should be untouched"
    );
}

/// - Two windows that save at once lose nothing of each other
///
/// # Example
/// - Input: one thread adds 20 folders while another sets the size 40 times
/// - Output: the file holds the newest 10 folders and the last size
#[test]
fn two_windows_lose_nothing() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for number in 0..20 {
                store
                    .add_recent_folder(recent(&format!("/folder{number}"), None))
                    .expect("a folder should be saved");
            }
        });
        scope.spawn(|| {
            for number in 0..40_u8 {
                store
                    .set_font_size(10 + number % 2)
                    .expect("a size should be saved");
            }
        });
    });
    let loaded = store.load();
    tracing::info!(
        folder_count = loaded.recent_folder_list.len(),
        "windows_done"
    );
    assert_eq!(
        loaded.recent_folder_list.first(),
        Some(&recent("/folder19", None)),
        "the newest folder should be first"
    );
    assert_eq!(
        loaded.recent_folder_list.len(),
        MAX_RECENT_FOLDER_COUNT,
        "the newest folders should all be kept"
    );
    assert_eq!(loaded.font_size, 11, "the last size should be kept");
}

/// - The list of fonts starts with the font of Folio, repeats none, and holds only names that can be set
///
/// # Example
/// - Input: a Mac with `Menlo` installed
/// - Output: the run logs `fonts_listed` with the count, and every name is accepted by `set_font`
#[test]
fn font_list_gives_names_that_can_be_set() {
    sysconf::init_logging();
    let font_list = list_fonts();
    tracing::info!(font_count = font_list.len(), "fonts_listed");
    assert_eq!(
        font_list.first().map(String::as_str),
        Some(DEFAULT_FONT),
        "the font of Folio should come first"
    );
    let mut sorted = font_list.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(
        sorted.len(),
        font_list.len(),
        "no family should appear twice"
    );
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let store = SettingsStore::new(temp.path());
    for font in &font_list {
        let outcome = store.set_font(font);
        assert!(outcome.is_ok(), "{font:?} should be accepted: {outcome:?}");
    }
}
