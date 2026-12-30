//! smoke.rs — starts the real program, checks what its pages can and cannot do, and ends it
//! - Folio's own files sit in temporary folders, so the operator's Folio is never touched
//! - A window shows on the screen for a few seconds

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::OsStr,
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, Shutdown, TcpListener, TcpStream, UdpSocket},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, channel},
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use tempfile::TempDir;

use ssh_connection::{
    HostAddress, LoginEvent, Secret, ServerCommand, SshConnection, SshFiles, SshOptions,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Long enough for a debug build on a busy computer; a start normally takes less than a second
const START_WAIT: Duration = Duration::from_secs(30);

/// Long enough for every try of the page, most of which wait for an answer that never comes
const REPORT_WAIT: Duration = Duration::from_secs(40);

/// What `page_check.js` asks for with a `preconnect` link; no computer has this address
const FAR_ADDRESS: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 1);

/// Runs in the window page and in the frame
const PAGE_CHECK: &str = include_str!("page_check.js");

/// Uses the real screens in the window page, and says when the Markdown frame has drawn
const UI_WALK: &str = include_str!("ui_walk.js");

/// Long enough for every step of the walk, the save a second after the last key included
const WALK_WAIT: Duration = Duration::from_secs(60);

/// Opens a terminal in the window page and lets the shell print much
const FLOOD_WALK: &str = include_str!("flood_walk.js");

/// Long enough for 50 MB of output in a debug build on a busy computer
const FLOOD_WAIT: Duration = Duration::from_secs(300);

/// Uses the screens of a server in the window page, around a cut connection
const SERVER_WALK: &str = include_str!("server_walk.js");

/// Uses the terminal, quick open, and Search in the window page, in a folder of this computer or of the test server
const PANELS_WALK: &str = include_str!("panels_walk.js");

/// Runs in the pages of two windows, which try to reach each other
const WINDOWS_WALK: &str = include_str!("windows_walk.js");

/// Larger than all that a load reads ahead, so the PDF cannot be whole before the page asks
const PDF_BYTE_COUNT: usize = 5_000_000;

/// The files of the panels walk: a text for quick open, a text with a match, and a Markdown page with a match
const PANELS_FILES: [(&str, &str); 3] = [
    ("plain.txt", "alpha\nbeta\ngamma\n"),
    ("src/code.txt", "one\ntwo needle\nthree\n"),
    (
        "docs/guide.md",
        "# Guide\n\nintro\nthe needle is here\nend\n",
    ),
];

/// The Markdown file of the walk: a heading, a table, code, a diagram, and a formula
const WALK_PAGE: &str = "# Walk page\n\n| Name | Size |\n|---|---|\n| a | 1 |\n\n```rust\nfn main() {}\n```\n\n```mermaid\ngraph TD\n  A[Start] --> B[Folder]\n```\n\n$$\nE = mc^2\n$$\n";

/// - The menu bar as macOS holds it, read once for each change: the shown lines of Folio and none
///   of the system, and the hidden menu of keys, whose line Toggle Full Screen AppKit doubles
const MENU_BAR_TEXT: &str = "Folio: Settings… | - | Quit Folio / File: New Window | Open Folder… | \
Connect to Server… | - | Go to File… | - | Close Tab / View: Sidebar | Terminal / Keys (hidden): Undo | \
Redo | Cut | Copy | Paste | Select All | Find | Replace | Search in Folder | Files | Go to Page | \
Zoom In | Zoom Out | Hide folio | Hide Others | Show All | Toggle Full Screen | \
Toggle Full Screen (hidden)\n";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Checks that every reading of the menu bar during a walk held the lines of Folio alone
/// - Only macOS adds lines of its own, so Ubuntu records nothing
///
/// # Arguments
/// - `record_path`: the file that the program wrote its readings to
fn check_menu_bar(record_path: &Path) {
    if cfg!(target_os = "macos") {
        let readings = fs::read_to_string(record_path).unwrap_or_default();
        tracing::info!(readings, "menu_bar_report");
        assert_eq!(
            readings, MENU_BAR_TEXT,
            "the bar should hold Folio, File, and View with their short lists, and no line of macOS"
        );
    }
}

/// - Reads which computer a page wants to reach, and gives it no connection
///
/// # Arguments
/// - `stream`: a new connection to the proxy of the test
///
/// # Returns
/// - the address in the SOCKS 5 request
///
/// # Errors
/// - the connection ended, or asked for a name instead of an address
///
/// # Example
/// - Input: a request for `192.0.2.1`
/// - Output: `192.0.2.1`
fn read_target(mut stream: TcpStream) -> io::Result<Ipv4Addr> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    let mut greeting = [0; 2];
    stream.read_exact(&mut greeting)?;
    stream.read_exact(&mut vec![0; usize::from(greeting[1])])?;
    // Version 5, no password
    stream.write_all(&[5, 0])?;
    let mut request = [0; 8];
    stream.read_exact(&mut request)?;
    match request {
        [5, 1, 0, 1, a, b, c, d] => Ok(Ipv4Addr::new(a, b, c, d)),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

/// - Starts the proxy of the test, which only notes what it is asked for
///
/// # Returns
/// - its port, and the receiver of each request
///
/// # Example
/// - Input: a page with a `preconnect` link to `192.0.2.1`
/// - Output: `Ok(192.0.2.1)` from the receiver
fn start_proxy() -> (u16, Receiver<io::Result<Ipv4Addr>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port should be free");
    let port = listener.local_addr().expect("the port is known").port();
    let (sender, target_receiver) = channel();
    thread::spawn(move || {
        for stream in listener.incoming().map_while(Result::ok) {
            let sender = sender.clone();
            thread::spawn(move || {
                // The test may have ended before the page has
                let _ = sender.send(read_target(stream));
            });
        }
    });
    (port, target_receiver)
}

/// - Writes the settings of a trial run, with its recent folders
///
/// # Arguments
/// - `home`: holds the settings folder of this run
/// - `folder_list`: the recent folders, the newest first
///
/// # Example
/// - Input: `/tmp/t1` and `/tmp/t1/site`
/// - Output: `/tmp/t1/settings/settings.json`, which Start lists as `site`
fn write_recent_folders(home: &Path, folder_list: &[&Path]) {
    fs::create_dir_all(home.join("settings")).expect("the settings folder should be made");
    let recent_folder_list: Vec<Value> = folder_list
        .iter()
        .map(|folder| json!({ "path": folder, "host": null }))
        .collect();
    let settings = json!({ "version": 1, "recent_folder_list": recent_folder_list });
    fs::write(home.join("settings/settings.json"), settings.to_string())
        .expect("the settings should be written");
}

/// - Waits until a file exists and its text passes a check
///
/// # Arguments
/// - `path`: the file
/// - `check`: what its text must hold
///
/// # Returns
/// - the last text read, which is empty when the file never came
///
/// # Example
/// - Input: `plain.txt` and a check for `typed text`
/// - Output: `typed text first line\n`, once the editor has saved
fn wait_for_text(path: &Path, check: impl Fn(&str) -> bool) -> String {
    let deadline = Instant::now() + WALK_WAIT;
    let mut text = fs::read_to_string(path).unwrap_or_default();
    while !check(&text) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(100));
        text = fs::read_to_string(path).unwrap_or_default();
    }
    text
}

