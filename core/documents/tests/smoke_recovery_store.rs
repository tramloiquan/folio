//! smoke_recovery_store.rs — the restore tests: an edit comes back after a crash
//! - A second process does the saving, so that it can be killed for real

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use tempfile::TempDir;

use documents::{Documents, Edit, OutsideChange, RecoveryStore, Restored, SaveOutcome};
use folder_source::{EntryPath, FolderSource};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Tells the second process which temporary folder to work in; without it `saving_process` does nothing
const WORK_FOLDER_VAR: &str = "FOLIO_TEST_WORK_FOLDER";

/// Large enough that a kill often lands inside a write
const LARGE_LINE_COUNT: usize = 400_000;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// A second process that is killed when the test ends, pass or fail
struct SavingProcess(Child);

impl SavingProcess {
    /// - Starts this test program again, to run `saving_process` alone
    ///
    /// # Arguments
    /// - `work`: the temporary folder of the test
    ///
    /// # Returns
    /// - the process, once it has opened `a.md`
    ///
    /// # Example
    /// - Input: a folder with `folder/a.md`
    /// - Output: a process that saves `a.md` without pause
    fn start(work: &Path) -> Self {
        let _ = fs::remove_file(work.join("ready"));
        let program = env::current_exe().expect("the test program has a path");
        let process = Command::new(program)
            .args(["--exact", "saving_process"])
            .env(WORK_FOLDER_VAR, work)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(Self)
            .expect("the second process should start");
        let start = Instant::now();
        while !work.join("ready").exists() {
            assert!(
                start.elapsed() < Duration::from_secs(30),
                "the second process should get ready"
            );
            thread::sleep(Duration::from_millis(1));
        }
        process
    }
}

impl Drop for SavingProcess {
    /// - Kills the process with no chance to clean up, as a crash would
    ///
    /// # Example
    /// - Input: a process in the middle of a save
    /// - Output: the process is gone
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// - Makes a temporary folder with `folder/a.md`
///
/// # Arguments
/// - `text`: what `a.md` holds
///
/// # Returns
/// - the temporary folder, and the path of `a.md`
///
/// # Example
/// - Input: `old text`
/// - Output: a folder whose `folder/a.md` holds `old text`
fn make_work_folder(text: &str) -> (TempDir, PathBuf) {
    let work = tempfile::tempdir().expect("a temporary folder should be made");
    let file_path = work.path().join("folder").join("a.md");
    fs::create_dir(work.path().join("folder")).expect("the folder should be made");
    fs::write(&file_path, text).expect("the file should be written");
    (work, file_path)
}

/// - Opens the folder as a new start of Folio would
///
/// # Arguments
/// - `work`: the temporary folder of the test
/// - `store`: the store of this start
///
/// # Returns
/// - the texts, and what came back
///
/// # Example
/// - Input: a folder where an edit of `a.md` waits
/// - Output: one restored document
async fn start_again(work: &Path, store: &RecoveryStore) -> (Documents, Restored) {
    let source = FolderSource::open_local(&work.join("folder"))
        .await
        .expect("the folder should open");
    let documents = Documents::new(source, store.clone());
    let restored = documents
        .restore()
        .await
        .expect("the copies should be listed");
    (documents, restored)
}

/// - Leaves an edit waiting, by saving it over an outside change
///
/// # Arguments
/// - `work`: the temporary folder of the test
/// - `store`: the store that gets the copy
/// - `name`: the file
/// - `text`: the edit
///
/// # Returns
/// - the texts, which hold the copy until they are dropped
///
/// # Example
/// - Input: `a.md` and `mine`
/// - Output: `a.md` holds `other`, and a copy holds `mine`
async fn leave_waiting(work: &Path, store: &RecoveryStore, name: &str, text: &str) -> Documents {
    let file_path = work.join("folder").join(name);
    fs::write(&file_path, "old text").expect("the file should be written");
    let source = FolderSource::open_local(&work.join("folder"))
        .await
        .expect("the folder should open");
    let documents = Documents::new(source, store.clone());
    let path = entry_path(name);
    let document = documents.open(&path).await.expect("the file should open");
    fs::write(&file_path, "other").expect("the file should be written");
    let outcome = documents
        .save(&path, edit(text, document.load_number))
        .await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(_))),
        "the edit should wait"
    );
    documents
}

