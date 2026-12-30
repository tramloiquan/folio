//! smoke_entry_path.rs — checks which paths and links stay inside the open folder

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use folder_source::{EntryPath, Error};

//////////////////////////////////////////////////////////////////////
// FOLDER SOURCE TESTS
//////////////////////////////////////////////////////////////////////

/// - A path that could mean another place is refused
///
/// # Example
/// - Input: `docs/a.md`, then paths with `..`, a leading `/`, and a zero byte
/// - Output: the run logs `path_refused` for each but the first
#[test]
fn unsafe_path_is_refused() {
    sysconf::init_logging();
    let path = EntryPath::parse("docs/a.md").expect("a plain path should be accepted");
    assert_eq!(path.as_str(), "docs/a.md", "the text should be kept");
    let top = EntryPath::parse("").expect("the empty path should mean the folder itself");
    assert_eq!(top, EntryPath::default(), "the top should be the default");
    for text in ["/etc", "..", "a/../b", "./a", "a//b", "a/", "a\0b"] {
        let outcome = EntryPath::parse(text);
        tracing::info!(text = ?text, outcome = ?outcome, "path_refused");
        assert!(
            matches!(outcome, Err(Error::BadPath { .. })),
            "{text:?} should be refused"
        );
    }
    assert!(
        path.join("../b").is_err(),
        "a name that holds a slash should be refused"
    );
}

/// - A link inside a file is found from the file's folder, and may not climb out
///
/// # Example
/// - Input: `../img/a.png` in `docs/notes.md`
/// - Output: the run logs `link_resolved path=img/a.png`
#[test]
fn link_resolves_inside_folder() {
    sysconf::init_logging();
    let file = EntryPath::parse("docs/notes.md").expect("a plain path should be accepted");
    for (link, expected) in [
        ("a.png", "docs/a.png"),
        ("./img/a.png", "docs/img/a.png"),
        ("../img/a.png", "img/a.png"),
        ("/img/a.png", "img/a.png"),
    ] {
        let path = file
            .resolve_link(link)
            .expect("the link stays in the folder");
        tracing::info!(link, path = %path, "link_resolved");
        assert_eq!(path.as_str(), expected, "{link} should resolve");
    }
    for link in ["../../secret.png", "/../secret.png"] {
        assert!(
            matches!(file.resolve_link(link), Err(Error::OutsideFolder { .. })),
            "{link} should be refused"
        );
    }
}

/// - The folder, the name, and the place of a path tell where an entry sits
///
/// # Example
/// - Input: `docs/a/b.md`
/// - Output: the parent `docs/a`, the name `b.md`, and inside `docs` but not inside `doc`
#[test]
fn parent_name_and_place() {
    sysconf::init_logging();
    let path = EntryPath::parse("docs/a/b.md").expect("a plain path should be accepted");
    let top = EntryPath::default();
    assert_eq!(
        path.parent().map(|parent| parent.to_string()),
        Some("docs/a".to_owned()),
        "the parent drops the last name"
    );
    assert_eq!(path.name(), Some("b.md"), "the name is the last part");
    assert_eq!(
        EntryPath::parse("a.md").expect("a plain path").parent(),
        Some(top.clone()),
        "a name at the top has the open folder as its parent"
    );
    assert_eq!(
        (top.parent(), top.name()),
        (None, None),
        "the top has neither"
    );
    for (folder, is_inside) in [
        ("", true),
        ("docs", true),
        ("docs/a/b.md", true),
        ("doc", false),
    ] {
        let folder = EntryPath::parse(folder).expect("a plain path should be accepted");
        assert_eq!(path.is_inside(&folder), is_inside, "{path} inside {folder}");
    }
}