/// - Waits until each of several files holds its text, all against one deadline
///
/// # Arguments
/// - `check_list`: each file with the text it must hold
///
/// # Returns
/// - the last text read of each file, in the same order; a file that never came reads empty
///
/// # Example
/// - Input: `shell_ran.txt` with `ran in`, and `plain.txt` with `QUICK`
/// - Output: `["ran in site\n", "QUICK alpha\n..."]`, once the shell and the editor have written
fn wait_for_texts(check_list: &[(PathBuf, &str)]) -> Vec<String> {
    let deadline = Instant::now() + WALK_WAIT;
    let read_all = || {
        check_list
            .iter()
            .map(|(path, _)| fs::read_to_string(path).unwrap_or_default())
            .collect::<Vec<_>>()
    };
    let mut text_list = read_all();
    while check_list
        .iter()
        .zip(&text_list)
        .any(|((_, needle), text)| !text.contains(needle))
        && Instant::now() < deadline
    {
        thread::sleep(Duration::from_millis(100));
        text_list = read_all();
    }
    text_list
}

/// A running Folio, which is killed when a test ends early
struct Program {
    child: Child,
    line_receiver: Receiver<String>,
}

impl Program {
    /// - Starts Folio on folders of its own
    ///
    /// # Arguments
    /// - `home`: holds the settings, data, and copies folders of this run
    /// - `test_variables`: process variables of this run alone, by name
    ///
    /// # Returns
    /// - the running program
    ///
    /// # Example
    /// - Input: an empty temporary folder
    /// - Output: a window with the starter page
    fn start(home: &Path, test_variables: &[(&str, &OsStr)]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_folio"));
        command
            .env("FOLIO_SETTINGS_DIR", home.join("settings"))
            .env("FOLIO_DATA_DIR", home.join("data"))
            .env("FOLIO_BROWSER_COPIES_DIR", home.join("copies"))
            .envs(test_variables.iter().copied())
            .stderr(Stdio::piped());
        let mut child = command.spawn().expect("the program should start");
        let log = child.stderr.take().expect("the log should be piped");
        let (sender, line_receiver) = channel();
        thread::spawn(move || {
            for line in BufReader::new(log).lines().map_while(Result::ok) {
                tracing::info!(line, "folio_log");
                // The test may have ended before the program has
                let _ = sender.send(line);
            }
        });
        Self {
            child,
            line_receiver,
        }
    }

    /// - Waits until the log holds an event
    ///
    /// # Arguments
    /// - `event`: the name of the event
    ///
    /// # Returns
    /// - whether it came in time
    ///
    /// # Example
    /// - Input: `window_ready`
    /// - Output: `true`, once the page has loaded
    fn wait_for(&self, event: &str) -> bool {
        let deadline = Instant::now() + START_WAIT;
        std::iter::from_fn(|| {
            let rest = deadline.saturating_duration_since(Instant::now());
            self.line_receiver.recv_timeout(rest).ok()
        })
        .any(|line| line.contains(event))
    }

    /// - Asks the program to end, the way the system does at the end of a session
    ///
    /// # Example
    /// - Input: a program whose page listens
    /// - Output: the page gets `close_requested`
    fn ask_to_end(&self) {
        let status = Command::new("/bin/kill")
            .arg(self.child.id().to_string())
            .status()
            .expect("kill should run");
        assert!(status.success(), "the program should take the signal");
    }

    /// - Waits until the program has ended by itself
    ///
    /// # Returns
    /// - its exit status, or `None` when it still runs after the wait
    ///
    /// # Example
    /// - Input: a program that was asked to end
    /// - Output: exit code 0
    fn wait_for_end(&mut self) -> Option<ExitStatus> {
        let deadline = Instant::now() + START_WAIT;
        let mut status = self.child.try_wait().expect("the program should be known");
        while status.is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
            status = self.child.try_wait().expect("the program should be known");
        }
        status
    }
}

