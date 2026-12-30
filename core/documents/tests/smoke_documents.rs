//! smoke_documents.rs — opens and saves real files in temporary folders
//! - Runs every branch of the save order that a local folder can reach

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, File, Permissions},
    os::unix::fs::{FileExt, MetadataExt, PermissionsExt, chown},
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant, SystemTime},
};

use tempfile::TempDir;

use documents::{
    Document, Documents, Edit, Error, MAX_NOTEBOOK_BYTE_COUNT, MAX_TEXT_BYTE_COUNT, OutsideChange,
    RecoveryStore, SaveOutcome,
};
use folder_source::{EntryPath, Error as FolderError, FolderSource};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// 10 MB, the largest file of the requirement
const LARGE_BYTE_COUNT: usize = 10_000_000;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// A folder with `a.md`, and a folder for recovery copies that sits elsewhere
struct Bench {
    documents: Documents,
    path: EntryPath,
    file_path: PathBuf,
    copy_folder: PathBuf,
    _temp: TempDir,
}

impl Bench {
    /// - Makes a folder that holds `a.md`
    ///
    /// # Arguments
    /// - `content`: what `a.md` holds
    ///
    /// # Returns
    /// - the folder, with nothing open yet
    ///
    /// # Example
    /// - Input: `old text`
    /// - Output: a bench whose `a.md` holds `old text`
    async fn new(content: impl AsRef<[u8]>) -> Self {
        let temp = tempfile::tempdir().expect("a temporary folder should be made");
        let folder = temp.path().join("folder");
        fs::create_dir(&folder).expect("the folder should be made");
        Self::in_folder(temp, &folder, content).await
    }

    /// - Uses a folder that exists already, such as a disk of its own
    ///
    /// # Arguments
    /// - `temp`: the temporary folder that holds everything else
    /// - `folder`: the folder to open
    /// - `content`: what `a.md` holds
    ///
    /// # Returns
    /// - the folder, with nothing open yet
    ///
    /// # Example
    /// - Input: the folder of a small disk
    /// - Output: a bench whose `a.md` is on that disk
    async fn in_folder(temp: TempDir, folder: &Path, content: impl AsRef<[u8]>) -> Self {
        let file_path = folder.join("a.md");
        fs::write(&file_path, content).expect("the file should be written");
        let copy_folder = temp.path().join("data").join("recovery");
        let source = FolderSource::open_local(folder)
            .await
            .expect("the folder should open");
        Self {
            documents: Documents::new(source, RecoveryStore::new(&copy_folder)),
            path: EntryPath::parse("a.md").expect("the test path is valid"),
            file_path,
            copy_folder,
            _temp: temp,
        }
    }

    /// - Forgets everything in memory, as a new start of Folio after a crash would
    ///
    /// # Returns
    /// - the edit that came back
    ///
    /// # Example
    /// - Input: a bench whose last save failed
    /// - Output: a document with the text of that save
    async fn start_again(&mut self) -> Document {
        let folder = self.file_path.parent().expect("the file has a folder");
        let source = FolderSource::open_local(folder)
            .await
            .expect("the folder should open");
        self.documents = Documents::new(source, RecoveryStore::new(&self.copy_folder));
        let mut restored = self
            .documents
            .restore()
            .await
            .expect("the copies should be listed");
        let last = restored.document_list.pop();
        last.expect("the edit should come back").document
    }

    /// - Opens `a.md`
    ///
    /// # Returns
    /// - the number of the load
    ///
    /// # Example
    /// - Input: a new bench
    /// - Output: `1`
    async fn open(&self) -> u32 {
        let document = self.documents.open(&self.path).await;
        document.expect("the file should open").load_number
    }

    /// - Saves a text as edit 1 of a load
    ///
    /// # Arguments
    /// - `text`: the whole text
    /// - `load_number`: the load it grew from
    ///
    /// # Returns
    /// - how the save ended
    ///
    /// # Errors
    /// - the error of the save
    ///
    /// # Example
    /// - Input: `new` and `1`
    /// - Output: `Ok(SaveOutcome::Saved)`
    async fn save(&self, text: &str, load_number: u32) -> Result<SaveOutcome, Error> {
        self.documents
            .save(&self.path, edit(text, load_number, 1))
            .await
    }

    /// - Reads what `a.md` holds
    ///
    /// # Returns
    /// - its bytes
    ///
    /// # Example
    /// - Input: a new bench made with `old text`
    /// - Output: `old text`
    fn content(&self) -> Vec<u8> {
        fs::read(&self.file_path).expect("the file should read")
    }

    /// - Lists the recovery copies
    ///
    /// # Returns
    /// - their paths, or nothing when no copy was ever written
    ///
    /// # Example
    /// - Input: a bench after a save that failed
    /// - Output: one path
    fn copy_list(&self) -> Vec<PathBuf> {
        fs::read_dir(&self.copy_folder).map_or_else(
            |_| Vec::new(),
            |item_iter| {
                item_iter
                    .map(|item| item.expect("the copy should list").path())
                    .collect()
            },
        )
    }