/// - Lists the names in the folder of the recovery copies
///
/// # Arguments
/// - `work`: the temporary folder of the test
///
/// # Returns
/// - the names, sorted, or nothing when no copy was ever written
///
/// # Example
/// - Input: a folder with one waiting edit
/// - Output: one name that ends in `.edit`
fn copy_name_list(work: &Path) -> Vec<String> {
    let mut name_list: Vec<String> = fs::read_dir(work.join("recovery"))
        .into_iter()
        .flatten()
        .map(|item| {
            let item = item.expect("the copy should list");
            item.file_name().to_string_lossy().into_owned()
        })
        .collect();
    name_list.sort();
    name_list
}

/// - Waits until the second process has a file of a kind on the disk, which marks a step of its save
///
/// # Arguments
/// - `folder`: where the file appears
/// - `suffix`: how its name ends
///
/// # Example
/// - Input: the folder of the copies and `.edit`
/// - Output: returns while a direct write is running
fn wait_for_step(folder: &Path, suffix: &str) {
    let start = Instant::now();
    let has_file = || {
        fs::read_dir(folder)
            .into_iter()
            .flatten()
            .flatten()
            .any(|item| item.file_name().to_string_lossy().ends_with(suffix))
    };
    while !has_file() {
        assert!(
            start.elapsed() < Duration::from_secs(30),
            "the second process should save"
        );
    }
}

/// - Builds a checked path
///
/// # Arguments
/// - `name`: the file
///
/// # Returns
/// - its path in the open folder
///
/// # Example
/// - Input: `a.md`
/// - Output: the path `a.md`
fn entry_path(name: &str) -> EntryPath {
    EntryPath::parse(name).expect("the test path is valid")
}

/// - Builds the first edit of a load
///
/// # Arguments
/// - `text`: the whole text
/// - `load_number`: the load it grew from
///
/// # Returns
/// - the edit
///
/// # Example
/// - Input: `new` and `1`
/// - Output: edit 1 of load 1
fn edit(text: &str, load_number: u32) -> Edit {
    Edit {
        text: text.to_owned(),
        load_number,
        edit_number: 1,
    }
}

/// - Builds one of the texts that the second process saves in turn
/// - Neighbors differ in every line and in length, so a mix of two is always seen
///
/// # Arguments
/// - `turn`: the number of the save
///
/// # Returns
/// - a text of about 2 MB
///
/// # Example
/// - Input: `1`
/// - Output: 380,000 lines of `1111`
fn large_text(turn: usize) -> String {
    let letter = turn % 10;
    format!("{letter}{letter}{letter}{letter}\n").repeat(LARGE_LINE_COUNT - letter * 20_000)
}

//////////////////////////////////////////////////////////////////////
// RECOVERY STORE TESTS
//////////////////////////////////////////////////////////////////////

/// - The second process of the tests below: it saves large texts until it is killed
/// - Does nothing when no test asked for it
///
/// # Example
/// - Input: `FOLIO_TEST_WORK_FOLDER` naming a folder with `folder/a.md`
/// - Output: never returns
#[tokio::test]
async fn saving_process() {
    sysconf::init_logging();
    let Some(work) = env::var_os(WORK_FOLDER_VAR).map(PathBuf::from) else {
        tracing::info!("no_test_asked_for_this_process");
        return;
    };
    let source = FolderSource::open_local(&work.join("folder"))
        .await
        .expect("the folder should open");
    let documents = Documents::new(source, RecoveryStore::new(&work.join("recovery")));
    let path = entry_path("a.md");
    let load_number = documents
        .open(&path)
        .await
        .expect("the file should open")
        .load_number;
    fs::write(work.join("ready"), "").expect("the sign should be written");
    for turn in 1.. {
        let edit = Edit {
            text: large_text(turn),
            load_number,
            edit_number: u32::try_from(turn).expect("the test is killed long before"),
        };
        // A save that cannot work is tried again and again, like an edit that waits
        let _ = documents.save(&path, edit).await;
    }
}