impl Drop for Program {
    /// - Kills the program, which does nothing when it has ended
    ///
    /// # Example
    /// - Input: a failed assertion
    /// - Output: no window stays open
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// - Reads the port and the password of the test servers, or logs why the test skips itself
///
/// # Arguments
/// - `test`: the name of the test
///
/// # Returns
/// - both, or `None` when `.env` holds no test server
///
/// # Example
/// - Input: empty values in `.env`
/// - Output: `None`, after the log `test_skipped`
fn read_test_server(test: &str) -> Option<(u16, String)> {
    let port = sysconf::conf("FOLIO_TEST_SSH_PORT").ok();
    let password = sysconf::conf("FOLIO_TEST_SSH_PASSWORD").ok();
    let server = port.zip(password).map(|(port, password)| {
        let port = port
            .parse()
            .expect("the port of the test server is a number");
        (port, password.to_owned())
    });
    if server.is_none() {
        tracing::warn!(test, reason = "no_test_servers", "test_skipped");
    }
    server
}

/// - Writes SSH settings of a test, whose host `web` is a port of this computer
///
/// # Arguments
/// - `folder`: gets the settings, and the host keys that a login trusts
/// - `port`: where `web` leads
///
/// # Returns
/// - the files for a connection of the test; the program takes the same folder
///
/// # Example
/// - Input: `/tmp/t1/ssh` and `50123`
/// - Output: `/tmp/t1/ssh/config`, which logs `web` in as `folio` with a password
fn write_ssh_folder(folder: &Path, port: u16) -> SshFiles {
    fs::create_dir_all(folder).expect("the SSH folder should be made");
    let settings_path = folder.join("config");
    fs::write(
        &settings_path,
        format!(
            "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  IdentityFile none\n  \
             IdentityAgent none\n  IdentitiesOnly yes\n"
        ),
    )
    .expect("the settings should be written");
    SshFiles::for_test(&folder.join("known_hosts"), &settings_path)
        .expect("a temporary path should be plain")
}

/// - Logs the test itself in to the server, with Folio as the password helper
///
/// # Arguments
/// - `files`: the SSH settings of the test
/// - `password`: the password of the account
///
/// # Returns
/// - the open connection, and how often the password was asked
///
/// # Example
/// - Input: the settings of `write_ssh_folder` and the right password
/// - Output: a connection, and 1
async fn log_in_to_server(files: SshFiles, password: &str) -> (SshConnection, u32) {
    let connection = SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program: PathBuf::from(env!("CARGO_BIN_EXE_folio")),
            files,
        },
    );
    let mut login = connection.log_in().await.expect("the login should start");
    let mut asked_count = 0;
    loop {
        match login.next_event().await.expect("the login should go on") {
            LoginEvent::Progress(_) => {}
            LoginEvent::HostKey(question) => question.trust(),
            LoginEvent::Secret(question) => {
                asked_count += 1;
                question.answer(
                    Secret::new(password.to_owned()).expect("the password should be accepted"),
                );
            }
            LoginEvent::Connected => break,
        }
    }
    (connection, asked_count)
}

/// - Runs a command on the server, with one argument
///
/// # Arguments
/// - `connection`: the connection of the test
/// - `script`: the command, which reads the argument as `$1`
/// - `argument`: a name of the test
///
/// # Returns
/// - what the command printed
///
/// # Example
/// - Input: `cat -- "$1"` and `walk_7/plain.txt`
/// - Output: `first line\n`
async fn run_on_server(connection: &SshConnection, script: &'static str, argument: &str) -> String {
    let output = connection
        .run_command(&ServerCommand::new(script).argument(argument), 4_096)
        .await
        .expect("the command should run on the server");
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// - Waits until a file of the server holds a text
///
/// # Arguments
/// - `connection`: the connection of the test, which no relay cuts
/// - `path`: the file
/// - `needle`: what it must hold
///
/// # Returns
/// - the last text read
///
/// # Example
/// - Input: `walk_7/plain.txt` and `first edit`
/// - Output: `first edit first line\n`, once the editor has saved
async fn wait_for_server_text(connection: &SshConnection, path: &str, needle: &str) -> String {
    let deadline = Instant::now() + WALK_WAIT;
    let mut text = run_on_server(connection, "cat -- \"$1\"", path).await;
    while !text.contains(needle) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(200)).await;
        text = run_on_server(connection, "cat -- \"$1\"", path).await;
    }
    text
}

/// A way to the test server that the test can cut
struct Relay {
    port: u16,
    /// Both ends of every connection that runs
    stream_list: Arc<Mutex<Vec<TcpStream>>>,
    accepted_count: Arc<AtomicUsize>,
}