    /// - Checks that an edit is protected by one copy, which only the operator's account can read
    ///
    /// # Arguments
    /// - `text`: the text the copy must hold
    ///
    /// # Example
    /// - Input: `mine`, after a save that ended as a conflict
    /// - Output: returns when the copy is there
    fn expect_copy(&self, text: &str) {
        let copy_list = self.copy_list();
        assert_eq!(copy_list.len(), 1, "one recovery copy should wait");
        let copy = fs::read(&copy_list[0]).expect("the copy should read");
        assert!(
            copy.windows(text.len()).any(|part| part == text.as_bytes()),
            "the copy should hold the edit"
        );
        for (path, mode) in [(&copy_list[0], 0o600), (&self.copy_folder, 0o700)] {
            let metadata = fs::metadata(path).expect("the copy should be there");
            assert_eq!(metadata.mode() & 0o777, mode, "the copy should be private");
        }
    }

    /// - Checks a direct write: the same file holds each new text, and no copy is left
    ///
    /// # Example
    /// - Input: a bench whose `a.md` has two hard links
    /// - Output: returns when a longer and a shorter text were saved
    async fn expect_direct_writes(&self) {
        let load_number = self.open().await;
        let file_number = fs::metadata(&self.file_path)
            .expect("the file should be there")
            .ino();
        for (text, edit_number) in [("a longer text than before", 1), ("short", 2)] {
            let outcome = self
                .documents
                .save(&self.path, edit(text, load_number, edit_number))
                .await
                .expect("the direct write should work");
            tracing::info!(outcome = ?outcome, "direct_write_done");
            assert_eq!(outcome, SaveOutcome::Saved, "the text should be saved");
            assert_eq!(
                self.content(),
                text.as_bytes(),
                "the file should hold the text"
            );
        }
        let metadata = fs::metadata(&self.file_path).expect("the file should be there");
        assert_eq!(metadata.ino(), file_number, "the file should be the same");
        assert!(self.copy_list().is_empty(), "no copy should be left");
    }
}

/// A disk of 3 MB that is taken away when the test ends
struct SmallDisk {
    folder: PathBuf,
}

impl SmallDisk {
    /// - Makes a disk image on macOS, or a disk in memory on Linux, which needs the root account
    ///
    /// # Arguments
    /// - `temp`: the temporary folder that holds the image and the place of the disk
    ///
    /// # Returns
    /// - the disk, or `None` when this account may not make one
    ///
    /// # Example
    /// - Input: a temporary folder
    /// - Output: a disk whose folder is `disk` inside it
    fn make(temp: &Path) -> Option<Self> {
        let folder = temp.join("disk");
        fs::create_dir(&folder).expect("the folder should be made");
        let is_made = if cfg!(target_os = "macos") {
            let image = temp.join("disk.dmg");
            run_tool(
                Command::new("hdiutil")
                    .args(["create", "-quiet", "-size", "3m", "-fs", "HFS+"])
                    .args(["-volname", "folio_test"])
                    .arg(&image),
            ) && run_tool(
                Command::new("hdiutil")
                    .args(["attach", "-quiet", "-nobrowse", "-mountpoint"])
                    .arg(&folder)
                    .arg(&image),
            )
        } else {
            run_tool(
                Command::new("mount")
                    .args(["-t", "tmpfs", "-o", "size=3m", "tmpfs"])
                    .arg(&folder),
            )
        };
        is_made.then_some(Self { folder })
    }
}

impl Drop for SmallDisk {
    /// - Takes the disk away, pass or fail
    ///
    /// # Example
    /// - Input: a disk made by `make`
    /// - Output: its folder is empty again
    fn drop(&mut self) {
        let is_gone = if cfg!(target_os = "macos") {
            run_tool(
                Command::new("hdiutil")
                    .args(["detach", "-quiet", "-force"])
                    .arg(&self.folder),
            )
        } else {
            run_tool(Command::new("umount").arg(&self.folder))
        };
        tracing::info!(is_gone, "small_disk_removed");
    }
}

/// - Runs a command of the operating system
///
/// # Arguments
/// - `command`: the command with its arguments
///
/// # Returns
/// - whether it is installed and succeeded
///
/// # Example
/// - Input: `mount` without the root account
/// - Output: `false`
fn run_tool(command: &mut Command) -> bool {
    command.status().is_ok_and(|status| status.success())
}

/// - Builds an edit
///
/// # Arguments
/// - `text`: the whole text
/// - `load_number`: the load it grew from
/// - `edit_number`: its own number
///
/// # Returns
/// - the edit
///
/// # Example
/// - Input: `new`, `1`, and `1`
/// - Output: the first edit after the first load
fn edit(text: &str, load_number: u32, edit_number: u32) -> Edit {
    Edit {
        text: text.to_owned(),
        load_number,
        edit_number,
    }
}

//////////////////////////////////////////////////////////////////////
// DOCUMENTS TESTS
//////////////////////////////////////////////////////////////////////

