//! smoke_pdf.rs — opens PDF files from a folder of this computer and from one of a server
//! - A script in place of the browser's opener records the page it was given
//! - Without the config keys of the test server, the remote case is skipped

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, File, Permissions},
    os::unix::fs::{PermissionsExt, symlink},
    path::PathBuf,
    time::{Duration, SystemTime},
};

use browser_copies::{BrowserCopies, Error, HomeRule, MAX_PDF_BYTE_COUNT, Opener};
use folder_source::{EntryPath, FolderSource};
use ssh_connection::{HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions};
use tempfile::TempDir;
use tokio::sync::Semaphore;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The server drops new logins at random once 10 are unfinished, and other test files log in too
static LOGIN_ROOM: Semaphore = Semaphore::const_new(4);

/// More than any command of these tests prints
const MAX_OUTPUT: usize = 1024 * 1024;

/// The first bytes of a PDF, which is all the crate looks at
const PDF_HEAD: &[u8] = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// The pieces of one case: copies that record what they open, and a folder of this computer
struct Case {
    temp: TempDir,
    copies_folder: PathBuf,
    source: FolderSource,
}

impl Case {
    /// - Reads the path that the opener was given last
    ///
    /// # Returns
    /// - the path of the page, which must be a file of the copies folder
    ///
    /// # Example
    /// - Input: a case in which `open_pdf` ran
    /// - Output: `/tmp/t1/copies/folio-page-Ab3….html`
    fn opened_page(&self) -> PathBuf {
        let path = PathBuf::from(
            fs::read_to_string(self.temp.path().join("opened.txt"))
                .expect("the opener should have been run"),
        );
        assert_eq!(
            path.parent(),
            Some(self.copies_folder.as_path()),
            "the page should lie in the copies folder"
        );
        path
    }

    /// - Builds copies whose opener records its argument, with the given rule
    ///
    /// # Arguments
    /// - `home_rule`: where a PDF may be opened in place
    ///
    /// # Returns
    /// - the copies
    ///
    /// # Example
    /// - Input: `HomeRule::Nowhere`
    /// - Output: copies that make a copy of every PDF
    fn copies(&self, home_rule: HomeRule) -> BrowserCopies {
        let script = self.temp.path().join("opener.sh");
        fs::write(
            &script,
            "#!/bin/sh\nprintf '%s' \"$1\" > \"$(dirname \"$0\")/opened.txt\"\n",
        )
        .expect("the script should be written");
        fs::set_permissions(&script, Permissions::from_mode(0o700))
            .expect("the script should be made runnable");
        BrowserCopies::new(&self.copies_folder, Opener::new(script)).with_home_rule(home_rule)
    }
}

/// - Makes a case with an empty folder `open` in a temporary folder
///
/// # Returns
/// - the case
///
/// # Example
/// - Input: nothing
/// - Output: a case whose folder `open` is empty
async fn new_case() -> Case {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let folder = temp.path().join("open");
    fs::create_dir(&folder).expect("the folder should be made");
    let source = FolderSource::open_local(&folder)
        .await
        .expect("the folder should open");
    Case {
        copies_folder: temp.path().join("copies"),
        temp,
        source,
    }
}

/// - Writes a PDF of a given size under a name in the open folder of a case
///
/// # Arguments
/// - `case`: the case
/// - `name`: the path from the open folder
/// - `byte_count`: the size, at least the length of the head
///
/// # Returns
/// - the bytes written
///
/// # Example
/// - Input: `docs/a.pdf` and `600`
/// - Output: 600 bytes that start with `%PDF-`
fn write_pdf(case: &Case, name: &str, byte_count: usize) -> Vec<u8> {
    let mut content = PDF_HEAD.to_vec();
    content.extend(
        (0..byte_count - PDF_HEAD.len()).map(|number| u8::try_from(number % 251).unwrap_or(0)),
    );
    let path = case.temp.path().join("open").join(name);
    fs::create_dir_all(path.parent().expect("a name has a folder"))
        .expect("the folder should be made");
    fs::write(&path, &content).expect("the PDF should be written");
    content
}