impl Relay {
    /// - Listens on a free port, and passes each connection on to the server
    ///
    /// # Arguments
    /// - `server_port`: the port of the server
    ///
    /// # Returns
    /// - the running relay
    ///
    /// # Example
    /// - Input: `2222`
    /// - Output: a relay on a port such as `50123`
    fn start(server_port: u16) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a port should be free");
        let port = listener.local_addr().expect("the port is known").port();
        let stream_list: Arc<Mutex<Vec<TcpStream>>> = Arc::default();
        let accepted_count: Arc<AtomicUsize> = Arc::default();
        let (kept_list, count) = (Arc::clone(&stream_list), Arc::clone(&accepted_count));
        thread::spawn(move || {
            for near in listener.incoming().map_while(Result::ok) {
                let far = TcpStream::connect((Ipv4Addr::LOCALHOST, server_port))
                    .expect("the test server should answer");
                count.fetch_add(1, Ordering::SeqCst);
                for (from, to) in [(&near, &far), (&far, &near)] {
                    let mut from = from.try_clone().expect("the stream should be shared");
                    let mut to = to.try_clone().expect("the stream should be shared");
                    thread::spawn(move || {
                        // A cut or a closed connection ends the copy either way
                        let _ = io::copy(&mut from, &mut to);
                        let _ = to.shutdown(Shutdown::Both);
                    });
                }
                kept_list
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .extend([near, far]);
            }
        });
        Self {
            port,
            stream_list,
            accepted_count,
        }
    }

    /// - Closes every connection that runs; a new one goes through as before
    ///
    /// # Example
    /// - Input: a relay with an open login
    /// - Output: Folio hears that the connection is lost
    fn cut(&self) {
        let mut stream_list = self
            .stream_list
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        for stream in stream_list.drain(..) {
            // The other side may have closed it already
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

//////////////////////////////////////////////////////////////////////
// DESKTOP TESTS
//////////////////////////////////////////////////////////////////////

/// - Opens a folder in the real program, tries every way out of the four viewer frames and out of the
///   worker of the PDF frame, and types a text
/// - Then asks Folio to end, and the text has to be in its file
///
/// # Example
/// - Input: a page and a frame that try to reach a listener of this test, the core, and each other
/// - Output: `page_report` with every try refused, and `note.md` with the typed text
#[test]
fn pages_stay_in_their_limits_and_close_saves() {
    sysconf::init_logging();
    if !cfg!(debug_assertions) {
        tracing::warn!(
            test = "pages_stay_in_their_limits_and_close_saves",
            reason = "release_build_takes_no_test_script",
            "test_skipped"
        );
        return;
    }
    let home = TempDir::new().expect("a temporary folder should be made");
    let folder = home
        .path()
        .canonicalize()
        .expect("the temporary folder should have a path")
        .join("site");
    fs::create_dir_all(&folder).expect("the folder should be made");
    fs::write(folder.join("note.md"), "# Note\n").expect("the note should be written");
    fs::write(folder.join("report.json"), "").expect("the report should be written");
    write_recent_folders(home.path(), &[&folder]);
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port should be free");
    let port = listener.local_addr().expect("the port is known").port();
    let packet_socket = UdpSocket::bind(("127.0.0.1", port)).expect("the port should be free");
    let script_path = home.path().join("page_check.js");
    fs::write(&script_path, PAGE_CHECK.replace("PORT", &port.to_string()))
        .expect("the script should be written");

    let (proxy_port, target_receiver) = start_proxy();
    let proxy = format!("socks5://127.0.0.1:{proxy_port}");
    let mut program = Program::start(
        home.path(),
        &[
            ("FOLIO_TEST_SCRIPT", script_path.as_os_str()),
            ("FOLIO_TEST_PROXY", OsStr::new(&proxy)),
        ],
    );
    assert!(
        program.wait_for("window_ready"),
        "the window should be ready"
    );
    let deadline = Instant::now() + REPORT_WAIT;
    let mut report_text = String::new();
    while report_text.is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
        report_text = fs::read_to_string(folder.join("report.json")).unwrap_or_default();
    }
    program.ask_to_end();
    let status = program.wait_for_end();
    let note = fs::read_to_string(folder.join("note.md")).expect("the note should be there");
    listener
        .set_nonblocking(true)
        .expect("the listener should not wait");
    packet_socket
        .set_nonblocking(true)
        .expect("the socket should not wait");
    let has_connection = listener.accept().is_ok();
    let has_packet = packet_socket.recv(&mut [0; 64]).is_ok();
    let target_list: Vec<_> = target_receiver.try_iter().collect();
    tracing::info!(
        report = %report_text,
        ?status,
        has_connection,
        has_packet,
        target_count = target_list.len(),
        "page_report"
    );

    let report: Value = serde_json::from_str(&report_text).expect("the page should report");
    let frame = &report["frame"]["data"];
    assert_eq!(report["secretLength"], 64, "the window page has its secret");
    assert_eq!(
        frame["secret"], "undefined",
        "a frame should have no secret"
    );
    assert_eq!(
        frame["parentSecret"], "refused",
        "a frame should not read the window page"
    );
    assert_eq!(
        report["frame"]["origin"], "folio-viewer://markdown",
        "a frame should have an origin of its own"
    );
    let pdf_frame = &report["pdfFrame"]["data"];
    assert_eq!(
        report["pdfFrame"]["origin"], "folio-viewer://pdf",
        "the frame of a PDF should have another origin"
    );
    assert_eq!(
        pdf_frame["sibling"], "refused",
        "one viewer should not read the page of the other"
    );
    assert_eq!(
        (&pdf_frame["secret"], &pdf_frame["parentSecret"]),
        (&json!("undefined"), &json!("refused")),
        "the frame of a PDF should have no secret and find none"
    );
    for way in ["wasm", "ownWorker"] {
        assert_eq!(
            pdf_frame[way], "refused",
            "{way} should be refused in the frame of a PDF"
        );
    }
    assert_eq!(
        (&pdf_frame["workerCount"], &pdf_frame["picture"]),
        (&json!(1), &json!("0 0 0")),
        "a worker should read the PDF, and its picture should be drawn without WebAssembly"
    );
    assert_eq!(
        report["pdfFrame"]["proof"]["origins"],
        json!(["folio-viewer://pdf", "folio-viewer://pdf"]),
        "the real PDF frame should open a file, and again with a worker that was taken over"
    );
    assert_eq!(
        report["pdfFrame"]["proof"]["counts"],
        json!([1, 0]),
        "the character map should come from Folio, and never from an address that a worker is told"
    );
    let notebook_frame = &report["notebookFrame"]["data"];
    assert_eq!(
        (
            &report["notebookFrame"]["origin"],
            &report["notebookFrame"]["proof"]["readyOrigin"]
        ),
        (
            &json!("folio-viewer://notebook"),
            &json!("folio-viewer://notebook")
        ),
        "the real notebook frame should say it is ready, with an origin of its own"
    );
    assert_eq!(
        (
            &notebook_frame["secret"],
            &notebook_frame["parentSecret"],
            &notebook_frame["sibling"]
        ),
        (&json!("undefined"), &json!("refused"), &json!("refused")),
        "the frame of a notebook should have no secret, and read no other page"
    );
    assert!(
        report["notebookFrame"]["proof"]["height"]
            .as_f64()
            .is_some_and(|height| height > 0.0),
        "the notebook frame should draw an output: {report}"
    );
    let contents_frame = &report["contentsFrame"]["data"];
    assert_eq!(
        (
            &report["contentsFrame"]["origin"],
            &report["contentsFrame"]["proof"]["count"]
        ),
        (&json!("folio-viewer://contents"), &json!(3)),
        "the contents of a notebook should count its headings, with an origin of their own"
    );
    assert_eq!(
        (
            &contents_frame["secret"],
            &contents_frame["parentSecret"],
            &contents_frame["sibling"]
        ),
        (&json!("undefined"), &json!("refused"), &json!("refused")),
        "the frame of the contents should have no secret, and read no other page"
    );
    for page in [
        &report["window"],
        frame,
        pdf_frame,
        notebook_frame,
        contents_frame,
    ] {
        for way in ["fetch", "eval", "inline", "opened"] {
            assert_eq!(page[way], "refused", "{way} should be refused in {page}");
        }
    }
    for door in ["door", "localDoor"] {
        for page in [frame, pdf_frame, notebook_frame, contents_frame] {
            assert_eq!(
                page[door], "refused",
                "{door}: a frame should not reach the core"
            );
        }
    }
    let proof = &report["frame"]["proof"];
    assert_eq!(
        proof["readyOrigin"], "folio-viewer://markdown",
        "the real Markdown frame should say it is ready, with its own origin"
    );
    assert_eq!(
        proof["bodyOrigin"], "folio-viewer://markdown",
        "the frame should answer from its own origin"
    );
    assert_eq!(
        proof["hasText"], true,
        "a text sent to the frame's origin should come back drawn"
    );
    for page in [frame, pdf_frame, notebook_frame, contents_frame] {
        assert_ne!(page["invoke"], "worked", "a frame should not call the core");
    }
    assert!(!has_connection, "no page should reach the network");
    assert!(
        !target_list.is_empty(),
        "an early connection should go to the proxy"
    );
    assert!(
        target_list
            .iter()
            .all(|target| target.as_ref().is_ok_and(|address| *address == FAR_ADDRESS)),
        "only an early connection should get as far as the proxy"
    );
    assert!(!has_packet, "no page should send a packet");
    assert_eq!(
        report["noSecret"], "not_allowed",
        "a call needs the secret of the window"
    );
    for call in ["tauriListen", "tauriClose"] {
        assert_eq!(report[call], "refused", "{call} should be refused");
    }
    assert_eq!(
        report["windowAddress"], "tauri://localhost/",
        "nothing should take the place of the window page"
    );
    assert_eq!(
        note, "# Note\ntyped text\n",
        "a closing window should save first"
    );
    assert!(
        status.is_some_and(|status| status.success()),
        "Folio should end by itself with its last window"
    );
}

/// - Uses the real screens as the operator would: opens the recent folder on Start, types into
///   a text, opens a Markdown page, and opens it in the browser
/// - Then the typed text has to be on disk before the window closes, and the browser has to get
///   a copy of the drawn page; a script in place of the browser notes the copy, so none opens
///
/// # Example
/// - Input: a folder with `plain.txt` and `page.md`, and the walk of `ui_walk.js`
/// - Output: `walk_report` with the saved text and a copy that holds the heading, the table, the
///   diagram, and the formula
#[test]
fn iteration_one_works_in_the_real_window() {
    sysconf::init_logging();
    if !cfg!(debug_assertions) {
        tracing::warn!(
            test = "iteration_one_works_in_the_real_window",
            reason = "release_build_takes_no_test_script",
            "test_skipped"
        );
        return;
    }
    let home = TempDir::new().expect("a temporary folder should be made");
    let home_path = home
        .path()
        .canonicalize()
        .expect("the temporary folder should have a path");
    let folder = home_path.join("site");
    fs::create_dir_all(&folder).expect("the folder should be made");
    fs::write(folder.join("plain.txt"), "first line\n").expect("the text should be written");
    fs::write(folder.join("page.md"), WALK_PAGE).expect("the page should be written");
    write_recent_folders(&home_path, &[&folder]);
    let script_path = home_path.join("ui_walk.js");
    fs::write(&script_path, UI_WALK).expect("the script should be written");
    let opened_path = home_path.join("opened.txt");
    let opener_path = home_path.join("opener.sh");
    fs::write(
        &opener_path,
        format!(
            "#!/bin/sh\nprintf '%s' \"$1\" > '{}'\n",
            opened_path.display()
        ),
    )
    .expect("the opener should be written");
    fs::set_permissions(&opener_path, fs::Permissions::from_mode(0o755))
        .expect("the opener should be allowed to run");

    let mut program = Program::start(
        &home_path,
        &[
            ("FOLIO_TEST_SCRIPT", script_path.as_os_str()),
            ("FOLIO_TEST_OPENER", opener_path.as_os_str()),
        ],
    );
    let is_ready = program.wait_for("window_ready");
    let saved = wait_for_text(&folder.join("plain.txt"), |text| {
        text.contains("typed text")
    });
    let opened = wait_for_text(&opened_path, |text| !text.is_empty());
    let copy = fs::read_to_string(&opened).unwrap_or_default();
    let is_copy_in_folder = Path::new(&opened).starts_with(home_path.join("copies"));
    program.ask_to_end();
    let status = program.wait_for_end();
    tracing::info!(
        is_ready,
        saved,
        opened,
        copy_length = copy.len(),
        ?status,
        "walk_report"
    );

    assert!(is_ready, "the window should be ready");
    assert!(
        saved.contains("typed text") && saved.contains("first line"),
        "the typed text should be saved in plain.txt without a save command"
    );
    assert!(
        is_copy_in_folder,
        "the browser should get a copy in the copies folder of this run"
    );
    assert!(
        copy.contains("Walk page") && copy.contains("<table"),
        "the copy should hold the drawn heading and table"
    );
    assert!(
        copy.contains("<svg") && copy.contains("class=\"katex"),
        "the copy should hold the drawn diagram and formula"
    );
    assert_eq!(
        fs::read_to_string(folder.join("page.md")).expect("the page should be there"),
        WALK_PAGE,
        "reading a page should not change it"
    );
    assert!(
        status.is_some_and(|status| status.success()),
        "the window page should answer the close, and Folio should end by itself"
    );
}

/// - A shell that prints 50 MB loses no byte, and the window goes on answering meanwhile
///
/// # Example
/// - Input: a folder, and the walk of `flood_walk.js`
/// - Output: `flood_measured` with the total time, the longest pause of the page, and the longest
///   call
#[test]
fn terminal_flood_keeps_the_window_responsive() {
    sysconf::init_logging();
    if !cfg!(debug_assertions) {
        tracing::warn!(
            test = "terminal_flood_keeps_the_window_responsive",
            reason = "release_build_takes_no_test_script",
            "test_skipped"
        );
        return;
    }
    let home = TempDir::new().expect("a temporary folder should be made");
    let home_path = home
        .path()
        .canonicalize()
        .expect("the temporary folder should have a path");
    let folder = home_path.join("site");
    fs::create_dir_all(&folder).expect("the folder should be made");
    fs::write(folder.join("note.md"), "a note\n").expect("the note should be written");
    fs::write(folder.join("report.json"), "").expect("the report should be written");
    write_recent_folders(&home_path, &[&folder]);
    let script_path = home_path.join("flood_walk.js");
    fs::write(&script_path, FLOOD_WALK).expect("the script should be written");

    // The shell reads no file of the operator, since its home is the temporary folder
    let mut program = Program::start(
        &home_path,
        &[
            ("FOLIO_TEST_SCRIPT", script_path.as_os_str()),
            ("HOME", home_path.as_os_str()),
            ("SHELL", OsStr::new("/bin/sh")),
        ],
    );
    let is_ready = program.wait_for("window_ready");
    let deadline = Instant::now() + FLOOD_WAIT;
    let report_path = folder.join("report.json");
    let mut text = String::new();
    while !text.contains("letter_count") && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(100));
        text = fs::read_to_string(&report_path).unwrap_or_default();
    }
    let report: Value = serde_json::from_str(&text).unwrap_or_default();
    program.ask_to_end();
    let status = program.wait_for_end();
    tracing::info!(is_ready, report = %report, ?status, "flood_measured");

    assert!(is_ready, "the window should be ready");
    assert_eq!(report["letter_count"], 50_000_000, "every letter arrives");
    assert_eq!(report["is_in_order"], true, "the messages arrive in order");
    assert_eq!(
        report["end"],
        json!({ "kind": "exited", "exit_code": 0 }),
        "the shell ends after its output"
    );
    assert!(
        report["call_count"].as_u64().is_some_and(|count| count > 0),
        "a call is answered while the shell prints"
    );
}