/// - Line endings and the byte-order mark survive a save, and opening writes nothing
///
/// # Example
/// - Input: files with `\n`, `\r\n`, both, a byte-order mark, and nothing at all
/// - Output: the run logs `format_kept` for each one
#[tokio::test]
async fn format_is_kept() {
    sysconf::init_logging();
    for (content, text, saved) in [
        ("a\nb\n", "a\nb\n", "a\nb\n!\n"),
        ("a\r\nb\r\n", "a\nb\n", "a\r\nb\r\n!\r\n"),
        ("a\r\nb\nc\r", "a\r\nb\nc\r", "a\r\nb\nc\r!\n"),
        ("a\r\r\n", "a\r\r\n", "a\r\r\n!\n"),
        ("\u{feff}a\r\nb", "a\nb", "\u{feff}a\r\nb!\r\n"),
        ("\u{feff}\u{feff}a", "\u{feff}a", "\u{feff}\u{feff}a!\n"),
        ("", "", "!\n"),
    ] {
        let bench = Bench::new(content).await;
        let modified = fs::metadata(&bench.file_path)
            .and_then(|metadata| metadata.modified())
            .expect("the file should be there");
        let document = bench
            .documents
            .open(&bench.path)
            .await
            .expect("the file should open");
        assert_eq!(document.text, text, "the editor should get plain lines");
        assert!(!document.is_read_only, "the text should be editable");
        let outcome = bench.save(text, document.load_number).await;
        assert!(
            matches!(outcome, Ok(SaveOutcome::Saved)),
            "an unchanged text counts as saved"
        );
        assert_eq!(
            fs::metadata(&bench.file_path)
                .and_then(|metadata| metadata.modified())
                .expect("the file should be there"),
            modified,
            "an unchanged text should not be written"
        );
        bench
            .save(&format!("{text}!\n"), document.load_number)
            .await
            .expect("the save should work");
        tracing::info!(content = ?content, "format_kept");
        assert_eq!(
            bench.content(),
            saved.as_bytes(),
            "the format should be kept"
        );
    }
}

/// - The start of a text that is too large to open ends at a whole line, or between
///   two characters, and reading it lets nothing save over the file
///
/// # Example
/// - Input: 100 MB of JSON Lines, a 12 MiB line of `é`, a short text, and a zero byte
/// - Output: the run logs `text_start_read`
#[tokio::test]
async fn large_text_gives_its_start() {
    sysconf::init_logging();
    let limit = usize::try_from(MAX_TEXT_BYTE_COUNT).expect("the limit fits");
    let line = format!("{{\"note\": \"{}\"}}\r\n", "x".repeat(1_000));
    let content = line.repeat(100 * 1024 * 1024 / line.len() + 1);
    let bench = Bench::new(&content).await;
    let started_at = Instant::now();
    let start = bench
        .documents
        .read_start(&bench.path)
        .await
        .expect("the start should be read");
    tracing::info!(
        elapsed_ms = started_at.elapsed().as_millis(),
        text_byte_count = start.text.len(),
        "text_start_read"
    );
    assert_eq!(start.byte_count, content.len() as u64, "the whole size");
    assert!(start.text.len() <= limit, "at most the limit is read");
    // the line ends lose a byte each, so the text is a little shorter than what was read
    assert!(
        start.text.len() > limit / 100 * 99,
        "the start should be long"
    );
    assert!(start.text.ends_with("\"}"), "it ends with a whole line");
    assert!(
        !start.text.contains('\r'),
        "lines end in a plain line break"
    );
    assert!(
        matches!(bench.save("x", 1).await, Err(Error::NotOpen { .. })),
        "the start is no open file, so nothing can save over the whole"
    );
    assert_eq!(
        fs::metadata(&bench.file_path)
            .expect("the file should be there")
            .len(),
        content.len() as u64,
        "the file is as it was"
    );

    // one line of two-byte letters after one byte, so the limit falls inside a letter
    let bench = Bench::new(format!("a{}", "é".repeat(6 * 1024 * 1024))).await;
    let start = bench
        .documents
        .read_start(&bench.path)
        .await
        .expect("the start of one long line should be read");
    assert_eq!(start.text.len(), limit - 1, "it ends between two letters");
    assert!(start.text.ends_with('é'), "no letter is cut in half");

    let bench = Bench::new("one\ntwo\n").await;
    let start = bench
        .documents
        .read_start(&bench.path)
        .await
        .expect("a short text should be read");
    assert_eq!(start.text, "one\ntwo\n", "a small file is read whole");

    let bench = Bench::new(b"\0\x01").await;
    assert!(
        matches!(
            bench.documents.read_start(&bench.path).await,
            Err(Error::NotText { .. })
        ),
        "content that is no text is refused"
    );
}

/// - A file that is not UTF-8 is read-only, and content that is no text, too large, or not open is refused
///
/// # Example
/// - Input: a Latin-1 text, a zero byte, 10 MiB, and one byte more
/// - Output: the run logs `unusual_files_checked`
#[tokio::test]
async fn unusual_files_are_refused_or_read_only() {
    sysconf::init_logging();
    let bench = Bench::new(b"caf\xE9\n").await;
    assert!(
        matches!(bench.save("x", 1).await, Err(Error::NotOpen { .. })),
        "a file that was never opened should take no edit"
    );
    let document = bench
        .documents
        .open(&bench.path)
        .await
        .expect("a text of another encoding should open");
    assert!(document.is_read_only, "it should be read-only");
    assert_eq!(document.text, "caf\u{fffd}\n", "the bad byte should show");
    let load_number = document.load_number;
    assert!(
        matches!(
            bench.save("x", load_number).await,
            Err(Error::ReadOnly { .. })
        ),
        "a read-only text should not be saved"
    );
    let forced = bench
        .documents
        .keep_my_version(&bench.path, edit("x", load_number, 1))
        .await;
    assert!(
        matches!(forced, Err(Error::ReadOnly { .. })),
        "a read-only text should not be forced either"
    );
    assert_eq!(bench.content(), b"caf\xE9\n", "the bytes should stay");
    fs::write(&bench.file_path, b"\x89PNG\0\0").expect("the file should be written");
    assert!(
        matches!(
            bench.documents.open(&bench.path).await,
            Err(Error::NotText { .. })
        ),
        "a picture is not a text"
    );
    let limit = usize::try_from(MAX_TEXT_BYTE_COUNT).expect("the limit fits in memory");
    fs::write(&bench.file_path, vec![b'a'; limit]).expect("the file should be written");
    bench.open().await;
    fs::write(&bench.file_path, vec![b'a'; limit + 1]).expect("the file should be written");
    let outcome = bench.documents.open(&bench.path).await;
    tracing::info!(error = ?outcome.as_ref().err(), "unusual_files_checked");
    assert!(
        matches!(outcome, Err(Error::Folder(FolderError::TooLarge { .. }))),
        "a file over the limit should be refused"
    );
}

