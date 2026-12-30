//! smoke_browser_copies.rs — writes real copies into temporary folders and opens them with `true`

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, File},
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
    time::{Duration, SystemTime},
};

use browser_copies::{BrowserCopies, Error, MAX_PAGE_BYTE_COUNT, Opener};

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes a file whose last change lies the given hours back
///
/// # Arguments
/// - `path`: the file
/// - `age_hours`: how old it is
///
/// # Example
/// - Input: `a.html` and `25`
/// - Output: a file from yesterday
fn write_aged(path: &Path, age_hours: u64) {
    fs::write(path, "x").expect("the file should be written");
    File::options()
        .write(true)
        .open(path)
        .expect("the file should open")
        .set_modified(SystemTime::now() - Duration::from_secs(age_hours * 60 * 60))
        .expect("the time should be set");
}

//////////////////////////////////////////////////////////////////////
// BROWSER COPIES TESTS
//////////////////////////////////////////////////////////////////////

/// - A page has the core's head before the body, and only the operator can read it
///
/// # Example
/// - Input: a title with `<`, and a heading with a picture, as the dark and as the light page
/// - Output: the run logs `copy_written` and `light_copy_written`
#[tokio::test]
async fn open_page_writes_policy_before_body() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let folder = temp.path().join("copies");
    let copies = BrowserCopies::new(&folder, Opener::new("true"));
    let body = "<h1>Ghi chú</h1><img src=\"data:image/png;base64,AA==\">";
    let path = copies
        .open_page("a</title><b>.md", body.to_owned(), false)
        .await
        .expect("the page should be written and opened");
    let page = fs::read_to_string(&path).expect("the copy should read");
    tracing::info!(path = %path.display(), "copy_written");
    let policy_at = page
        .find("default-src 'none'")
        .expect("the policy is there");
    let body_at = page.find(body).expect("a harmless body stays as it is");
    assert!(
        policy_at < body_at,
        "the policy should stand before the body"
    );
    assert!(
        page.contains("<title>a&lt;/title&gt;&lt;b&gt;.md</title>"),
        "the title should be text"
    );
    let mode_of = |path: &Path| {
        fs::metadata(path)
            .expect("the entry should be there")
            .permissions()
            .mode()
            & 0o777
    };
    assert_eq!(mode_of(&path), 0o600, "only the operator reads the copy");
    assert_eq!(
        mode_of(&folder),
        0o700,
        "only the operator opens the folder"
    );
    assert_eq!(
        path.parent(),
        Some(folder.as_path()),
        "Folio picks the place"
    );
    assert!(
        page.contains("background:#16171c") && page.contains("@media print"),
        "a dark copy should start dark and print light"
    );
    let light_path = copies
        .open_page("notes.md", body.to_owned(), true)
        .await
        .expect("the light page should be written and opened");
    let light_page = fs::read_to_string(&light_path).expect("the copy should read");
    tracing::info!(path = %light_path.display(), "light_copy_written");
    assert!(
        light_page.contains("background:#111216") && light_page.contains("background:#fff"),
        "a light copy should start on its dark margin and print on white"
    );
}

/// - A page of a remote file, whose pictures the front end put inside its body, is written whole
/// - The policy lets the browser show only those pictures, so it needs no way to the server
///
/// # Example
/// - Input: a body with two pictures of 3 MB each as `data:` addresses, and one web picture
/// - Output: the run logs `copy_written` with a byte count over 6 MB
#[tokio::test]
async fn open_page_keeps_pictures_of_remote_file() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let copies = BrowserCopies::new(temp.path(), Opener::new("true"));
    let picture = format!("data:image/png;base64,{}", "iVBORw0K".repeat(390_000));
    let body = format!(
        "<h1>Server notes</h1><img src=\"{picture}\" alt=\"one\"><p>text</p>\
         <img src=\"{picture}\" alt=\"two\"><img src=\"https://example.invalid/a.png\" alt=\"web\">"
    );
    let path = copies
        .open_page("notes.md", body.clone(), false)
        .await
        .expect("a page with large pictures should be written");
    let page = fs::read_to_string(&path).expect("the copy should read");
    tracing::info!(byte_count = page.len(), "copy_written");
    assert!(
        page.contains(&body),
        "the body with its pictures stays whole"
    );
    assert!(
        page.contains("img-src data:;"),
        "only pictures inside the page may show"
    );
}