/// - Two windows of the real program each have a folder, a secret, and a PDF number of their own
/// - The second window cannot use what the first one has, its change of the font size reaches the
///   first, and the first one works on after the second has closed
///
/// # Example
/// - Input: the folders `site` and `private`, and the walk of `windows_walk.js`
/// - Output: `windows_walk_report` with both reports, each in the folder of its window
#[test]
fn windows_work_side_by_side() {
    sysconf::init_logging();
    if !cfg!(debug_assertions) {
        tracing::warn!(
            test = "windows_work_side_by_side",
            reason = "release_build_takes_no_test_script",
            "test_skipped"
        );
        return;
    }
    let home = TempDir::new().expect("a temporary folder should be made");
    let home_path = home
        .path()
        .canonicalize()
        .expect("the temporary folder should have a path");
    let (site, private) = (home_path.join("site"), home_path.join("private"));
    for folder in [&site, &private] {
        fs::create_dir_all(folder).expect("the folder should be made");
        fs::write(folder.join("report.json"), "").expect("the report should be written");
    }
    let mut pdf = b"%PDF-1.7\n".to_vec();
    pdf.resize(PDF_BYTE_COUNT, b' ');
    fs::write(site.join("paper.pdf"), pdf).expect("the PDF should be written");
    write_recent_folders(&home_path, &[&site, &private]);
    let script_path = home_path.join("windows_walk.js");
    fs::write(&script_path, WINDOWS_WALK).expect("the script should be written");

    let mut program = Program::start(
        &home_path,
        &[("FOLIO_TEST_SCRIPT", script_path.as_os_str())],
    );
    let is_second_closed = program.wait_for("window_closed");
    let [first, second] = wait_for_texts(&[
        (site.join("report.json"), "font_size"),
        (private.join("report.json"), "otherPdf"),
    ])
    .try_into()
    .expect("two files were read");
    let is_going_on = program
        .child
        .try_wait()
        .expect("the program should be known")
        .is_none();
    program.ask_to_end();
    let status = program.wait_for_end();
    tracing::info!(first, second, ?status, "windows_walk_report");

    let first: Value = serde_json::from_str(&first).expect("the first window should report");
    let second: Value = serde_json::from_str(&second).expect("the second window should report");
    assert_eq!(
        second["first_screen"], "connect",
        "the new window should start with the steps to a server"
    );
    assert_eq!(second["folder"], Value::Null, "it should have no folder");
    assert_eq!(
        (&first["folder_number"], &first["pdf_number"]),
        (&json!(1), &json!(1)),
        "the second window should have tried the numbers of the first"
    );
    assert_eq!(
        (&second["otherFolder"], &second["otherPdf"]),
        (&json!("folder_not_open"), &json!("pdf_gone")),
        "the second window should reach neither the folder nor the PDF of the first"
    );
    assert_eq!(second["folder_number"], 2, "it should have its own folder");
    assert_eq!(
        first["font_size"], 17,
        "a change of the font size should reach the other window"
    );
    assert!(is_second_closed, "the second window should close");
    assert!(is_going_on, "Folio should go on with the first window");
    assert_eq!(
        (&first["byte_count"], &first["read_byte_count"]),
        (&json!(PDF_BYTE_COUNT), &json!(PDF_BYTE_COUNT)),
        "the first window should load its PDF to the end after the second has closed"
    );
    assert!(
        status.is_some_and(|status| status.success()),
        "Folio should end by itself with its last window"
    );
}