/// - A notebook may be larger than any other text, saves back over that size, and has a limit too
///
/// # Example
/// - Input: `big.IPYNB` with one byte more than a text may hold, an edit of it, then 20 MiB and a byte
/// - Output: the run logs `large_notebook_checked` with the refusal of the last one
#[tokio::test(flavor = "multi_thread")]
async fn notebook_has_a_larger_limit() {
    sysconf::init_logging();
    let bench = Bench::new("other").await;
    let path = EntryPath::parse("big.IPYNB").expect("the test path is valid");
    let file_path = bench.file_path.with_file_name("big.IPYNB");
    let text_limit = usize::try_from(MAX_TEXT_BYTE_COUNT).expect("the limit fits in memory");
    let limit = usize::try_from(MAX_NOTEBOOK_BYTE_COUNT).expect("the limit fits in memory");
    fs::write(&file_path, vec![b'a'; text_limit + 1]).expect("the file should be written");
    let document = bench
        .documents
        .open(&path)
        .await
        .expect("a notebook over the limit of a text should open");
    let text = format!("{}b", document.text);
    let outcome = bench
        .documents
        .save(&path, edit(&text, document.load_number, 1))
        .await
        .expect("the notebook should save");
    assert_eq!(outcome, SaveOutcome::Saved, "the edit should be written");
    assert_eq!(
        fs::read(&file_path)
            .expect("the file should be there")
            .len(),
        text_limit + 2,
        "the file should hold the whole edit"
    );
    fs::write(&file_path, vec![b'a'; limit + 1]).expect("the file should be written");
    let refused = bench.documents.open(&path).await;
    tracing::info!(error = ?refused.as_ref().err(), "large_notebook_checked");
    assert!(
        matches!(
            refused,
            Err(Error::Folder(FolderError::TooLarge { max_byte_count, .. }))
                if max_byte_count == MAX_NOTEBOOK_BYTE_COUNT
        ),
        "a notebook over its own limit should be refused with that limit"
    );
}

/// - Saves that arrive at once run one after another, and the newest text wins in any order
///
/// # Example
/// - Input: 40 edits, handed over in a mixed order
/// - Output: the run logs `edits_ordered`
#[tokio::test(flavor = "multi_thread")]
async fn newest_edit_wins() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    // 17 has no factor in common with 40, so each number comes once
    let task_list: Vec<_> = (0..40)
        .map(|step| {
            let (documents, path) = (bench.documents.clone(), bench.path.clone());
            let edit_number = step * 17 % 40 + 1;
            let edit = edit(&format!("text {edit_number}"), load_number, edit_number);
            tokio::spawn(async move { documents.save(&path, edit).await })
        })
        .collect();
    let mut saved_count = 0;
    for task in task_list {
        let outcome = task
            .await
            .expect("the task should end")
            .expect("each save should work");
        assert!(
            matches!(outcome, SaveOutcome::Saved | SaveOutcome::Superseded),
            "Folio's own saves are no conflict"
        );
        saved_count += usize::from(outcome == SaveOutcome::Saved);
    }
    tracing::info!(saved_count, "edits_ordered");
    assert_eq!(bench.content(), b"text 40", "the newest text should win");
}

/// - A save whose caller is gone still runs to its end
///
/// # Example
/// - Input: a save that is dropped after its first step
/// - Output: the run logs `abandoned_save_ended`
#[tokio::test]
async fn abandoned_save_runs_to_its_end() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    tokio::select! {
        biased;
        _ = bench.save("new", load_number) => panic!("the save should not be done at once"),
        () = std::future::ready(()) => {}
    }
    let start = Instant::now();
    while bench.content() != b"new" && start.elapsed() < Duration::from_secs(5) {
        tokio::task::yield_now().await;
    }
    tracing::info!("abandoned_save_ended");
    assert_eq!(bench.content(), b"new", "the file should hold the new text");
}