/// - A hostile body keeps the policy, and its tags that could leave the page become text
///
/// # Example
/// - Input: a body that closes the head, opens a new one, and adds `meta` and `link` tags
/// - Output: the run logs `copy_written`, and the only `meta` tags are the core's
#[tokio::test]
async fn open_page_holds_against_hostile_body() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let copies = BrowserCopies::new(temp.path(), Opener::new("true"));
    let body = "</body></html><head>\
        <META http-equiv=\"Content-Security-Policy\" content=\"default-src *\"></head>\
        <meta\nhttp-equiv=refresh content=\"0;url=https://example.invalid/\">\
        <svg><Meta/http-equiv=refresh></svg>\
        <link rel=preconnect href=//example.invalid><base href=//example.invalid/>\
        <iframe srcdoc=\"&lt;meta&gt;\"></iframe><!--<metadata>";
    let path = copies
        .open_page("x", body.to_owned(), false)
        .await
        .expect("the page should be written");
    let page = fs::read_to_string(&path)
        .expect("the copy should read")
        .to_ascii_lowercase();
    tracing::info!(path = %path.display(), "copy_written");
    let (head, rest) = page
        .split_once("<body>")
        .expect("the core's body tag is there");
    assert!(
        head.contains("default-src 'none'"),
        "the head holds the policy"
    );
    for tag in ["<meta ", "<meta\n", "<meta/", "<link", "<base", "<iframe"] {
        assert!(!rest.contains(tag), "the body should hold no {tag:?} tag");
    }
    assert!(rest.contains("<metadata>"), "a longer tag name stays");
}

/// - A body over the limit is refused and writes nothing
///
/// # Example
/// - Input: a body one byte over the limit
/// - Output: the run logs `page_refused`
#[tokio::test]
async fn open_page_refuses_huge_body() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let folder = temp.path().join("copies");
    let copies = BrowserCopies::new(&folder, Opener::new("true"));
    let byte_count = usize::try_from(MAX_PAGE_BYTE_COUNT).expect("the limit fits") + 1;
    let outcome = copies.open_page("x", " ".repeat(byte_count), false).await;
    tracing::info!(outcome = ?outcome, "page_refused");
    assert!(matches!(outcome, Err(Error::TooLarge { .. })), "too large");
    assert!(!folder.exists(), "nothing should be written");
}

/// - Only Folio's own copies older than 1 day are deleted
///
/// # Example
/// - Input: old and new copies, the operator's own files, and a link with a copy's name
/// - Output: the run logs `copies_deleted` with 1
#[tokio::test]
async fn delete_old_copies_spares_the_rest() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let folder = temp.path();
    let old_copy = folder.join("folio-page-0123456789abcDEF.html");
    let kept_list = [
        "folio-page-fedcba9876543210.html",
        "folio-page-renamed.html",
        "folio-page-0123456789abcDEF.html.bak",
        "notes.html",
    ]
    .map(|name| folder.join(name));
    write_aged(&old_copy, 25);
    write_aged(&kept_list[0], 23);
    for path in &kept_list[1..] {
        write_aged(path, 25);
    }
    let link = folder.join("folio-page-aaaaaaaaaaaaaaaa.html");
    symlink(&kept_list[3], &link).expect("the link should be made");
    let copies = BrowserCopies::new(folder, Opener::new("true"));
    let deleted_count = copies
        .delete_old_copies()
        .await
        .expect("the deletion should run");
    tracing::info!(deleted_count, "copies_deleted");
    assert_eq!(deleted_count, 1, "one copy is old");
    assert!(!old_copy.exists(), "the old copy should go");
    assert!(kept_list.iter().all(|path| path.exists()), "the rest stays");
    assert!(link.is_symlink(), "a link is not Folio's file");
    let missing = BrowserCopies::new(&folder.join("none"), Opener::new("true"));
    assert_eq!(
        missing
            .delete_old_copies()
            .await
            .expect("no folder is fine"),
        0,
        "a missing folder holds no copy"
    );
}