/// - Turns a text into a checked path
///
/// # Arguments
/// - `text`: a path that is known to be good
///
/// # Returns
/// - the path
///
/// # Example
/// - Input: `entry("a.pdf")`
/// - Output: the path `a.pdf`
fn entry(text: &str) -> EntryPath {
    EntryPath::parse(text).expect("the test path is valid")
}

/// - Logs in to the test server with files made for this one test
/// - A small script answers the SSH program in place of Folio, with the password of the test account
///
/// # Arguments
/// - `temp`: the folder for the SSH files
/// - `port`: the port of the test server
/// - `password`: the password of the test account
///
/// # Returns
/// - the open connection
///
/// # Example
/// - Input: the config keys of the test server
/// - Output: a connection in the state `Connected`
async fn log_in(temp: &TempDir, port: &str, password: &str) -> SshConnection {
    let path = |name: &str| temp.path().join(name);
    let helper_program = path("answer.sh");
    fs::write(
        &helper_program,
        "#!/bin/sh\ncase $1 in *fingerprint*) echo yes ;; *) cat \"$0.txt\" ;; esac\n",
    )
    .expect("the script should be written");
    fs::set_permissions(&helper_program, Permissions::from_mode(0o700))
        .expect("the script should be made runnable");
    fs::write(path("answer.sh.txt"), format!("{password}\n"))
        .expect("the answer should be written");
    fs::write(
        path("config"),
        format!(
            "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  IdentityFile none\n  \
             IdentityAgent none\n"
        ),
    )
    .expect("the settings should be written");
    let connection = SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program,
            files: SshFiles::for_test(&path("known_hosts"), &path("config"))
                .expect("a temporary path should be plain"),
        },
    );
    let _place = LOGIN_ROOM
        .acquire()
        .await
        .expect("the room should stay open");
    let mut login = connection.log_in().await.expect("the login should start");
    while !matches!(
        login.next_event().await.expect("the login should go on"),
        LoginEvent::Connected
    ) {}
    connection
}

//////////////////////////////////////////////////////////////////////
// PDF TESTS
//////////////////////////////////////////////////////////////////////

/// - A PDF that the browser may read in its place is framed where it lies, and no copy is made
///
/// # Example
/// - Input: `docs/a.pdf` and `docs/B.PDF` in a folder of this computer, with `HomeRule::Anywhere`
/// - Output: the run logs `framed_in_place`, and the page frames the file itself
#[tokio::test(flavor = "multi_thread")]
async fn pdf_is_framed_in_place() {
    let case = new_case().await;
    write_pdf(&case, "docs/a.pdf", 600);
    write_pdf(&case, "docs/B.PDF", 600);
    let copies = case.copies(HomeRule::Anywhere);
    for name in ["docs/a.pdf", "docs/B.PDF"] {
        let shown = copies
            .open_pdf(&case.source, &entry(name))
            .await
            .expect("the PDF should be opened");
        assert_eq!(
            Some(shown.clone()),
            case.source.local_path(&entry(name)),
            "{name}: the file itself should be framed"
        );
        let page = fs::read_to_string(case.opened_page()).expect("the page should read");
        tracing::info!(page = %case.opened_page().display(), "framed_in_place");
        let address = format!("file://{}", shown.display());
        assert!(
            page.contains(&format!("<iframe src=\"{address}\"></iframe>")),
            "{name}: the page should frame {address}"
        );
        assert!(
            page.contains("default-src 'none'; frame-src file:;") && !page.contains("<script"),
            "{name}: the page should allow a frame and no script"
        );
    }
    let copy_count = fs::read_dir(&case.copies_folder)
        .expect("the copies folder should be there")
        .filter_map(Result::ok)
        .filter(|item| item.file_name().to_string_lossy().starts_with("folio-pdf-"))
        .count();
    assert_eq!(
        copy_count, 0,
        "no copy should be made for a PDF in its place"
    );
}