/// - A changed content stops a save until the operator picks a version, and a touched file does not
///
/// # Example
/// - Input: a touched file, a changed one, and one that got its old content back
/// - Output: the run logs `conflict_checked`
#[tokio::test]
async fn outside_change_stops_saves() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    let touch = |second| {
        let file = File::options()
            .write(true)
            .open(&bench.file_path)
            .expect("the file should open");
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(second))
            .expect("the time should be set");
    };
    touch(1_000);
    let touched = bench.documents.check(&bench.path).await;
    assert!(matches!(touched, Ok(None)), "a touched file is unchanged");
    touch(2_000);
    let touched = bench.save("one", load_number).await;
    assert!(
        matches!(touched, Ok(SaveOutcome::Saved)),
        "a touched file should be saved with no question"
    );
    // The same length, so that only the content can tell
    fs::write(&bench.file_path, "two").expect("the file should be written");
    touch(3_000);
    let changed = bench.documents.check(&bench.path).await;
    assert!(
        matches!(changed, Ok(Some(OutsideChange::Changed))),
        "the change should be reported"
    );
    for text in ["mine", "mine, longer"] {
        let outcome = bench.save(text, load_number).await;
        tracing::info!(outcome = ?outcome, "conflict_checked");
        assert!(
            matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
            "every save should wait for the operator"
        );
        assert_eq!(bench.content(), b"two", "the other version should stay");
        bench.expect_copy(text);
    }
    fs::write(&bench.file_path, "one").expect("the file should be written");
    let outcome = bench.save("mine", load_number).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "a file with its old content back should be saved"
    );
    fs::write(&bench.file_path, "same").expect("the file should be written");
    touch(4_000);
    let outcome = bench.save("same", load_number).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "a file that holds the text counts as saved"
    );
    assert!(bench.copy_list().is_empty(), "no copy should be left");
}

/// - Each answer to a conflict works, and a text from before a load never overwrites the newer version
///
/// # Example
/// - Input: a changed file, kept, loaded, and loaded while the operator typed
/// - Output: the run logs `answers_checked`
#[tokio::test]
async fn operator_picks_a_version() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    fs::write(&bench.file_path, "other").expect("the file should be written");
    let outcome = bench.save("mine", load_number).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "the save should stop"
    );
    let kept = bench
        .documents
        .keep_my_version(&bench.path, edit("mine", load_number, 2))
        .await;
    assert!(
        matches!(kept, Ok(SaveOutcome::Saved)),
        "the operator's version should be saved"
    );
    assert_eq!(bench.content(), b"mine", "the file should hold it");
    assert!(bench.copy_list().is_empty(), "no copy should be left");
    fs::write(&bench.file_path, "other again").expect("the file should be written");
    bench
        .documents
        .save(&bench.path, edit("mine too", load_number, 3))
        .await
        .expect("the save should end as a conflict");
    bench.expect_copy("mine too");
    let document = bench
        .documents
        .load_other_version(&bench.path)
        .await
        .expect("the other version should load");
    tracing::info!(text = %document.text, "answers_checked");
    assert_eq!(document.text, "other again", "the other text should show");
    assert!(
        bench.copy_list().is_empty(),
        "the given-up copy should be gone"
    );
    let outcome = bench
        .documents
        .save(&bench.path, edit("typed meanwhile", load_number, 9))
        .await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "a text from before the load should ask first"
    );
    assert_eq!(bench.content(), b"other again", "nothing should be written");
    bench.expect_copy("typed meanwhile");
    bench
        .documents
        .discard(&bench.path)
        .await
        .expect("the edit should be given up");
    assert!(
        bench.copy_list().is_empty(),
        "the given-up copy should be gone"
    );
    assert!(
        matches!(bench.save("late", 2).await, Err(Error::NotOpen { .. })),
        "a closed file should take no edit"
    );
}

/// - An answer counts only for the version that the operator was told about
///
/// # Example
/// - Input: a deleted file that is back with another text when the operator answers
/// - Output: the run logs `late_answer_checked`
#[tokio::test]
async fn answer_counts_for_the_reported_version() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    fs::remove_file(&bench.file_path).expect("the file should be deleted");
    let outcome = bench.save("mine", load_number).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Deleted))),
        "the save should stop"
    );
    let mut outcome_list = Vec::new();
    for other in ["other", "another one"] {
        fs::write(&bench.file_path, other).expect("the file should be written");
        let outcome = bench
            .documents
            .keep_my_version(&bench.path, edit("mine", load_number, 1))
            .await;
        assert_eq!(
            bench.content(),
            other.as_bytes(),
            "a version nobody was told about should stay"
        );
        outcome_list.push(outcome);
    }
    tracing::info!(outcome_list = ?outcome_list, "late_answer_checked");
    assert!(
        outcome_list
            .iter()
            .all(|outcome| matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed)))),
        "Folio should ask again"
    );
    let outcome = bench
        .documents
        .keep_my_version(&bench.path, edit("mine", load_number, 1))
        .await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "the answer should count for the version that was reported"
    );
    assert_eq!(bench.content(), b"mine", "the file should hold the text");
}