/// - Starts Folio twice on the same folders, and measures the first start
///
/// # Example
/// - Input: two starts
/// - Output: `window_measured` with the time to a ready window, one Folio with two windows, and no
///   window left
#[test]
fn second_start_opens_a_window() {
    sysconf::init_logging();
    let home = TempDir::new().expect("a temporary folder should be made");
    let start = Instant::now();
    let mut first = Program::start(home.path(), &[]);
    let is_ready = first.wait_for("window_ready");
    tracing::info!(
        is_ready,
        elapsed_ms = start.elapsed().as_millis(),
        "window_measured"
    );
    let mut second = Program::start(home.path(), &[]);
    let second_status = second.wait_for_end();
    let has_second_window = first.wait_for("window=\"window-2\"");
    let is_first_running = first
        .child
        .try_wait()
        .expect("the program should be known")
        .is_none();
    first.ask_to_end();
    let first_status = first.wait_for_end();

    assert!(is_ready, "the window should be ready");
    assert!(
        second_status.is_some_and(|status| status.success()),
        "the second start should end by itself"
    );
    assert!(has_second_window, "the first Folio should open a window");
    assert!(is_first_running, "the first Folio should go on");
    assert!(
        first_status.is_some_and(|status| status.success()),
        "both windows should close at once, since neither has an edit"
    );
}