/// - A process that is killed during saves leaves a whole text in the file
///
/// # Example
/// - Input: 8 kills, each at another moment of a save
/// - Output: the run logs `killed_during_save` for each one
#[tokio::test]
async fn killed_during_saves_leaves_a_whole_text() {
    sysconf::init_logging();
    let whole_text_list: Vec<String> = (0..10).map(large_text).collect();
    let (work, file_path) = make_work_folder(&whole_text_list[0]);
    let mut cut_count = 0;
    for round in 0..8 {
        let process = SavingProcess::start(work.path());
        wait_for_step(&work.path().join("folder"), ".tmp");
        thread::sleep(Duration::from_millis(round));
        drop(process);
        // A file that still waits beside the target shows that the kill cut the save
        for item in fs::read_dir(work.path().join("folder")).expect("the folder should list") {
            let path = item.expect("the entry should read").path();
            if path != file_path {
                fs::remove_file(path).expect("the leftover should be deleted");
                cut_count += 1;
            }
        }
        let content = fs::read(&file_path).expect("the file should read");
        tracing::info!(round, byte_count = content.len(), "killed_during_save");
        assert!(
            whole_text_list
                .iter()
                .any(|text| text.as_bytes() == content),
            "the file should hold one whole text"
        );
    }
    tracing::info!(cut_count, "saves_cut");
    assert!(cut_count > 0, "some kills should land inside a save");
}

/// - A process that is killed during direct writes leaves an edit that comes back and is saved
/// - No question is asked, because the copy tells Folio's half write from an outside change
///
/// # Example
/// - Input: 8 kills, each at another moment of a save, on a file with two hard links
/// - Output: the run logs `killed_during_direct_write` for each one
#[tokio::test]
async fn killed_during_direct_writes_restores_the_text() {
    sysconf::init_logging();
    let whole_text_list: Vec<String> = (0..10).map(large_text).collect();
    let (work, file_path) = make_work_folder(&whole_text_list[0]);
    fs::hard_link(&file_path, file_path.with_file_name("b.md"))
        .expect("the hard link should be made");
    let mut cut_count = 0;
    for round in 0..8 {
        let process = SavingProcess::start(work.path());
        wait_for_step(&work.path().join("recovery"), ".edit");
        thread::sleep(Duration::from_millis(round));
        drop(process);
        let is_whole = |content: &[u8]| {
            whole_text_list
                .iter()
                .any(|text| text.as_bytes() == content)
        };
        let was_whole = is_whole(&fs::read(&file_path).expect("the file should read"));
        let store = RecoveryStore::new(&work.path().join("recovery"));
        let (documents, restored) = start_again(work.path(), &store).await;
        let restored_count = restored.document_list.len();
        tracing::info!(
            round,
            was_whole,
            restored_count,
            "killed_during_direct_write"
        );
        assert!(
            restored.unreadable_list.is_empty(),
            "a copy is never half written"
        );
        cut_count += restored_count;
        for item in restored.document_list {
            let edit = edit(&item.document.text, item.document.load_number);
            let outcome = documents.save(&item.path, edit).await;
            assert!(
                matches!(outcome, Ok(SaveOutcome::Saved)),
                "the edit should be saved with no question"
            );
            assert!(
                fs::read(&file_path).expect("the file should read")
                    == item.document.text.as_bytes(),
                "the file should hold the restored text"
            );
        }
        assert!(
            is_whole(&fs::read(&file_path).expect("the file should read")),
            "the file should hold one whole text"
        );
        assert!(
            copy_name_list(work.path()).is_empty(),
            "no copy should be left"
        );
    }
    tracing::info!(cut_count, "direct_writes_cut");
    assert!(cut_count > 0, "some kills should land inside a save");
}