/// - A PDF that the rule, its name, or its place keeps from the browser is copied under a name of Folio
///
/// # Example
/// - Input: PDFs outside the home folder, below a hidden name, behind a link, and named `.bin` and `.html`
/// - Output: the run logs `framed_copy` for each, and every copy has the bytes of its file
#[tokio::test(flavor = "multi_thread")]
async fn pdf_is_copied_when_it_may_not_stay() {
    let case = new_case().await;
    let home = case.temp.path().join("open/home");
    fs::create_dir_all(home.join(".hidden")).expect("the folders should be made");
    let outside = case.temp.path().join("outside");
    fs::create_dir(&outside).expect("the folder should be made");
    let home = fs::canonicalize(&home).expect("the home folder should resolve");
    let rule = HomeRule::Inside(home.clone());
    let copies = case.copies(rule);
    let inside = write_pdf(&case, "home/docs/a.pdf", 700_000);
    write_pdf(&case, "home/.hidden/b.pdf", 700_000);
    write_pdf(&case, "home/c.bin", 700_000);
    write_pdf(&case, "home/d.html", 700_000);
    let elsewhere = fs::write(outside.join("e.pdf"), PDF_HEAD);
    elsewhere.expect("the file should be written");
    symlink(outside.join("e.pdf"), home.join("e.pdf")).expect("the link should be made");
    let shown = copies
        .open_pdf(&case.source, &entry("home/docs/a.pdf"))
        .await
        .expect("a PDF below the home folder should open");
    assert_eq!(
        Some(shown),
        case.source.local_path(&entry("home/docs/a.pdf")),
        "a PDF in the open part of the home folder stays where it is"
    );
    for (name, is_big) in [
        ("home/.hidden/b.pdf", true),
        ("home/c.bin", true),
        ("home/d.html", true),
        ("home/e.pdf", false),
    ] {
        let shown = copies
            .open_pdf(&case.source, &entry(name))
            .await
            .expect("the PDF should be opened");
        let file_name = shown
            .file_name()
            .expect("a copy has a name")
            .to_string_lossy()
            .into_owned();
        tracing::info!(name, copy = %shown.display(), "framed_copy");
        assert!(
            shown.parent() == Some(case.copies_folder.as_path())
                && file_name.starts_with("folio-pdf-")
                && file_name.ends_with(".pdf")
                && file_name.len() == "folio-pdf-".len() + 16 + ".pdf".len(),
            "{name}: a copy should have a name of Folio: {file_name}"
        );
        let copied = fs::read(&shown).expect("the copy should read");
        if is_big {
            assert_eq!(copied, inside, "{name}: the copy should hold every byte");
        } else {
            assert_eq!(
                copied, PDF_HEAD,
                "{name}: the copy should hold what the link leads to"
            );
        }
        let mode = fs::metadata(&shown)
            .expect("the copy should exist")
            .permissions()
            .mode();
        assert_eq!(
            mode & 0o777,
            0o600,
            "{name}: only the operator reads the copy"
        );
        let page = fs::read_to_string(case.opened_page()).expect("the page should read");
        assert!(
            page.contains(&format!("src=\"file://{}\"", shown.display())),
            "{name}: the page should frame the copy"
        );
    }
    let nowhere = case.copies(HomeRule::Nowhere);
    let shown = nowhere
        .open_pdf(&case.source, &entry("home/docs/a.pdf"))
        .await
        .expect("a PDF should open without a home folder");
    assert!(
        shown.starts_with(&case.copies_folder),
        "without a home folder every PDF is copied"
    );
}