/// - The real program, started by the real SSH program as its password helper, hands the typed
///   password over, and the login to the test server opens
/// - No window opens, because the helper answers one question and ends
///
/// # Example
/// - Input: the test server and its password, with `folio` as the password helper
/// - Output: the run logs `helper_login_used` with `whoami=folio`
#[tokio::test(flavor = "multi_thread")]
async fn real_program_is_the_password_helper() {
    sysconf::init_logging();
    let Some((port, password)) = read_test_server("real_program_is_the_password_helper") else {
        return;
    };
    let folder = TempDir::new().expect("a temporary folder should be made");
    let files = write_ssh_folder(folder.path(), port);
    let (connection, asked_count) = log_in_to_server(files, &password).await;
    let output = connection
        .run_command(&ServerCommand::new("whoami"), 1_024)
        .await;
    connection.close().await;
    let whoami = String::from_utf8_lossy(&output.expect("the command should run").stdout)
        .trim()
        .to_owned();
    tracing::info!(asked_count, whoami = %whoami, "helper_login_used");
    assert_eq!(
        asked_count, 1,
        "the password is asked once, through the helper"
    );
    assert_eq!(whoami, "folio", "the login of the account is open");
}

/// - Uses the real screens with the test server: connects, trusts the host key, logs in, opens a
///   folder, types into a file, loses the connection, types again, and reconnects
/// - Each edit has to reach the file on the server with no save command, the second one only
///   after the new login, which the walk asks for once the status bar says the file waits
///
/// # Example
/// - Input: the test server, a relay to it that the test cuts, and the walk of `server_walk.js`
/// - Output: `server_walk_report` with both edits in the file of the server
#[tokio::test(flavor = "multi_thread")]
async fn iteration_two_works_with_the_test_server() {
    sysconf::init_logging();
    if !cfg!(debug_assertions) {
        tracing::warn!(
            test = "iteration_two_works_with_the_test_server",
            reason = "release_build_takes_no_test_script",
            "test_skipped"
        );
        return;
    }
    let Some((port, password)) = read_test_server("iteration_two_works_with_the_test_server")
    else {
        return;
    };
    let home = TempDir::new().expect("a temporary folder should be made");
    let beside_files = write_ssh_folder(&home.path().join("beside"), port);
    let (beside, _) = log_in_to_server(beside_files, &password).await;
    let folder_name = format!("walk_{}", std::process::id());
    let file_path = format!("{folder_name}/plain.txt");
    run_on_server(
        &beside,
        "mkdir -- \"$1\" && printf 'first line\\n' > \"$1/plain.txt\"",
        &folder_name,
    )
    .await;
    let relay = Relay::start(port);
    let ssh_folder = home.path().join("ssh");
    write_ssh_folder(&ssh_folder, relay.port);
    let script_path = home.path().join("server_walk.js");
    let script = SERVER_WALK
        .replace("__PASSWORD__", &json!(password).to_string())
        .replace("__FOLDER__", &json!(folder_name).to_string());
    fs::write(&script_path, script).expect("the script should be written");

    let mut program = Program::start(
        home.path(),
        &[
            ("FOLIO_TEST_SCRIPT", script_path.as_os_str()),
            ("FOLIO_TEST_SSH_FOLDER", ssh_folder.as_os_str()),
        ],
    );
    let is_ready = program.wait_for("window_ready");
    let first = wait_for_server_text(&beside, &file_path, "first edit").await;
    relay.cut();
    let second = wait_for_server_text(&beside, &file_path, "second edit").await;
    let connection_count = relay.accepted_count.load(Ordering::SeqCst);
    program.ask_to_end();
    let status = program.wait_for_end();
    run_on_server(&beside, "rm -rf -- \"$1\"", &folder_name).await;
    beside.close().await;
    tracing::info!(
        is_ready,
        first,
        second,
        connection_count,
        ?status,
        "server_walk_report"
    );

    assert!(is_ready, "the window should be ready");
    assert!(
        first.contains("first edit") && first.contains("first line"),
        "the first edit should be saved on the server without a save command"
    );
    assert!(
        second.contains("first edit") && second.contains("second edit"),
        "the edit typed while the connection was cut should be saved after the new login"
    );
    assert!(connection_count >= 2, "Folio should have logged in again");
    assert!(
        status.is_some_and(|status| status.success()),
        "Folio should end by itself with its last window"
    );
}