/// - A late edit never replaces a newer one, and opening a file again never hides an edit that waits
///
/// # Example
/// - Input: edit 5 after edit 6, forced and from an older load, and a file that turned to Latin-1
/// - Output: the run logs `late_edits_checked`
#[tokio::test]
async fn late_edit_never_replaces_a_newer_one() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    fs::write(&bench.file_path, b"caf\xE9").expect("the file should be written");
    let document = bench
        .documents
        .open(&bench.path)
        .await
        .expect("the file should open again");
    assert!(
        document.is_read_only,
        "the other version should be read-only"
    );
    let outcome = bench
        .documents
        .save(&bench.path, edit("six", load_number, 6))
        .await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "an edit of the earlier text should be kept and asked about"
    );
    assert!(
        matches!(
            bench.documents.open(&bench.path).await,
            Err(Error::EditWaiting { .. })
        ),
        "a waiting edit should not be hidden"
    );
    let late = bench
        .documents
        .save(&bench.path, edit("five", load_number, 5))
        .await;
    let late_forced = bench
        .documents
        .keep_my_version(&bench.path, edit("five", load_number, 5))
        .await;
    tracing::info!(late = ?late, late_forced = ?late_forced, "late_edits_checked");
    for outcome in [late, late_forced] {
        assert!(
            matches!(outcome, Ok(SaveOutcome::Superseded)),
            "a late edit should be left out"
        );
    }
    bench.expect_copy("six");
    assert_eq!(bench.content(), b"caf\xE9", "nothing should be written");
    let outcome = bench
        .documents
        .keep_my_version(&bench.path, edit("six", load_number, 6))
        .await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "the operator's version should be saved"
    );
    assert_eq!(bench.content(), b"six", "the file should hold it");
}

/// - A file that was deleted outside stops a save, and the operator can bring it back
///
/// # Example
/// - Input: a deleted `a.md`, then its deleted folder
/// - Output: the run logs `deleted_file_checked`
#[tokio::test]
async fn deleted_file_can_come_back() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    fs::remove_file(&bench.file_path).expect("the file should be deleted");
    let change = bench.documents.check(&bench.path).await;
    let outcome = bench.save("mine", load_number).await;
    tracing::info!(change = ?change, outcome = ?outcome, "deleted_file_checked");
    assert!(
        matches!(change, Ok(Some(OutsideChange::Deleted))),
        "the deletion should be reported"
    );
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Deleted))),
        "the save should stop"
    );
    bench.expect_copy("mine");
    assert!(
        bench
            .documents
            .load_other_version(&bench.path)
            .await
            .is_err(),
        "there is no other version to load"
    );
    bench.expect_copy("mine");
    let kept = bench
        .documents
        .keep_my_version(&bench.path, edit("mine", load_number, 1))
        .await;
    assert!(
        matches!(kept, Ok(SaveOutcome::Saved)),
        "the file should come back"
    );
    assert_eq!(bench.content(), b"mine", "the file should hold the text");
    let folder = bench.file_path.parent().expect("the file has a folder");
    fs::remove_dir_all(folder).expect("the folder should be deleted");
    let kept = bench
        .documents
        .keep_my_version(&bench.path, edit("kept", load_number, 2))
        .await;
    assert!(
        matches!(kept, Err(Error::Folder(FolderError::NotFound { .. }))),
        "a missing folder is a failed save"
    );
    bench.expect_copy("kept");
}

/// - A save that fails keeps the edit in a copy, and the next try saves it
/// - The root account may write everywhere, so the test skips itself there
///
/// # Example
/// - Input: `a.md` with mode `444`, then `644`
/// - Output: the run logs `failed_save_kept`
#[tokio::test]
async fn failed_save_keeps_the_edit() {
    sysconf::init_logging();
    if rustix::process::geteuid().is_root() {
        tracing::warn!(
            test = "failed_save_keeps_the_edit",
            reason = "root_account",
            "test_skipped"
        );
        return;
    }
    let bench = Bench::new("old text").await;
    let load_number = bench.open().await;
    let set_mode = |mode| {
        fs::set_permissions(&bench.file_path, Permissions::from_mode(mode))
            .expect("the mode should be set");
    };
    set_mode(0o444);
    let outcome = bench.save("mine", load_number).await;
    tracing::info!(outcome = ?outcome, "failed_save_kept");
    assert!(
        matches!(
            outcome,
            Err(Error::Folder(FolderError::NoPermission { .. }))
        ),
        "the reason should be told"
    );
    bench.expect_copy("mine");
    set_mode(0o644);
    let outcome = bench.save("mine", load_number).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "the same edit may be tried again"
    );
    assert_eq!(bench.content(), b"mine", "the file should hold the text");
    assert!(bench.copy_list().is_empty(), "no copy should be left");
}