/// - An edit that waits when the process is killed is back at the next start, then in its file
///
/// # Example
/// - Input: a process that cannot save, since the place of `a.md` is taken by a folder
/// - Output: the run logs `killed_while_waiting`
#[tokio::test]
async fn killed_while_waiting_restores_the_edit() {
    sysconf::init_logging();
    let (work, file_path) = make_work_folder("old text");
    let process = SavingProcess::start(work.path());
    fs::remove_file(&file_path).expect("the file should be deleted");
    fs::create_dir(&file_path).expect("the folder should be made");
    let start = Instant::now();
    let copy_folder = work.path().join("recovery");
    while !copy_name_list(work.path())
        .iter()
        .any(|name| name.ends_with(".edit"))
    {
        assert!(
            start.elapsed() < Duration::from_secs(30),
            "the edit should wait in a copy"
        );
        // A save that was faster than this test put the file back
        if file_path.is_file() {
            fs::remove_file(&file_path).expect("the file should be deleted");
            fs::create_dir(&file_path).expect("the folder should be made");
        }
        thread::sleep(Duration::from_millis(1));
    }
    drop(process);
    fs::remove_dir(&file_path).expect("the folder should be deleted");
    let store = RecoveryStore::new(&copy_folder);
    let (documents, restored) = start_again(work.path(), &store).await;
    tracing::info!(
        restored_count = restored.document_list.len(),
        "killed_while_waiting"
    );
    assert_eq!(restored.document_list.len(), 1, "the edit should come back");
    let document = &restored.document_list[0].document;
    assert!(
        (0..10).any(|turn| large_text(turn) == document.text),
        "the whole text should come back"
    );
    let outcome = documents
        .keep_my_version(
            &entry_path("a.md"),
            edit(&document.text, document.load_number),
        )
        .await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "the edit should reach its file"
    );
    assert!(
        fs::read(&file_path).expect("the file should read") == document.text.as_bytes(),
        "the file should hold the typed text"
    );
    assert!(
        copy_name_list(work.path()).is_empty(),
        "no copy should be left"
    );
}

/// - A file that changed while its edit waited is not overwritten, and both versions can be reached
/// - Text with `\r\n` and a byte-order mark comes back as it was
///
/// # Example
/// - Input: `a.md` changed to `other` while `mine` waited
/// - Output: the run logs `changed_while_away`
#[tokio::test]
async fn changed_while_away_asks_first() {
    sysconf::init_logging();
    let (work, file_path) = make_work_folder("");
    let store = RecoveryStore::new(&work.path().join("recovery"));
    drop(leave_waiting(work.path(), &store, "a.md", "mine\r\nand more").await);
    let (documents, restored) = start_again(work.path(), &store).await;
    let document = &restored.document_list[0].document;
    let edit = edit(&document.text, document.load_number);
    let path = entry_path("a.md");
    let outcome = documents.save(&path, edit.clone()).await;
    tracing::info!(outcome = ?outcome, "changed_while_away");
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "Folio should ask first"
    );
    assert_eq!(
        fs::read(&file_path).expect("the file should read"),
        b"other",
        "the other version should be untouched"
    );
    let outcome = documents.keep_my_version(&path, edit).await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "the operator's version should still be there"
    );
    assert_eq!(
        fs::read(&file_path).expect("the file should read"),
        b"mine\r\nand more",
        "the file should hold the typed text, byte for byte"
    );
}

/// - An edit typed while another version was loading still asks first after a crash
///
/// # Example
/// - Input: a text that grew from load 1, after load 2
/// - Output: the run logs `older_text_restored`
#[tokio::test]
async fn older_text_never_wins_after_a_crash() {
    sysconf::init_logging();
    let (work, file_path) = make_work_folder("old text");
    let store = RecoveryStore::new(&work.path().join("recovery"));
    let (documents, _) = start_again(work.path(), &store).await;
    let path = entry_path("a.md");
    let first = documents.open(&path).await.expect("the file should open");
    fs::write(&file_path, "other").expect("the file should be written");
    documents.open(&path).await.expect("the file should open");
    let outcome = documents
        .save(&path, edit("typed meanwhile", first.load_number))
        .await;
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "Folio should ask first"
    );
    drop(documents);
    let (documents, restored) = start_again(work.path(), &store).await;
    let document = &restored.document_list[0].document;
    let outcome = documents
        .save(&path, edit(&document.text, document.load_number))
        .await;
    tracing::info!(outcome = ?outcome, "older_text_restored");
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "Folio should ask first after a crash too"
    );
    assert_eq!(
        fs::read(&file_path).expect("the file should read"),
        b"other",
        "the newer version should be untouched"
    );
}