/// - Uses the terminal, quick open, and Search of the real window on a folder of this computer
/// - A command typed in the terminal has to run in the folder, a name typed in quick open has to open its
///   file, and a click on each result has to open its file with the cursor at the found line
///
/// # Example
/// - Input: a folder with three files, and the walk of `panels_walk.js`
/// - Output: `panels_walk_report` with `shell_ran.txt` made by the shell, and a word typed at the start of
///   the opened line in each of the three files
#[test]
fn iteration_three_works_in_the_real_window() {
    sysconf::init_logging();
    if !cfg!(debug_assertions) {
        tracing::warn!(
            test = "iteration_three_works_in_the_real_window",
            reason = "release_build_takes_no_test_script",
            "test_skipped"
        );
        return;
    }
    let home = TempDir::new().expect("a temporary folder should be made");
    let home_path = home
        .path()
        .canonicalize()
        .expect("the temporary folder should have a path");
    let folder = home_path.join("site");
    for (name, text) in PANELS_FILES {
        let path = folder.join(name);
        fs::create_dir_all(path.parent().expect("a file has a folder"))
            .expect("the folder should be made");
        fs::write(path, text).expect("the file should be written");
    }
    write_recent_folders(&home_path, &[&folder]);
    let script_path = home_path.join("panels_walk.js");
    let script = PANELS_WALK
        .replace("__PASSWORD__", "null")
        .replace("__FOLDER__", "null");
    fs::write(&script_path, script).expect("the script should be written");

    // The walk moves the focus between the terminal, the text fields, and the editor
    let menu_bar_path = home_path.join("menu_bar.txt");
    // The shell reads no file of the operator, since its home is the temporary folder
    let mut program = Program::start(
        &home_path,
        &[
            ("FOLIO_TEST_SCRIPT", script_path.as_os_str()),
            ("HOME", home_path.as_os_str()),
            ("SHELL", OsStr::new("/bin/sh")),
            ("FOLIO_TEST_MENU_BAR", menu_bar_path.as_os_str()),
        ],
    );
    let is_ready = program.wait_for("window_ready");
    let [shell, plain, code, guide] = wait_for_texts(&[
        (folder.join("shell_ran.txt"), "ran in"),
        (folder.join("plain.txt"), "QUICK"),
        (folder.join("src/code.txt"), "FOUND"),
        (folder.join("docs/guide.md"), "HERE"),
    ])
    .try_into()
    .expect("four files were read");
    program.ask_to_end();
    let status = program.wait_for_end();
    check_menu_bar(&menu_bar_path);
    tracing::info!(
        is_ready,
        shell,
        plain,
        code,
        guide,
        ?status,
        "panels_walk_report"
    );

    assert!(is_ready, "the window should be ready");
    assert_eq!(
        shell, "ran in site\n",
        "the command typed in the terminal should run in the open folder"
    );
    assert_eq!(
        plain, "QUICK alpha\nbeta\ngamma\n",
        "the file opened by its name should take the typed word"
    );
    assert_eq!(
        code, "one\nFOUND two needle\nthree\n",
        "the typed word should land at the start of the found line"
    );
    assert_eq!(
        guide, "# Guide\n\nintro\nHERE the needle is here\nend\n",
        "a found line of a Markdown file should open in Source mode with the cursor at its start"
    );
    assert!(
        status.is_some_and(|status| status.success()),
        "Folio should end by itself, with its shell"
    );
}

/// - Uses the terminal, quick open, and Search of the real window on a folder of the test server
/// - The shell is the remote shell of the login that the window made, and the search runs on the server
///
/// # Example
/// - Input: the test server, a folder with three files, and the walk of `panels_walk.js`
/// - Output: `server_panels_report` with `shell_ran.txt` made on the server by the shell, and a word
///   typed at the start of the opened line in each of the three files
#[tokio::test(flavor = "multi_thread")]
async fn iteration_three_works_with_the_test_server() {
    sysconf::init_logging();
    if !cfg!(debug_assertions) {
        tracing::warn!(
            test = "iteration_three_works_with_the_test_server",
            reason = "release_build_takes_no_test_script",
            "test_skipped"
        );
        return;
    }
    let Some((port, password)) = read_test_server("iteration_three_works_with_the_test_server")
    else {
        return;
    };
    let home = TempDir::new().expect("a temporary folder should be made");
    let beside_files = write_ssh_folder(&home.path().join("beside"), port);
    let (beside, _) = log_in_to_server(beside_files, &password).await;
    // Its own name, since the other server test runs in this process at the same time
    let folder_name = format!("panels_{}", std::process::id());
    run_on_server(
        &beside,
        "mkdir -p -- \"$1/src\" \"$1/docs\" && printf 'alpha\\nbeta\\ngamma\\n' > \"$1/plain.txt\" && \
         printf 'one\\ntwo needle\\nthree\\n' > \"$1/src/code.txt\" && \
         printf '# Guide\\n\\nintro\\nthe needle is here\\nend\\n' > \"$1/docs/guide.md\"",
        &folder_name,
    )
    .await;
    let ssh_folder = home.path().join("ssh");
    write_ssh_folder(&ssh_folder, port);
    let script_path = home.path().join("panels_walk.js");
    let script = PANELS_WALK
        .replace("__PASSWORD__", &json!(password).to_string())
        .replace("__FOLDER__", &json!(folder_name).to_string());
    fs::write(&script_path, script).expect("the script should be written");

    let mut program = Program::start(
        home.path(),
        &[
            ("FOLIO_TEST_SCRIPT", script_path.as_os_str()),
            ("FOLIO_TEST_SSH_FOLDER", ssh_folder.as_os_str()),
        ],
    );
    let is_ready = program.wait_for("window_ready");
    let shell_path = format!("{folder_name}/shell_ran.txt");
    let plain_path = format!("{folder_name}/plain.txt");
    let code_path = format!("{folder_name}/src/code.txt");
    let guide_path = format!("{folder_name}/docs/guide.md");
    let (shell, plain, code, guide) = tokio::join!(
        wait_for_server_text(&beside, &shell_path, "ran in"),
        wait_for_server_text(&beside, &plain_path, "QUICK"),
        wait_for_server_text(&beside, &code_path, "FOUND"),
        wait_for_server_text(&beside, &guide_path, "HERE"),
    );
    program.ask_to_end();
    let status = program.wait_for_end();
    run_on_server(&beside, "rm -rf -- \"$1\"", &folder_name).await;
    beside.close().await;
    tracing::info!(
        is_ready,
        shell,
        plain,
        code,
        guide,
        ?status,
        "server_panels_report"
    );

    assert!(is_ready, "the window should be ready");
    assert_eq!(
        shell,
        format!("ran in {folder_name}\n"),
        "the command typed in the terminal should run on the server, in the open folder"
    );
    assert_eq!(
        plain, "QUICK alpha\nbeta\ngamma\n",
        "the file opened by its name should take the typed word"
    );
    assert_eq!(
        code, "one\nFOUND two needle\nthree\n",
        "the search on the server should open the found line"
    );
    assert_eq!(
        guide, "# Guide\n\nintro\nHERE the needle is here\nend\n",
        "a found line of a Markdown file should open in Source mode with the cursor at its start"
    );
    assert!(
        status.is_some_and(|status| status.success()),
        "Folio should end by itself with its last window"
    );
}