/// - A file with two hard links is written directly, and only once its copy is safe
///
/// # Example
/// - Input: `a.md` with a second name, then a data folder that cannot be made
/// - Output: the run logs `unprotected_write_refused`
#[tokio::test]
async fn hard_link_is_written_directly() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    fs::hard_link(&bench.file_path, bench.file_path.with_file_name("b.md"))
        .expect("the hard link should be made");
    bench.expect_direct_writes().await;
    let load_number = bench.open().await;
    fs::write(&bench.file_path, "longer other").expect("the file should be written");
    let outcome = bench.save("mine", load_number).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "a direct write should stop at an outside change too"
    );
    let kept = bench
        .documents
        .keep_my_version(&bench.path, edit("mine", load_number, 2))
        .await;
    assert!(
        matches!(kept, Ok(SaveOutcome::Saved)),
        "the operator's version should be saved"
    );
    assert_eq!(bench.content(), b"mine", "the file should hold it");
    fs::remove_dir(&bench.copy_folder).expect("the copy folder should be empty");
    fs::write(&bench.copy_folder, "in the way").expect("the file should be written");
    let outcome = bench
        .documents
        .save(&bench.path, edit("unprotected", load_number, 3))
        .await;
    tracing::info!(outcome = ?outcome, "unprotected_write_refused");
    assert!(
        matches!(outcome, Err(Error::Recovery { .. })),
        "a direct write without its copy should not start"
    );
    assert_eq!(bench.content(), b"mine", "the file should be untouched");
    let restored = bench
        .documents
        .restore()
        .await
        .expect("an edit in memory should come back without its copy");
    assert_eq!(
        restored.unreadable_list[0].copy_path, bench.copy_folder,
        "the folder that cannot be listed should be named"
    );
    let document = &restored.document_list[0].document;
    assert_eq!(document.text, "unprotected", "the edit should come back");
    let load_number = document.load_number;
    // Folio must not take the version it overwrites for its own old text
    fs::write(&bench.file_path, "other").expect("the file should be written");
    for edit_number in 1..=2 {
        let edit = edit("unprotected", load_number, edit_number);
        let _ = bench
            .documents
            .keep_my_version(&bench.path, edit.clone())
            .await;
    }
    let document = bench
        .documents
        .load_other_version(&bench.path)
        .await
        .expect("the other version should load");
    assert_eq!(document.text, "other", "the other version should stay");
}

/// - A file with extended permissions is written directly
///
/// # Example
/// - Input: `a.md` after `chmod +a` on macOS, or `setfacl` on Linux
/// - Output: the run logs `direct_write_done`
#[tokio::test]
async fn extended_permissions_are_written_directly() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let is_set = if cfg!(target_os = "macos") {
        run_tool(
            Command::new("chmod")
                .args(["+a", "everyone allow read"])
                .arg(&bench.file_path),
        )
    } else {
        run_tool(
            Command::new("setfacl")
                .args(["-m", "u:1:r"])
                .arg(&bench.file_path),
        )
    };
    if !is_set {
        tracing::warn!(
            test = "extended_permissions_are_written_directly",
            reason = "no_setfacl",
            "test_skipped"
        );
        return;
    }
    bench.expect_direct_writes().await;
}

/// - A file in a folder that takes no new file is written directly
/// - The root account may write everywhere, so the test skips itself there
///
/// # Example
/// - Input: a folder with mode `555`
/// - Output: the run logs `direct_write_done`
#[tokio::test]
async fn closed_folder_is_written_directly() {
    sysconf::init_logging();
    if rustix::process::geteuid().is_root() {
        tracing::warn!(
            test = "closed_folder_is_written_directly",
            reason = "root_account",
            "test_skipped"
        );
        return;
    }
    let bench = Bench::new("old text").await;
    let folder = bench.file_path.parent().expect("the file has a folder");
    fs::set_permissions(folder, Permissions::from_mode(0o555)).expect("the mode should be set");
    bench.expect_direct_writes().await;
    fs::set_permissions(folder, Permissions::from_mode(0o755)).expect("the mode should be set");
}

/// - A file of another user is written directly and keeps its owner
/// - Only the root account can give a file away, so the test skips itself for any other
///
/// # Example
/// - Input: `a.md` that belongs to user 1
/// - Output: the run logs `direct_write_done`
#[tokio::test]
async fn file_of_another_user_is_written_directly() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    if chown(&bench.file_path, Some(1), None).is_err() {
        tracing::warn!(
            test = "file_of_another_user_is_written_directly",
            reason = "not_root",
            "test_skipped"
        );
        return;
    }
    bench.expect_direct_writes().await;
    let owner = fs::metadata(&bench.file_path)
        .expect("the file should be there")
        .uid();
    assert_eq!(owner, 1, "the owner should be kept");
}

/// - A file that is a mount of its own is written directly
/// - Only the root account of Linux can make one, so the test skips itself elsewhere
///
/// # Example
/// - Input: `a.md` after `mount --bind` over itself
/// - Output: the run logs `direct_write_done`
#[tokio::test]
async fn mounted_file_is_written_directly() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    let is_mounted = cfg!(target_os = "linux")
        && run_tool(
            Command::new("mount")
                .arg("--bind")
                .args([&bench.file_path, &bench.file_path]),
        );
    if !is_mounted {
        tracing::warn!(
            test = "mounted_file_is_written_directly",
            reason = "no_file_mount",
            "test_skipped"
        );
        return;
    }
    let file_path = bench.file_path.clone();
    // The mount goes away before a failure is shown
    let outcome = tokio::spawn(async move { bench.expect_direct_writes().await }).await;
    let is_gone = run_tool(Command::new("umount").arg(&file_path));
    outcome.expect("the direct writes should work");
    assert!(is_gone, "the mount should be taken away");
}