/// - A file that is no PDF, or too large, is refused before anything is written or opened
///
/// # Example
/// - Input: a page named `.pdf`, an empty file, a mark after the first 1,024 bytes, a folder, a missing name, and a file over the limit
/// - Output: the run logs `pdf_refused` for each, and the copies folder is never made
#[tokio::test(flavor = "multi_thread")]
async fn no_pdf_is_refused() {
    let case = new_case().await;
    let open = case.temp.path().join("open");
    fs::write(open.join("page.pdf"), "<html><script>alert(1)</script>").expect("a file");
    fs::write(open.join("empty.pdf"), "").expect("a file");
    let mut late = vec![b' '; 2000];
    late.extend_from_slice(PDF_HEAD);
    fs::write(open.join("late.pdf"), late).expect("a file");
    fs::create_dir(open.join("folder.pdf")).expect("a folder");
    let big = File::create(open.join("big.pdf")).expect("a file");
    big.set_len(MAX_PDF_BYTE_COUNT + 1)
        .expect("the file should be sparse and large");
    let copies = case.copies(HomeRule::Nowhere);
    for name in ["page.pdf", "empty.pdf", "late.pdf"] {
        let outcome = copies.open_pdf(&case.source, &entry(name)).await;
        tracing::info!(name, outcome = ?outcome, "pdf_refused");
        assert!(
            matches!(outcome, Err(Error::NotPdf { .. })),
            "{name} is no PDF: {outcome:?}"
        );
    }
    let folder = copies.open_pdf(&case.source, &entry("folder.pdf")).await;
    assert!(
        matches!(
            folder,
            Err(Error::Folder(folder_source::Error::NotAFile { .. }))
        ),
        "a folder is no PDF: {folder:?}"
    );
    let missing = copies.open_pdf(&case.source, &entry("gone.pdf")).await;
    assert!(
        matches!(
            missing,
            Err(Error::Folder(folder_source::Error::NotFound { .. }))
        ),
        "a missing file is not found: {missing:?}"
    );
    let large = copies.open_pdf(&case.source, &entry("big.pdf")).await;
    assert!(
        matches!(
            large,
            Err(Error::Folder(folder_source::Error::TooLarge { .. }))
        ),
        "a file over the limit is refused: {large:?}"
    );
    assert!(
        !case.copies_folder.exists(),
        "a refused file should write nothing"
    );
    assert!(
        !case.temp.path().join("opened.txt").exists(),
        "a refused file should open nothing"
    );
}

/// - A name with quotes, angle brackets, and spaces is only a name in the page
///
/// # Example
/// - Input: `a"><img src=x onerror=alert(1)> b é.pdf`
/// - Output: the title is text, and the address holds the name as percent signs and no raw character
#[tokio::test(flavor = "multi_thread")]
async fn hostile_name_stays_a_name() {
    let case = new_case().await;
    let name = "a\"><img src=x onerror=alert(1)> b é.pdf";
    write_pdf(&case, name, 100);
    let copies = case.copies(HomeRule::Anywhere);
    copies
        .open_pdf(&case.source, &entry(name))
        .await
        .expect("the PDF should be opened");
    let page = fs::read_to_string(case.opened_page()).expect("the page should read");
    assert!(
        !page.contains("<img"),
        "the page should hold no tag of the name: {page}"
    );
    assert!(
        page.contains("a%22%3E%3Cimg%20src%3Dx%20onerror%3Dalert%281%29%3E%20b%20%C3%A9.pdf\""),
        "the address should carry the name as percent signs: {page}"
    );
    assert!(
        page.contains("<title>a\"&gt;&lt;img src=x onerror=alert(1)&gt; b é.pdf</title>"),
        "the title should be text: {page}"
    );
    tracing::info!(page = %case.opened_page().display(), "hostile_name_framed");
}

