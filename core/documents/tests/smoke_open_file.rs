//! smoke_open_file.rs — the save order of a remote file, and the five restore tests of the architecture
//! - A relay between Folio and the test server cuts or silences the connection at a chosen byte
//! - A second connection, which the relay never touches, prepares and reads the files on the server
//! - Without the config keys of the test server, every test skips itself

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    env,
    fs::{self, Permissions},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};

use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        TcpListener, TcpStream,
        tcp::{OwnedReadHalf, OwnedWriteHalf},
    },
    sync::{Semaphore, watch},
    time::sleep,
};

use documents::{Documents, Edit, Error, OutsideChange, RecoveryStore, Restored, SaveOutcome};
use folder_source::{EntryPath, Error as FolderError, FolderSource};
use ssh_connection::{
    ConnectionState, HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The server drops new logins at random once 10 are unfinished, and other test files log in too
static LOGIN_ROOM: Semaphore = Semaphore::const_new(2);

/// Runs a script, which is the second value, in the folder that is the first
const RUN_SCRIPT: &str = "cd \"$1\" && s=$2 && shift 2 && eval \"$s\"";

/// More than any file of these tests holds
const MAX_OUTPUT: usize = 1024 * 1024;

/// More bytes than any test sends, so the relay does not cut
const NO_CUT: i64 = i64::MAX;

/// Tells the second process which temporary folder to work in; without it `remote_saving_process`
/// does nothing
const WORK_FOLDER_VAR: &str = "FOLIO_TEST_REMOTE_WORK_FOLDER";

/// Tells the second process the port of the relay
const RELAY_PORT_VAR: &str = "FOLIO_TEST_RELAY_PORT";

/// Tells the second process the folder on the server
const SERVER_FOLDER_VAR: &str = "FOLIO_TEST_SERVER_FOLDER";

/// The text that the second process types; its file has `\r\n` and a byte-order mark, which a save
/// puts back
const TYPED_TEXT: &str = "typed while the connection was gone\nsecond line\n";

/// Longest wait for a step of the second process
const STEP_TIME_LIMIT: Duration = Duration::from_secs(30);

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// Passes connections on to the test server, and cuts or silences them when a test says so
#[derive(Debug)]
struct Relay {
    port: u16,
    /// Bytes that may still pass to the server before the relay cuts the connection
    left_count: Arc<AtomicI64>,
    /// Bytes of the server that may still pass back before the relay cuts the connection
    answer_count: Arc<AtomicI64>,
    silence: watch::Sender<bool>,
}

impl Relay {
    /// - Starts to pass connections on to the test server
    ///
    /// # Arguments
    /// - `target_port`: the port of the test server
    ///
    /// # Returns
    /// - the relay, which passes everything on until it is told otherwise
    ///
    /// # Example
    /// - Input: `2222`
    /// - Output: a relay on a free port
    async fn start(target_port: &str) -> Self {
        let target = format!("127.0.0.1:{target_port}");
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a free port should be found");
        let port = listener
            .local_addr()
            .expect("the relay should have a port")
            .port();
        let left_count = Arc::new(AtomicI64::new(NO_CUT));
        let answer_count = Arc::new(AtomicI64::new(NO_CUT));
        let (silence, is_silent) = watch::channel(false);
        let (relay_left, relay_answer) = (Arc::clone(&left_count), Arc::clone(&answer_count));
        tokio::spawn(async move {
            while let Ok((near, _)) = listener.accept().await {
                let far = TcpStream::connect(&target)
                    .await
                    .expect("the test server should be there");
                let (left_count, answer_count) =
                    (Arc::clone(&relay_left), Arc::clone(&relay_answer));
                let mut is_silent = is_silent.clone();
                tokio::spawn(async move {
                    let (mut near_read, mut near_write) = near.into_split();
                    let (mut far_read, mut far_write) = far.into_split();
                    let is_stopped = tokio::select! {
                        () = pass_on(&mut near_read, &mut far_write, &left_count) => false,
                        () = pass_on(&mut far_read, &mut near_write, &answer_count) => false,
                        change = is_silent.wait_for(|is_silent| *is_silent) => change.is_ok(),
                    };
                    if is_stopped {
                        // both sides stay open, so nobody is told that the network stopped
                        sleep(Duration::from_secs(60)).await;
                    }
                });
            }
        });
        Self {
            port,
            left_count,
            answer_count,
            silence,
        }
    }

    /// - Lets a number of bytes pass in each direction, and then cuts the connection
    ///
    /// # Arguments
    /// - `count`: the bytes to the server, or `NO_CUT`
    /// - `answer_count`: the bytes of its answers, or `NO_CUT`
    ///
    /// # Example
    /// - Input: `0` and `NO_CUT`
    /// - Output: the next byte to the server cuts the connection
    fn cut_after(&self, count: i64, answer_count: i64) {
        self.left_count.store(count, Ordering::SeqCst);
        self.answer_count.store(answer_count, Ordering::SeqCst);
    }

    /// - Counts the bytes that passed since the last `cut_after(NO_CUT, NO_CUT)`
    ///
    /// # Returns
    /// - the bytes to the server, and those of its answers
    ///
    /// # Example
    /// - Input: one save of 200 KB
    /// - Output: about 213,000 and 2,700
    fn passed_count(&self) -> (i64, i64) {
        (
            NO_CUT - self.left_count.load(Ordering::SeqCst),
            NO_CUT - self.answer_count.load(Ordering::SeqCst),
        )
    }
}

/// - Passes one direction of a connection on, until its bytes are used up or a side ends
///
/// # Arguments
/// - `reader`: where the bytes come from
/// - `writer`: where they go
/// - `left_count`: how many may still pass
///
/// # Example
/// - Input: 10 bytes, of which 4 may pass
/// - Output: 4 bytes arrive, and the call ends
async fn pass_on(reader: &mut OwnedReadHalf, writer: &mut OwnedWriteHalf, left_count: &AtomicI64) {
    let mut piece = [0; 4096];
    let mut is_open = true;
    while is_open && let Ok(count @ 1..) = reader.read(&mut piece).await {
        let size = i64::try_from(count).expect("a piece is small");
        let left = left_count.fetch_sub(size, Ordering::SeqCst);
        let passed = usize::try_from(left.clamp(0, size)).unwrap_or(0);
        is_open = writer.write_all(&piece[..passed]).await.is_ok() && passed == count;
    }
}

/// A second process that is killed when the test ends, pass or fail
struct SavingProcess(Child);

impl Drop for SavingProcess {
    /// - Kills the process with no chance to clean up, as a crash would
    ///
    /// # Example
    /// - Input: a process whose save waits on a silent server
    /// - Output: the process is gone
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Two logins to the test server, a folder on it, and a folder of recovery copies on this computer
struct Bench {
    temp: TempDir,
    /// The login of Folio, through the relay
    connection: SshConnection,
    /// The login of the test itself, straight to the server
    direct: SshConnection,
    folder: String,
}

impl Bench {
    /// - Reads the config keys, logs in twice, and makes a folder on the server
    ///
    /// # Arguments
    /// - `test`: the name of the test, for the skip line
    ///
    /// # Returns
    /// - the bench and the relay, or `None` when the server is not configured
    ///
    /// # Example
    /// - Input: a machine with an empty `.env`
    /// - Output: `None`, and the line `test_skipped`
    async fn open(test: &str) -> Option<(Self, Relay)> {
        sysconf::init_logging();
        let key_list = ["FOLIO_TEST_SSH_PORT", "FOLIO_TEST_SSH_PASSWORD"].map(sysconf::conf);
        if let [Ok(port), Ok(password)] = key_list {
            let relay = Relay::start(port).await;
            let temp = tempfile::tempdir().expect("a temporary folder should be made");
            let connection = make_connection(temp.path(), &relay.port.to_string(), password);
            let direct = make_connection(temp.path(), port, password);
            log_in(&connection).await;
            log_in(&direct).await;
            let mut bench = Self {
                temp,
                connection,
                direct,
                folder: String::new(),
            };
            bench.folder = "/".to_owned();
            let folder = bench.run("printf %s \"$(mktemp -d)\"", &[]).await;
            bench.folder = String::from_utf8(folder).expect("the path should be text");
            Some((bench, relay))
        } else {
            tracing::warn!(test, reason = "no_test_server", "test_skipped");
            None
        }
    }

    /// - Runs a shell script that must succeed, in the folder of the test, over the direct login
    ///
    /// # Arguments
    /// - `script`: the script, which finds its values in `"$1"` and so on
    /// - `value_list`: the values
    ///
    /// # Returns
    /// - what it printed, byte for byte
    ///
    /// # Example
    /// - Input: `cat a.md`
    /// - Output: the bytes of `a.md`
    async fn run(&self, script: &str, value_list: &[&[u8]]) -> Vec<u8> {
        let command = value_list.iter().fold(
            ServerCommand::new(RUN_SCRIPT)
                .argument(&self.folder)
                .argument(script),
            |command, value| command.argument(value),
        );
        let output = self
            .direct
            .run_command(&command, MAX_OUTPUT)
            .await
            .expect("the command should run");
        assert_eq!(output.exit_code, Some(0), "it should succeed: {output:?}");
        output.stdout
    }

    /// - Writes a file in the folder of the test
    ///
    /// # Arguments
    /// - `name`: the file
    /// - `content`: its bytes
    ///
    /// # Example
    /// - Input: `a.md` and `old`
    /// - Output: the server holds `a.md` with `old`
    async fn write(&self, name: &str, content: &[u8]) {
        self.run("printf %s \"$2\" > \"$1\"", &[name.as_bytes(), content])
            .await;
    }

    /// - Writes the text of `large_text` in the folder of the test, made on the server, since a
    ///   command cannot carry it
    ///
    /// # Arguments
    /// - `name`: the file
    /// - `turn`: the number of the text
    ///
    /// # Example
    /// - Input: `a.md` and `0`
    /// - Output: the server holds `a.md` with 20,000 lines of `AAAAAAAAA`
    async fn write_large(&self, name: &str, turn: usize) {
        let text = large_text(turn);
        let line = text.lines().next().expect("the text has lines");
        let line_count = text.lines().count().to_string();
        self.run(
            "yes \"$2\" | head -n \"$3\" > \"$1\"",
            &[name.as_bytes(), line.as_bytes(), line_count.as_bytes()],
        )
        .await;
    }

    /// - Reads a file in the folder of the test
    ///
    /// # Arguments
    /// - `name`: the file
    ///
    /// # Returns
    /// - its bytes
    ///
    /// # Example
    /// - Input: `a.md`
    /// - Output: what the server holds
    async fn read(&self, name: &str) -> Vec<u8> {
        self.run("cat -- \"$1\"", &[name.as_bytes()]).await
    }

    /// - Starts Folio's side anew, as a new start after a crash would: a new store and a new folder
    ///
    /// # Returns
    /// - the texts, and what came back
    ///
    /// # Example
    /// - Input: a bench where an edit of `a.md` waits in a copy
    /// - Output: one restored document
    async fn start_again(&self) -> (Documents, Restored) {
        let source = FolderSource::open_remote(&self.connection, &self.folder)
            .await
            .expect("the folder should open");
        let documents = Documents::new(source, RecoveryStore::new(&self.copy_folder()));
        let restored = documents
            .restore()
            .await
            .expect("the copies should be listed");
        (documents, restored)
    }

    /// - Gives the folder of the recovery copies
    ///
    /// # Returns
    /// - its path, which the first copy makes
    ///
    /// # Example
    /// - Input: a new bench
    /// - Output: `recovery` inside the temporary folder
    fn copy_folder(&self) -> PathBuf {
        self.temp.path().join("recovery")
    }

    /// - Lists the waiting recovery copies
    ///
    /// # Returns
    /// - their paths, sorted
    ///
    /// # Example
    /// - Input: a bench after a save that lost its connection
    /// - Output: one path that ends in `.edit`
    fn copy_list(&self) -> Vec<PathBuf> {
        let mut copy_list: Vec<PathBuf> = fs::read_dir(self.copy_folder()).map_or_else(
            |_| Vec::new(),
            |item_iter| {
                item_iter
                    .map(|item| item.expect("the copy should list").path())
                    .filter(|path| path.extension().is_some_and(|suffix| suffix == "edit"))
                    .collect()
            },
        );
        copy_list.sort();
        copy_list
    }

    /// - Waits until the old login through the relay has ended, and logs in again on it
    ///
    /// # Arguments
    /// - `relay`: the relay, which passes everything on again
    ///
    /// # Example
    /// - Input: a connection that the relay cut
    /// - Output: the state `Connected`
    async fn reconnect(&self, relay: &Relay) {
        relay.cut_after(NO_CUT, NO_CUT);
        relay.silence.send_replace(false);
        for _ in 0..25 {
            if self.connection.state() == ConnectionState::Lost {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        if self.connection.state() == ConnectionState::Connected {
            // the call took fewer bytes than the cut, or the relay is only silent
            self.connection.close().await;
        }
        log_in(&self.connection).await;
    }

    /// - Deletes the folder of the test on the server, and ends both logins
    ///
    /// # Example
    /// - Input: a test that is done
    /// - Output: nothing of it is left on the server
    async fn close(self) {
        let command = ServerCommand::new("rm -rf -- \"$1\"").argument(&self.folder);
        let output = self.direct.run_command(&command, MAX_OUTPUT).await;
        tracing::info!(is_deleted = output.is_ok(), "server_folder_removed");
        self.connection.close().await;
        self.direct.close().await;
    }
}

/// - Prepares a connection whose questions a small script answers, in place of Folio
///
/// # Arguments
/// - `folder`: the folder for the SSH files
/// - `port`: the port of the server or of a relay
/// - `password`: the password of the test account
///
/// # Returns
/// - a connection that is not logged in
///
/// # Example
/// - Input: a temporary folder, the port of the test server, and its password
/// - Output: a connection that needs no operator
fn make_connection(folder: &Path, port: &str, password: &str) -> SshConnection {
    let path = |name: &str| folder.join(name);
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
    let settings = path(&format!("config_{port}"));
    fs::write(
        &settings,
        format!(
            "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  IdentityFile none\n  \
             IdentityAgent none\n  IdentitiesOnly yes\n"
        ),
    )
    .expect("the settings should be written");
    SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program,
            files: SshFiles::for_test(&path("known_hosts"), &settings)
                .expect("a temporary path should be plain"),
        },
    )
}

/// - Logs in, and waits until the connection is open
///
/// # Arguments
/// - `connection`: a connection of `make_connection`
///
/// # Example
/// - Input: a connection that was lost
/// - Output: the state `Connected`
async fn log_in(connection: &SshConnection) {
    let _place = LOGIN_ROOM
        .acquire()
        .await
        .expect("the room should stay open");
    let mut login = connection.log_in().await.expect("the login should start");
    while !matches!(
        login.next_event().await.expect("the login should go on"),
        LoginEvent::Connected
    ) {}
}

/// - Waits until a file of the second process exists, which marks a step it reached
///
/// # Arguments
/// - `path`: the file
///
/// # Example
/// - Input: `ready` in the work folder
/// - Output: returns once the second process has opened its file
async fn wait_for_file(path: &Path) {
    let start = Instant::now();
    while !path.exists() {
        assert!(
            start.elapsed() < STEP_TIME_LIMIT,
            "{} should appear",
            path.display()
        );
        sleep(Duration::from_millis(5)).await;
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
fn entry(name: &str) -> EntryPath {
    EntryPath::parse(name).expect("the test path is valid")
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

/// - Builds a large text in which a mix of two texts always shows
///
/// # Arguments
/// - `turn`: the number of the text; neighbors differ in every line and in length
///
/// # Returns
/// - about 200 KB of lines
///
/// # Example
/// - Input: `1`
/// - Output: 20,001 lines of `BBBBBBBBB`
fn large_text(turn: usize) -> String {
    let letter = char::from(b'A' + u8::try_from(turn % 26).expect("the rest is small"));
    let line = format!("{}\n", letter.to_string().repeat(9));
    line.repeat(20_000 + turn)
}

/// - Tells whether a result is the loss of the connection
///
/// # Arguments
/// - `outcome`: what a call of the documents gave
///
/// # Returns
/// - `true` for `ConnectionLost`
///
/// # Example
/// - Input: a save over a cut relay
/// - Output: `true`
fn is_lost<T>(outcome: &Result<T, Error>) -> bool {
    matches!(
        outcome,
        Err(Error::Folder(FolderError::ConnectionLost { .. }))
    )
}

//////////////////////////////////////////////////////////////////////
// OPEN FILE TESTS
//////////////////////////////////////////////////////////////////////

/// - The second process of `killed_while_waiting_restores_the_edit`: it logs in through the relay,
///   opens `a.md`, and saves one edit when told to, which then waits on a silent server
/// - Does nothing when no test asked for it
///
/// # Example
/// - Input: `FOLIO_TEST_REMOTE_WORK_FOLDER` naming a temporary folder, and the relay and the folder
/// - Output: never returns once it was told to save
#[tokio::test(flavor = "multi_thread")]
async fn remote_saving_process() {
    sysconf::init_logging();
    let Some(work) = env::var_os(WORK_FOLDER_VAR).map(PathBuf::from) else {
        tracing::info!("no_test_asked_for_this_process");
        return;
    };
    let relay_port = env::var(RELAY_PORT_VAR).expect("the relay port should be given");
    let folder = env::var(SERVER_FOLDER_VAR).expect("the server folder should be given");
    let password = sysconf::conf("FOLIO_TEST_SSH_PASSWORD").expect("the password is configured");
    let ssh_folder = work.join("child");
    fs::create_dir_all(&ssh_folder).expect("the folder should be made");
    let connection = make_connection(&ssh_folder, &relay_port, password);
    log_in(&connection).await;
    let source = FolderSource::open_remote(&connection, &folder)
        .await
        .expect("the folder should open");
    let documents = Documents::new(source, RecoveryStore::new(&work.join("recovery")));
    let load_number = documents
        .open(&entry("a.md"))
        .await
        .expect("the file should open")
        .load_number;
    fs::write(work.join("ready"), "").expect("the sign should be written");
    wait_for_file(&work.join("go")).await;
    let outcome = documents
        .save(&entry("a.md"), edit(TYPED_TEXT, load_number, 1))
        .await;
    tracing::error!(outcome = ?outcome, "save_should_have_waited_until_the_kill");
}

/// - Restore test "Killed while waiting": an edit whose save waits on a lost connection is killed
///   with Folio, comes back at the next start, and reaches the server after the login
/// - The copy is on this computer while the save still waits for its first answer
///
/// # Example
/// - Input: `a.md` with `\r\n` and a byte-order mark, and a second process killed during its save
/// - Output: the run logs `killed_while_waiting`
#[tokio::test(flavor = "multi_thread")]
async fn killed_while_waiting_restores_the_edit() {
    sysconf::init_logging();
    let Some((bench, relay)) = Bench::open("killed_while_waiting_restores_the_edit").await else {
        return;
    };
    bench.write("a.md", b"\xEF\xBB\xBFold text\r\n").await;
    let work = bench.temp.path();
    let process = SavingProcess(
        Command::new(env::current_exe().expect("the test program has a path"))
            .args(["--exact", "remote_saving_process"])
            .env(WORK_FOLDER_VAR, work)
            .env(RELAY_PORT_VAR, relay.port.to_string())
            .env(SERVER_FOLDER_VAR, &bench.folder)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("the second process should start"),
    );
    wait_for_file(&work.join("ready")).await;
    relay.silence.send_replace(true);
    fs::write(work.join("go"), "").expect("the sign should be written");
    let start = Instant::now();
    while bench.copy_list().is_empty() {
        assert!(
            start.elapsed() < STEP_TIME_LIMIT,
            "the edit should be in a copy while its save waits"
        );
        sleep(Duration::from_millis(5)).await;
    }
    drop(process);
    bench.reconnect(&relay).await;
    let (documents, restored) = bench.start_again().await;
    tracing::info!(
        restored_count = restored.document_list.len(),
        "killed_while_waiting"
    );
    let file_before = bench.read("a.md").await;
    let document = restored.document_list.first().map(|item| &item.document);
    let outcome = match document {
        Some(document) => {
            documents
                .save(
                    &entry("a.md"),
                    edit(&document.text, document.load_number, 1),
                )
                .await
        }
        None => Err(Error::NotOpen {
            path: "a.md".to_owned(),
        }),
    };
    let file_after = bench.read("a.md").await;
    let copy_count = bench.copy_list().len();
    bench.close().await;
    assert_eq!(
        document.map(|document| document.text.as_str()),
        Some(TYPED_TEXT),
        "the typed text should come back as an unsaved tab"
    );
    assert_eq!(
        file_before, b"\xEF\xBB\xBFold text\r\n",
        "the server should not have the edit before it is saved"
    );
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "the restored edit should be saved: {outcome:?}"
    );
    assert_eq!(
        file_after, b"\xEF\xBB\xBFtyped while the connection was gone\r\nsecond line\r\n",
        "the server should hold the typed text, byte for byte, in the format of the file"
    );
    assert_eq!(copy_count, 0, "no copy should be left");
}

/// - Restore test "Cut during a save": a connection cut at any step of a save leaves the whole old
///   or the whole new text on the server, never a part
/// - Lost answers: after the login, a save that arrived counts as Folio's own, so a newer edit is
///   saved with no question, in the same window and after a new start from the copy
///
/// # Example
/// - Input: saves of 200 KB, cut at 24 places in what is sent and in what comes back
/// - Output: the run logs `save_cut` for each, some with the old text and some with the new
#[tokio::test(flavor = "multi_thread")]
async fn cut_save_leaves_whole_text() {
    sysconf::init_logging();
    let Some((bench, relay)) = Bench::open("cut_save_leaves_whole_text").await else {
        return;
    };
    bench.write_large("a.md", 0).await;
    let (mut documents, _) = bench.start_again().await;
    let path = entry("a.md");
    let mut load_number = documents
        .open(&path)
        .await
        .expect("the file should open")
        .load_number;
    // one whole save shows how many bytes a save sends and gets
    relay.cut_after(NO_CUT, NO_CUT);
    let first = documents
        .save(&path, edit(&large_text(1), load_number, 1))
        .await;
    assert!(
        matches!(first, Ok(SaveOutcome::Saved)),
        "a save should work: {first:?}"
    );
    let (byte_count, answer_byte_count) = relay.passed_count();
    let mut present = large_text(1);
    let cut_list = (0..4)
        .map(|index| index * 1_500)
        .chain([byte_count / 3, byte_count / 2])
        .chain([6_000, 3_000, 1_500, 800, 400, 200].map(|rest| byte_count - rest))
        .map(|count| (count, NO_CUT))
        // the answer to the swap is among the last few hundred bytes that come back
        .chain((1..13).map(|index| (NO_CUT, answer_byte_count - index * 60)));
    let (mut edit_number, mut lost_answer_count, mut new_count, mut leftover_count) = (1, 0, 0, 0);
    for (round, (cut_count, cut_answer_count)) in cut_list.enumerate() {
        let (sent, newer) = (large_text(2 * round + 2), large_text(2 * round + 3));
        edit_number += 1;
        relay.cut_after(cut_count, cut_answer_count);
        let outcome = documents
            .save(&path, edit(&sent, load_number, edit_number))
            .await;
        let cut_text = format!("{cut_count}/{byte_count} {cut_answer_count}/{answer_byte_count}");
        // the operator types on while the connection is gone
        edit_number += 1;
        let while_gone = if outcome.is_err() {
            documents
                .save(&path, edit(&newer, load_number, edit_number))
                .await
        } else {
            Ok(SaveOutcome::Saved)
        };
        let copy_count = bench.copy_list().len();
        bench.reconnect(&relay).await;
        let file = bench.read("a.md").await;
        let is_new = file == sent.as_bytes();
        tracing::info!(cut_text, is_new, outcome = ?outcome, "save_cut");
        assert!(
            is_new || file == present.as_bytes(),
            "after {cut_text} the file should be whole"
        );
        assert!(
            matches!(outcome, Ok(SaveOutcome::Saved)) || is_lost(&outcome),
            "after {cut_text} the save should work or name the lost connection: {outcome:?}"
        );
        assert!(
            matches!(while_gone, Ok(SaveOutcome::Saved)) || is_lost(&while_gone),
            "after {cut_text} a save while the connection is gone should name it: {while_gone:?}"
        );
        assert!(
            outcome.is_ok() || copy_count == 1,
            "after {cut_text} the edit should wait in a copy"
        );
        lost_answer_count += i32::from(is_new && outcome.is_err());
        new_count += i32::from(is_new);
        if outcome.is_err() {
            // every second round starts again from the copy, which holds the lost answer too
            let text = if round % 2 == 1 {
                let restored;
                (documents, restored) = bench.start_again().await;
                let document = restored
                    .document_list
                    .first()
                    .map(|item| item.document.clone())
                    .expect("the edit should come back");
                load_number = document.load_number;
                document.text
            } else {
                newer
            };
            edit_number += 1;
            let outcome = documents
                .save(&path, edit(&text, load_number, edit_number))
                .await;
            assert!(
                matches!(outcome, Ok(SaveOutcome::Saved)),
                "after {cut_text} the newer edit should be saved with no question: {outcome:?}"
            );
            present = text;
        } else {
            present = sent;
        }
        let is_restarted = outcome.is_err() && round % 2 == 1;
        // A new start forgets the waiting file of a cut save, the open finding of folder_source
        let leftover = bench
            .run(
                "for f in .folio-*.tmp; do [ -e \"$f\" ] && rm -- \"$f\" && echo \"$f\"; done; true",
                &[],
            )
            .await;
        leftover_count += leftover
            .split(|&byte| byte == b'\n')
            .filter(|name| !name.is_empty())
            .count();
        let names = bench.run("ls -A", &[]).await;
        assert_eq!(
            bench.read("a.md").await,
            present.as_bytes(),
            "after {cut_text} the server should hold the last edit, byte for byte"
        );
        assert!(
            leftover.is_empty() || is_restarted,
            "after {cut_text} the same window should delete its waiting file"
        );
        assert_eq!(
            names, b"a.md\n",
            "after {cut_text} no other file should be left"
        );
        assert!(
            bench.copy_list().is_empty(),
            "after {cut_text} no copy should be left"
        );
    }
    bench.close().await;
    tracing::info!(lost_answer_count, new_count, leftover_count, "saves_cut");
    assert!(
        new_count > 0 && lost_answer_count > 0,
        "the cuts should fall on both sides of the swap, and lose some answers"
    );
}

/// - Restore test "Cut during a direct write": a write into a file with two hard links that is cut
///   halfway ends with the whole new text, in the same window and after a new start from the copy
///
/// # Example
/// - Input: `a.md` with the hard link `b.md`, cut at 6 places of a direct write
/// - Output: the run logs `direct_write_cut` for each
#[tokio::test(flavor = "multi_thread")]
async fn cut_direct_write_ends_whole() {
    sysconf::init_logging();
    let Some((bench, relay)) = Bench::open("cut_direct_write_ends_whole").await else {
        return;
    };
    bench.write_large("a.md", 0).await;
    bench.run("ln a.md b.md", &[]).await;
    let (mut documents, _) = bench.start_again().await;
    let path = entry("a.md");
    let mut load_number = documents
        .open(&path)
        .await
        .expect("the file should open")
        .load_number;
    relay.cut_after(NO_CUT, NO_CUT);
    let first = documents
        .save(&path, edit(&large_text(1), load_number, 1))
        .await;
    assert!(
        matches!(first, Ok(SaveOutcome::Saved)),
        "a direct write should work: {first:?}"
    );
    let (byte_count, answer_byte_count) = relay.passed_count();
    // the text fills the middle of what is sent, and the read back the end of what comes back
    let cut_list = [byte_count / 3, byte_count / 2, byte_count * 2 / 3]
        .map(|count| (count, NO_CUT))
        .into_iter()
        .chain(
            [
                answer_byte_count / 2,
                answer_byte_count * 3 / 4,
                answer_byte_count - 500,
            ]
            .map(|count| (NO_CUT, count)),
        );
    let mut edit_number = 1;
    let mut cut_count = 0;
    for (round, (cut, cut_answer)) in cut_list.enumerate() {
        // a shorter and a longer text in turn, so the cut leaves new text before old text
        let text = large_text(if round % 2 == 0 {
            2 + round
        } else {
            30 + round
        });
        edit_number += 1;
        relay.cut_after(cut, cut_answer);
        let outcome = documents
            .save(&path, edit(&text, load_number, edit_number))
            .await;
        bench.reconnect(&relay).await;
        let is_cut = is_lost(&outcome);
        tracing::info!(round, cut, cut_answer, outcome = ?outcome, "direct_write_cut");
        assert!(
            matches!(outcome, Ok(SaveOutcome::Saved)) || is_cut,
            "round {round}: the save should work or name the lost connection: {outcome:?}"
        );
        if is_cut {
            cut_count += 1;
            let text = if round % 2 == 1 {
                let restored;
                (documents, restored) = bench.start_again().await;
                let document = restored
                    .document_list
                    .first()
                    .map(|item| item.document.clone())
                    .expect("the edit should come back");
                load_number = document.load_number;
                document.text
            } else {
                text.clone()
            };
            edit_number += 1;
            let outcome = documents
                .save(&path, edit(&text, load_number, edit_number))
                .await;
            assert!(
                matches!(outcome, Ok(SaveOutcome::Saved)),
                "round {round}: the edit should be written again with no question: {outcome:?}"
            );
        }
        let same = bench.run("[ a.md -ef b.md ] && echo same", &[]).await;
        assert_eq!(
            bench.read("b.md").await,
            text.as_bytes(),
            "round {round}: both names should hold the whole new text, byte for byte"
        );
        assert_eq!(
            same, b"same\n",
            "round {round}: the file should be the same"
        );
        assert!(
            bench.copy_list().is_empty(),
            "round {round}: no copy should be left"
        );
    }
    bench.close().await;
    tracing::info!(cut_count, "direct_writes_cut");
    assert!(cut_count > 0, "some cuts should land inside a direct write");
}

/// - Restore test "Changed while away": a file changed on the server while the connection was gone
///   is not overwritten, and both versions can still be reached, after a new start too
///
/// # Example
/// - Input: `mine` waits, and the server's `a.md` becomes `other`
/// - Output: the run logs `changed_while_away`
#[tokio::test(flavor = "multi_thread")]
async fn changed_while_away_asks_first() {
    sysconf::init_logging();
    let Some((bench, relay)) = Bench::open("changed_while_away_asks_first").await else {
        return;
    };
    bench.write("a.md", b"old\r\n").await;
    let (documents, _) = bench.start_again().await;
    let path = entry("a.md");
    let load_number = documents
        .open(&path)
        .await
        .expect("the file should open")
        .load_number;
    relay.cut_after(0, 0);
    let while_gone = documents.save(&path, edit("mine\n", load_number, 1)).await;
    bench.write("a.md", b"other").await;
    bench.reconnect(&relay).await;
    let change = documents.check(&path).await;
    let outcome = documents.save(&path, edit("mine\n", load_number, 1)).await;
    let file_after_warning = bench.read("a.md").await;
    drop(documents);
    let (documents, restored) = bench.start_again().await;
    let document = restored
        .document_list
        .first()
        .map(|item| item.document.clone());
    let (restored_outcome, kept_outcome) = match &document {
        Some(document) => {
            let restored_edit = edit(&document.text, document.load_number, 1);
            let restored_outcome = documents.save(&path, restored_edit.clone()).await;
            let kept_outcome = documents.keep_my_version(&path, restored_edit).await;
            (restored_outcome, kept_outcome)
        }
        None => (Ok(SaveOutcome::Superseded), Ok(SaveOutcome::Superseded)),
    };
    let file_after = bench.read("a.md").await;
    bench.close().await;
    tracing::info!(change = ?change, outcome = ?outcome, "changed_while_away");
    assert!(
        is_lost(&while_gone),
        "the save should name the lost connection"
    );
    assert!(
        matches!(change, Ok(Some(OutsideChange::Changed))),
        "the check after the login should see the change: {change:?}"
    );
    assert!(
        matches!(outcome, Ok(SaveOutcome::Conflict(OutsideChange::Changed))),
        "Folio should warn first: {outcome:?}"
    );
    assert_eq!(
        file_after_warning, b"other",
        "the other version should be untouched"
    );
    assert_eq!(
        document.map(|document| document.text),
        Some("mine\n".to_owned()),
        "the operator's version should come back after a new start"
    );
    assert!(
        matches!(
            restored_outcome,
            Ok(SaveOutcome::Conflict(OutsideChange::Changed))
        ),
        "Folio should warn after a new start too: {restored_outcome:?}"
    );
    assert!(
        matches!(kept_outcome, Ok(SaveOutcome::Saved)),
        "keeping the operator's version should save it: {kept_outcome:?}"
    );
    assert_eq!(
        file_after, b"mine\r\n",
        "the server should hold the typed text, byte for byte"
    );
}

/// - Restore test "Damaged copy": a copy cut short is named with its file, and the others come back
///
/// # Example
/// - Input: edits of `a.md` and `b.md` wait, and the copy of `a.md` loses its last bytes
/// - Output: the run logs `damaged_copy_named`
#[tokio::test(flavor = "multi_thread")]
async fn damaged_copy_is_named() {
    sysconf::init_logging();
    let Some((bench, relay)) = Bench::open("damaged_copy_is_named").await else {
        return;
    };
    for name in ["a.md", "b.md"] {
        bench.write(name, b"old").await;
    }
    let (documents, _) = bench.start_again().await;
    for name in ["a.md", "b.md"] {
        documents
            .open(&entry(name))
            .await
            .expect("the file should open");
    }
    relay.cut_after(0, 0);
    for (name, load_number) in [("a.md", 1), ("b.md", 2)] {
        let outcome = documents
            .save(
                &entry(name),
                edit(&format!("typed in {name}"), load_number, 1),
            )
            .await;
        assert!(
            is_lost(&outcome),
            "the save should name the lost connection"
        );
    }
    drop(documents);
    let copy_list = bench.copy_list();
    assert_eq!(copy_list.len(), 2, "each edit should wait in a copy");
    for copy_path in &copy_list {
        let copy = fs::read(copy_path).expect("the copy should read");
        if copy.windows(13).any(|part| part == b"\"path\":\"a.md\"") {
            fs::write(copy_path, &copy[..copy.len() - 5]).expect("the copy should be written");
        }
    }
    bench.reconnect(&relay).await;
    let (documents, restored) = bench.start_again().await;
    tracing::info!(unreadable = ?restored.unreadable_list, "damaged_copy_named");
    let outcome = match restored.document_list.first() {
        Some(item) => {
            let document = &item.document;
            documents
                .save(&item.path, edit(&document.text, document.load_number, 1))
                .await
        }
        None => Ok(SaveOutcome::Superseded),
    };
    let (file_a, file_b) = (bench.read("a.md").await, bench.read("b.md").await);
    bench.close().await;
    let path_list: Vec<_> = restored
        .unreadable_list
        .iter()
        .map(|copy| copy.path.as_deref())
        .collect();
    assert_eq!(
        path_list,
        [Some("a.md")],
        "Folio should say which file it could not recover"
    );
    assert_eq!(
        restored
            .document_list
            .iter()
            .map(|item| item.path.to_string())
            .collect::<Vec<_>>(),
        ["b.md"],
        "the other edit should come back"
    );
    assert!(
        matches!(outcome, Ok(SaveOutcome::Saved)),
        "the other edit should be saved: {outcome:?}"
    );
    assert_eq!(
        file_a, b"old",
        "the file of the damaged copy should be untouched"
    );
    assert_eq!(
        file_b, b"typed in b.md",
        "the server should hold the other edit, byte for byte"
    );
}