/// - A copy goes to one window at a time, which gets it again when its page is loaded again
/// - It goes to its own folder only, and the newest of a file comes first
///
/// # Example
/// - Input: two windows on one folder, each with a waiting edit of `a.md`
/// - Output: the run logs `copies_shared_out`
#[tokio::test]
async fn copy_goes_to_one_window() {
    sysconf::init_logging();
    let (work, _) = make_work_folder("");
    let (other_work, _) = make_work_folder("");
    let store = RecoveryStore::new(&work.path().join("recovery"));
    let first_window = leave_waiting(work.path(), &store, "a.md", "older").await;
    let reloaded = first_window
        .restore()
        .await
        .expect("the copies should be listed");
    assert_eq!(
        reloaded.document_list.len(),
        1,
        "a window whose page is loaded again should get its own edit back"
    );
    // The times of the two copies must differ on a disk that counts whole milliseconds
    thread::sleep(Duration::from_millis(20));
    let second_window = leave_waiting(work.path(), &store, "a.md", "newer").await;
    let (_, restored) = start_again(work.path(), &store).await;
    assert!(
        restored.document_list.is_empty(),
        "a copy in use should not be offered"
    );
    drop((first_window, second_window));
    let (_, restored) = start_again(other_work.path(), &store).await;
    assert_eq!(
        restored,
        Restored::default(),
        "another folder should get nothing"
    );
    for text in ["newer", "older"] {
        let (documents, restored) = start_again(work.path(), &store).await;
        tracing::info!(
            restored_count = restored.document_list.len(),
            "copies_shared_out"
        );
        assert_eq!(restored.document_list.len(), 1, "one edit should come back");
        assert_eq!(
            restored.document_list[0].document.text, text,
            "the newest edit should come first"
        );
        documents
            .discard(&entry_path("a.md"))
            .await
            .expect("the edit should be given up");
    }
    assert!(
        copy_name_list(work.path()).is_empty(),
        "no copy should be left"
    );
}

/// - A damaged copy is named once and set aside, and the others still come back
///
/// # Example
/// - Input: a copy without its last bytes, one without its first line, one of a newer Folio, and a good one
/// - Output: the run logs `damaged_copies_named`
#[tokio::test]
async fn damaged_copy_is_named() {
    sysconf::init_logging();
    let (work, _) = make_work_folder("");
    let store = RecoveryStore::new(&work.path().join("recovery"));
    let copy_folder = work.path().join("recovery");
    for (name, damage) in [("cut.md", "cut"), ("lost.md", "lost"), ("new.md", "new")] {
        let earlier_list = copy_name_list(work.path());
        drop(leave_waiting(work.path(), &store, name, "some typed text").await);
        let copy_path = copy_name_list(work.path())
            .into_iter()
            .find(|name| !earlier_list.contains(name))
            .map(|name| copy_folder.join(name))
            .expect("the edit should have a copy");
        let copy = fs::read(&copy_path).expect("the copy should read");
        let damaged = match damage {
            "cut" => copy[..copy.len() - 5].to_vec(),
            "lost" => copy[..20].to_vec(),
            _ => String::from_utf8(copy)
                .expect("the copy is text")
                .replace("\"version\":1", "\"version\":2")
                .into_bytes(),
        };
        fs::write(&copy_path, damaged).expect("the copy should be written");
    }
    fs::write(copy_folder.join(".new-left"), "half a copy").expect("the file should be written");
    drop(leave_waiting(work.path(), &store, "good.md", "mine").await);
    let (documents, restored) = start_again(work.path(), &store).await;
    tracing::info!(unreadable = ?restored.unreadable_list, "damaged_copies_named");
    assert_eq!(
        restored.document_list.len(),
        1,
        "the good copy should come back"
    );
    assert_eq!(
        restored.document_list[0].document.text, "mine",
        "the good copy should be whole"
    );
    let mut path_list: Vec<_> = restored
        .unreadable_list
        .iter()
        .map(|copy| copy.path.as_deref())
        .collect();
    path_list.sort_unstable();
    assert_eq!(
        path_list,
        [None, None, Some("cut.md")],
        "a cut copy should name its file"
    );
    drop(documents);
    let (_, restored) = start_again(work.path(), &store).await;
    assert_eq!(
        restored.unreadable_list.len(),
        1,
        "only the copy of a newer Folio should be named again"
    );
    let name_list = copy_name_list(work.path());
    assert_eq!(
        name_list
            .iter()
            .filter(|name| name.ends_with(".damaged"))
            .count(),
        2,
        "the damaged copies should be kept"
    );
    assert!(
        !name_list.iter().any(|name| name.starts_with(".new-")),
        "a half-written copy should be deleted"
    );
}