/// - A write that lands between a direct write and its read-back is found
///
/// # Example
/// - Input: another program that changes the first byte while Folio writes 10 MB
/// - Output: the run logs `read_back_differed`
#[tokio::test(flavor = "multi_thread")]
async fn direct_write_is_read_back() {
    sysconf::init_logging();
    let bench = Bench::new("old text").await;
    fs::hard_link(&bench.file_path, bench.file_path.with_file_name("b.md"))
        .expect("the hard link should be made");
    let load_number = bench.open().await;
    let file = File::options()
        .read(true)
        .write(true)
        .open(&bench.file_path)
        .expect("the file should open");
    let other_program = thread::spawn(move || {
        let (mut first, start) = ([0_u8], Instant::now());
        while first != *b"n" && start.elapsed() < Duration::from_secs(30) {
            file.read_at(&mut first, 0).expect("the file should read");
        }
        file.write_at(b"X", 0).expect("the file should be written");
    });
    let text = "n".repeat(LARGE_BYTE_COUNT);
    let outcome = bench.save(&text, load_number).await;
    other_program.join().expect("the other program should end");
    tracing::info!(outcome = ?outcome, "read_back_differed");
    assert!(
        matches!(outcome, Err(Error::NotProven { .. })),
        "a file that differs should not count as saved"
    );
    assert_eq!(bench.copy_list().len(), 1, "the edit should be protected");
    let again = bench.save(&text, load_number).await;
    assert!(
        matches!(again, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "the other program's change should be asked about"
    );
}

/// - A direct write that runs out of space is recognized as Folio's own, and never as an outside change
/// - The next edit is saved, and giving the edit up brings the old text back, after a crash too
///
/// # Example
/// - Input: 6 MB written into a file with two hard links on a disk of 3 MB
/// - Output: the run logs `half_write_checked`
#[tokio::test]
async fn full_disk_leaves_no_half_text() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let Some(disk) = SmallDisk::make(temp.path()) else {
        tracing::warn!(
            test = "full_disk_leaves_no_half_text",
            reason = "no_small_disk",
            "test_skipped"
        );
        return;
    };
    let old_text = "old text\n".repeat(20_000);
    let too_much = "new text\n".repeat(700_000);
    let mut bench = Bench::in_folder(temp, &disk.folder, &old_text).await;
    fs::hard_link(&bench.file_path, bench.file_path.with_file_name("b.md"))
        .expect("the hard link should be made");
    let load_number = bench.open().await;
    for edit_number in 1..=2 {
        let outcome = bench
            .documents
            .save(&bench.path, edit(&too_much, load_number, edit_number))
            .await;
        let present = bench.content();
        tracing::info!(outcome = ?outcome, byte_count = present.len(), "half_write_checked");
        assert!(
            matches!(outcome, Err(Error::Folder(FolderError::Io { .. }))),
            "the full disk should be told, and not an outside change"
        );
        assert!(
            present != old_text.as_bytes() && present.len() < too_much.len(),
            "the file should be half written"
        );
        assert_eq!(bench.copy_list().len(), 1, "the edit should be protected");
    }
    let document = bench.start_again().await;
    assert!(document.text == too_much, "the whole edit should come back");
    let outside = bench.documents.check(&bench.path).await;
    assert!(
        matches!(outside, Ok(None)),
        "Folio's own half write is no outside change"
    );
    let document = bench
        .documents
        .load_other_version(&bench.path)
        .await
        .expect("the old text should load");
    assert!(document.text == old_text, "the old text should be back");
    assert!(
        bench.copy_list().is_empty(),
        "the given-up copy should be gone"
    );
    bench
        .save(&too_much, document.load_number)
        .await
        .expect_err("the disk should be full again");
    let document = bench.start_again().await;
    assert!(document.text == too_much, "the whole edit should come back");
    let document = bench
        .documents
        .load_other_version(&bench.path)
        .await
        .expect("the old text should load");
    assert!(
        document.text == old_text,
        "the old text should be back after a crash too"
    );
    bench
        .save(&too_much, document.load_number)
        .await
        .expect_err("the disk should be full again");
    let document = bench.start_again().await;
    let outcome = bench.save("small", document.load_number).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "a text that fits should be saved with no question"
    );
    assert_eq!(bench.content(), b"small", "the file should hold it");
}

/// - Opens and saves a text of 10 MB in both ways, and logs how long each step takes
///
/// # Example
/// - Input: 10 MB of lines, then one more line
/// - Output: the run logs `large_text_measured` with the time of each step
#[tokio::test]
async fn large_text_is_measured() {
    sysconf::init_logging();
    for (name, line, is_direct) in [
        ("replace", "0123456789 0123456789 0123456789\n", false),
        ("replace_crlf", "0123456789 0123456789 012345678\r\n", false),
        ("direct", "0123456789 0123456789 0123456789\n", true),
    ] {
        let bench = Bench::new(line.repeat(LARGE_BYTE_COUNT / line.len())).await;
        if is_direct {
            fs::hard_link(&bench.file_path, bench.file_path.with_file_name("b.md"))
                .expect("the hard link should be made");
        }
        let start = Instant::now();
        let document = bench
            .documents
            .open(&bench.path)
            .await
            .expect("the file should open");
        let open_ms = start.elapsed().as_millis();
        let mut text = document.text;
        text.push_str("one more line\n");
        let start = Instant::now();
        let outcome = bench.save(&text, document.load_number).await;
        let save_ms = start.elapsed().as_millis();
        tracing::info!(name, open_ms, save_ms, "large_text_measured");
        assert!(
            matches!(outcome, Ok(SaveOutcome::Saved)),
            "a large text should be saved"
        );
        let saved = String::from_utf8(bench.content()).expect("the file should be UTF-8");
        assert!(
            saved.replace("\r\n", "\n") == text,
            "the file should hold the text"
        );
    }
}