/// - The deletion at start-up also takes old PDF copies, and keeps the files that only look like them
///
/// # Example
/// - Input: an old copy, a new copy, and a renamed one
/// - Output: the run logs `pdf_copies_deleted` with 1
#[tokio::test]
async fn old_pdf_copies_are_deleted() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let age = |name: &str, hours: u64| {
        let path = temp.path().join(name);
        fs::write(&path, "x").expect("the file should be written");
        File::options()
            .write(true)
            .open(&path)
            .expect("the file should open")
            .set_modified(SystemTime::now() - Duration::from_secs(hours * 60 * 60))
            .expect("the time should be set");
        path
    };
    let old_copy = age("folio-pdf-0123456789abcDEF.pdf", 25);
    let kept_list = [
        age("folio-pdf-fedcba9876543210.pdf", 23),
        age("folio-pdf-renamed.pdf", 25),
        age("folio-pdf-0123456789abcDEF.html", 25),
    ];
    let copies = BrowserCopies::new(temp.path(), Opener::new("true"));
    let deleted_count = copies
        .delete_old_copies()
        .await
        .expect("the deletion should run");
    tracing::info!(deleted_count, "pdf_copies_deleted");
    assert_eq!(deleted_count, 1, "one PDF copy is old");
    assert!(!old_copy.exists(), "the old copy should go");
    assert!(kept_list.iter().all(|path| path.exists()), "the rest stays");
}

/// - A PDF of a server is copied through the stream, chunk by chunk, and the page frames the copy
///
/// # Example
/// - Input: a PDF of 1,300,000 bytes on the test server
/// - Output: the run logs `remote_pdf_copied`, and the copy equals the file of the server
#[tokio::test(flavor = "multi_thread")]
async fn remote_pdf_is_copied() {
    let case = new_case().await;
    let key_list = ["FOLIO_TEST_SSH_PORT", "FOLIO_TEST_SSH_PASSWORD"].map(sysconf::conf);
    let [Ok(port), Ok(password)] = key_list else {
        tracing::warn!(
            test = "remote_pdf_is_copied",
            reason = "no_test_server",
            "test_skipped"
        );
        return;
    };
    let ssh_temp = tempfile::tempdir().expect("a temporary folder should be made");
    let connection = log_in(&ssh_temp, port, password).await;
    let script = "d=$(mktemp -d) && { printf '%%PDF-1.7\\n' > \"$d/r.pdf\" && \
                  head -c 1300000 /dev/urandom >> \"$d/r.pdf\" && cp \"$d/r.pdf\" \"$d/r.bin\" \
                  && cksum < \"$d/r.pdf\" > \"$d/sum\"; } && printf %s \"$d\"";
    let output = connection
        .run_command(&ServerCommand::new(script), MAX_OUTPUT)
        .await
        .expect("the command should run");
    let folder = String::from_utf8(output.stdout).expect("the path should be text");
    let source = FolderSource::open_remote(&connection, &folder)
        .await
        .expect("the folder should open");
    let copies = case.copies(HomeRule::Anywhere);
    for name in ["r.pdf", "r.bin"] {
        let shown = copies
            .open_pdf(&source, &entry(name))
            .await
            .expect("a PDF of a server should open");
        let expected = source
            .read_file(&entry(name), 2_000_000)
            .await
            .expect("the file should be read");
        tracing::info!(name, copy = %shown.display(), "remote_pdf_copied");
        assert_eq!(
            fs::read(&shown).expect("the copy should read"),
            expected.content,
            "{name}: the copy should equal the file of the server"
        );
        assert!(
            shown.starts_with(&case.copies_folder),
            "{name}: a PDF of a server is always copied"
        );
        let page = fs::read_to_string(case.opened_page()).expect("the page should read");
        assert!(
            page.contains(&format!("src=\"file://{}\"", shown.display())),
            "{name}: the page should frame the copy"
        );
    }
    let text = connection
        .run_command(
            &ServerCommand::new("rm -rf -- \"$1\"").argument(&folder),
            MAX_OUTPUT,
        )
        .await
        .expect("the command should run");
    assert_eq!(
        text.exit_code,
        Some(0),
        "the files of the server should be removed"
    );
    connection.close().await;
}
