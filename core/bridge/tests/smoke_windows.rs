//! smoke_windows.rs — opens several windows, and tries to reach one from another
//! - Every window uses the same channel numbers, as the pages of real windows do
//! - PDF files load here too, since their loads belong to a window

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    cell::RefCell,
    collections::VecDeque,
    fs::{self, File, Permissions},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        mpsc::{Receiver, channel},
    },
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tauri::{
    App, WebviewWindow, WebviewWindowBuilder,
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets},
    webview::InvokeRequest,
};
use tempfile::TempDir;
use tokio::sync::oneshot;

use bridge::{Bridge, BridgeParts, FirstView, LocalShell, WindowHost};
use browser_copies::{BrowserCopies, HomeRule, Opener};
use documents::RecoveryStore;
use settings::SettingsStore;
use ssh_connection::{SshFiles, SshOptions};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Long enough for a slow machine; a message normally takes a tenth of a second
const MESSAGE_WAIT: Duration = Duration::from_secs(20);

/// The channel of the notices of every test page
const NOTICE_CHANNEL: u32 = 12;

/// The channel of the terminal of every test page
const TERMINAL_CHANNEL: u32 = 20;

/// The channel of the PDF of every test page
const PDF_CHANNEL: u32 = 21;

/// The channel of the search of every test page
const SEARCH_CHANNEL: u32 = 22;

/// Larger than all that a load reads ahead, so a load that nobody reads cannot have ended
const PDF_BYTE_COUNT: usize = 5_000_000;

/// The size of a piece, which `core/folder_source` sets
const PIECE_BYTE_COUNT: usize = 256 * 1024;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// What the program was asked to do, and what the test operator does
#[derive(Default)]
struct Desk {
    /// The folder the operator picks next, or nothing when they cancel
    choice: Mutex<Option<PathBuf>>,
    /// The windows that the test still has to open
    view_list: Mutex<Vec<FirstView>>,
    /// Whether the program cannot open a window
    is_full: Mutex<bool>,
    title_list: Mutex<Vec<(String, String)>>,
}

/// The program, as far as the bridge sees it
struct TestHost(Arc<Desk>);

impl WindowHost for TestHost {
    fn pick_folder(&self, _: &str, answer: oneshot::Sender<Option<PathBuf>>) {
        let choice = self.0.choice.lock().expect("the lock should be whole");
        answer.send(choice.clone()).expect("the bridge should wait");
    }

    fn open_window(&self, first_view: FirstView, answer: oneshot::Sender<()>) {
        if !*self.0.is_full.lock().expect("the lock should be whole") {
            let mut view_list = self.0.view_list.lock().expect("the lock should be whole");
            view_list.push(first_view);
            answer.send(()).expect("the bridge should wait");
        }
    }

    fn set_title(&self, window_label: &str, title: &str) {
        let mut title_list = self.0.title_list.lock().expect("the lock should be whole");
        title_list.push((window_label.to_owned(), title.to_owned()));
    }

    fn close_window(&self, _: &str) {}
}

/// One window with the secret of its page
struct Page {
    webview: WebviewWindow<MockRuntime>,
    secret: String,
}

impl Page {
    /// - Sends one call with any headers and any body
    ///
    /// # Arguments
    /// - `name`: the call
    /// - `header_list`: the headers
    /// - `body`: the body as Tauri gets it
    ///
    /// # Returns
    /// - the answer and its payload, or the error as the page reads it
    ///
    /// # Example
    /// - Input: `load_window` with no header
    /// - Output: `Err({"kind":"not_allowed"})`
    fn send(
        &self,
        name: &str,
        header_list: &[(&'static str, &str)],
        body: InvokeBody,
    ) -> Result<(Value, Vec<u8>), Value> {
        let request = InvokeRequest {
            cmd: name.to_owned(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().expect("the address is valid"),
            body,
            headers: header_list
                .iter()
                .map(|(name, value)| {
                    let name = name.parse().expect("the header name is valid");
                    (name, value.parse().expect("the header value is valid"))
                })
                .collect(),
            invoke_key: INVOKE_KEY.to_owned(),
        };
        get_ipc_response(&self.webview, request).map(|answer| match answer {
            InvokeResponseBody::Raw(packet) => split_packet(&packet),
            InvokeResponseBody::Json(text) => panic!("the answer should be raw, not {text}"),
        })
    }

    /// - Sends one call the way the page does
    ///
    /// # Arguments
    /// - `name`: the call
    /// - `args`: its arguments
    /// - `payload`: what follows them
    ///
    /// # Returns
    /// - the answer and its payload, or the named error
    ///
    /// # Example
    /// - Input: `open_file` for `a.md`
    /// - Output: the head of the document, and its text
    fn call(&self, name: &str, args: Value, payload: &[u8]) -> Result<(Value, Vec<u8>), Value> {
        let header_list = [("Folio-Secret", self.secret.as_str())];
        self.send(name, &header_list, join_packet(&args, payload).into())
    }

    /// - Sends a call that must fail
    ///
    /// # Arguments
    /// - `name`: the call
    /// - `args`: its arguments
    ///
    /// # Returns
    /// - the `kind` of the error
    ///
    /// # Example
    /// - Input: `open_file` for `../a.md`
    /// - Output: `bad_path`
    fn refusal(&self, name: &str, args: Value) -> String {
        let err = self
            .call(name, args, b"")
            .expect_err("the call should fail");
        err["kind"]
            .as_str()
            .expect("an error has a kind")
            .to_owned()
    }

    /// - Opens a stream on a channel of the test's choice
    ///
    /// # Arguments
    /// - `name`: the stream
    /// - `args`: its arguments
    /// - `channel`: the number of its channel
    ///
    /// # Returns
    /// - nothing, or the named error
    ///
    /// # Example
    /// - Input: `open_terminal` on channel 20
    /// - Output: the messages of the shell arrive on channel 20
    fn stream(&self, name: &str, args: Value, channel: u32) -> Result<(), Value> {
        let channel_text = format!("__CHANNEL__:{channel}");
        let header_list = [
            ("Folio-Secret", self.secret.as_str()),
            ("Folio-Channel", channel_text.as_str()),
        ];
        self.send(name, &header_list, join_packet(&args, b"").into())
            .map(|_| ())
    }
}

/// A message to a page: its window, its channel, and what it says
type PageMessage = (String, u32, Value);

/// A program with real stores in a temporary folder, whose shells are a plain bash
struct Bench {
    app: App<MockRuntime>,
    bridge: Bridge,
    desk: Arc<Desk>,
    message_receiver: Receiver<PageMessage>,
    /// Messages that arrived before the test asked for them
    message_stash: RefCell<VecDeque<PageMessage>>,
    root: PathBuf,
    _temp: TempDir,
}

impl Bench {
    /// - Starts a program with no window
    /// - What the web browser would show goes to a script that notes it in `opened.txt`
    ///
    /// # Returns
    /// - the program
    ///
    /// # Example
    /// - Input: `Bench::new()`
    /// - Output: a program whose files all sit in one temporary folder
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("a temporary folder should be made");
        let root = fs::canonicalize(temp.path()).expect("the folder should be there");
        let script_path = root.join("opener.sh");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$1\" >> '{}'\n",
            root.join("opened.txt").display()
        );
        fs::write(&script_path, script).expect("the script should be written");
        fs::set_permissions(&script_path, Permissions::from_mode(0o700))
            .expect("the script should become a program");
        let opener = Opener::new(script_path);
        let desk = Arc::new(Desk::default());
        let bridge = Bridge::new(BridgeParts {
            settings: SettingsStore::new(&root.join("settings")),
            recovery: RecoveryStore::new(&root.join("recovery")),
            browser_copies: BrowserCopies::new(&root.join("copies"), opener.clone())
                .with_home_rule(HomeRule::Anywhere),
            opener,
            ssh: SshOptions {
                helper_program: PathBuf::from(env!("CARGO_BIN_EXE_bridge_password_helper")),
                files: SshFiles::for_test(&root.join("known_hosts"), &root.join("ssh_config"))
                    .expect("a temporary path should be plain"),
            },
            // No test reads or writes a shell file of the operator
            local_shell: LocalShell::Program {
                program: PathBuf::from("/bin/bash"),
                argument_list: vec!["--norc".to_owned(), "--noprofile".to_owned()],
                environment_list: vec![
                    ("HOME".to_owned(), root.display().to_string()),
                    ("HISTFILE".to_owned(), "/dev/null".to_owned()),
                ],
            },
            trash_folder: Some(root.join("trash")),
            bytecode_folder: root.join("bytecode"),
            host: Box::new(TestHost(Arc::clone(&desk))),
        });
        let (message_sender, message_receiver) = channel();
        let app = mock_builder()
            .invoke_handler(bridge.invoke_handler())
            .channel_interceptor(move |webview, callback, _, message| {
                let InvokeResponseBody::Json(text) = message else {
                    panic!("a message should be JSON");
                };
                let value = serde_json::from_str(text).expect("a message should be JSON");
                message_sender
                    .send((webview.label().to_owned(), callback.0, value))
                    .is_ok()
            })
            .build(mock_context(noop_assets()))
            .expect("the test program should start");
        Self {
            app,
            bridge,
            desk,
            message_receiver,
            message_stash: RefCell::default(),
            root,
            _temp: temp,
        }
    }

    /// - Opens a window, and starts its page
    ///
    /// # Arguments
    /// - `label`: the name of the window
    /// - `first_view`: what it shows first
    ///
    /// # Returns
    /// - the page of the window, and what `load_window` told it
    ///
    /// # Example
    /// - Input: `one` and `FirstView::Start`
    /// - Output: a page whose notices arrive on channel 12
    fn open_window(&self, label: &str, first_view: FirstView) -> (Page, Value) {
        let script = self
            .bridge
            .add_window(label, first_view)
            .expect("the window should get a secret")
            .page_script();
        let secret = script
            .split('"')
            .find(|part| part.len() == 64)
            .expect("the script should hold the secret");
        let page = Page {
            webview: WebviewWindowBuilder::new(&self.app, label, Default::default())
                .build()
                .expect("the test window should open"),
            secret: secret.to_owned(),
        };
        let (start, _) = page
            .call("load_window", Value::Null, b"")
            .expect("the page should start");
        page.stream("notices", Value::Null, NOTICE_CHANNEL)
            .expect("the page should listen");
        (page, start)
    }

    /// - Makes a folder with `a.md` and `paper.pdf`, which the operator picks next
    ///
    /// # Arguments
    /// - `name`: the name of the folder
    ///
    /// # Returns
    /// - the path of the folder
    ///
    /// # Example
    /// - Input: `site`
    /// - Output: a folder whose `a.md` holds `text of site`
    fn make_folder(&self, name: &str) -> PathBuf {
        let folder = self.root.join(name);
        fs::create_dir_all(&folder).expect("the folder should be made");
        fs::write(folder.join("a.md"), format!("text of {name}")).expect("a file is written");
        fs::write(folder.join("paper.pdf"), pdf_content()).expect("a PDF is written");
        *self.desk.choice.lock().expect("the lock is whole") = Some(folder.clone());
        folder
    }

    /// - Lets the operator pick a new folder in a window
    ///
    /// # Arguments
    /// - `page`: the page that shows the dialog
    /// - `name`: the name of the folder
    ///
    /// # Returns
    /// - the path of the folder, and its number
    ///
    /// # Example
    /// - Input: `site`
    /// - Output: the folder `site`, open in the window
    fn open_folder(&self, page: &Page, name: &str) -> (PathBuf, Value) {
        let folder = self.make_folder(name);
        let (opened, _) = page
            .call("pick_folder", Value::Null, b"")
            .expect("the picked folder should open");
        (folder, opened["folder_number"].clone())
    }

    /// - Waits for the next message of some kind to one window; the others wait their turn
    ///
    /// # Arguments
    /// - `label`: the window
    /// - `channel`: the channel
    /// - `kind`: the kind
    ///
    /// # Returns
    /// - the message
    ///
    /// # Example
    /// - Input: the window `one`, channel 21, and `started`
    /// - Output: `{"kind":"started","pdf_number":1,"byte_count":5000000}`
    fn wait_for(&self, label: &str, channel: u32, kind: &str) -> Value {
        let is_wanted = |message: &PageMessage| {
            message.0 == label && message.1 == channel && message.2["kind"] == kind
        };
        let mut stash = self.message_stash.borrow_mut();
        let place = stash.iter().position(is_wanted);
        let deadline = Instant::now() + MESSAGE_WAIT;
        match place.and_then(|place| stash.remove(place)) {
            Some((_, _, message)) => message,
            None => loop {
                let rest = deadline.saturating_duration_since(Instant::now());
                let message = self
                    .message_receiver
                    .recv_timeout(rest)
                    .unwrap_or_else(|_| panic!("{kind} should reach {label} on {channel}"));
                if is_wanted(&message) {
                    break message.2;
                }
                stash.push_back(message);
            },
        }
    }

    /// - Starts a terminal and the load of `paper.pdf` in a window
    ///
    /// # Arguments
    /// - `page`: the page
    /// - `folder_number`: its folder
    ///
    /// # Returns
    /// - the number of the terminal, and the number of the PDF
    ///
    /// # Example
    /// - Input: the first window
    /// - Output: `1` and `1`
    fn start_work(&self, page: &Page, folder_number: &Value) -> (Value, Value) {
        let args = json!({ "folder_number": folder_number, "row_count": 24, "column_count": 200 });
        page.stream("open_terminal", args, TERMINAL_CHANNEL)
            .expect("the terminal should open");
        let args = json!({ "folder_number": folder_number, "path": "paper.pdf" });
        page.stream("load_pdf", args, PDF_CHANNEL)
            .expect("the PDF should open");
        let label = page.webview.label();
        let terminal = self.wait_for(label, TERMINAL_CHANNEL, "started");
        let pdf = self.wait_for(label, PDF_CHANNEL, "started");
        assert_eq!(pdf["byte_count"], PDF_BYTE_COUNT, "the size comes first");
        (
            terminal["terminal_number"].clone(),
            pdf["pdf_number"].clone(),
        )
    }

    /// - Types into the shell of a window, and reads until the answer is there
    ///
    /// # Arguments
    /// - `page`: the page
    /// - `terminal_number`: its shell
    ///
    /// # Example
    /// - Input: a shell that runs
    /// - Output: returns once `alive-2` has arrived
    fn check_shell(&self, page: &Page, terminal_number: &Value) {
        let args = json!({ "terminal_number": terminal_number });
        page.call("send_terminal_keys", args, b"echo alive-$((1+1))\r")
            .expect("the shell should take the keys");
        let mut text = String::new();
        while !text.contains("alive-2") {
            let message = self.wait_for(page.webview.label(), TERMINAL_CHANNEL, "output");
            let data = message["data"].as_str().expect("output holds data");
            let bytes = STANDARD.decode(data).expect("the data is base64");
            text.push_str(&String::from_utf8_lossy(&bytes));
            let args = json!({ "terminal_number": terminal_number, "message_count": 1 });
            page.call("confirm_terminal_output", args, b"")
                .expect("the output should be confirmed");
        }
    }
}

/// - Makes the bytes of the test PDF, which differ from piece to piece
///
/// # Returns
/// - the head of a PDF, and then numbers that count up
///
/// # Example
/// - Input: `pdf_content()`
/// - Output: 5,000,000 bytes that start with `%PDF-1.7`
fn pdf_content() -> Vec<u8> {
    let count_iter = (0_u32..).flat_map(u32::to_le_bytes);
    b"%PDF-1.7\n"
        .iter()
        .copied()
        .chain(count_iter)
        .take(PDF_BYTE_COUNT)
        .collect()
}

/// - Reads a PDF until the core says that it is whole
///
/// # Arguments
/// - `page`: the page that loads it
/// - `pdf_number`: the load
///
/// # Returns
/// - every byte that was still to come
///
/// # Example
/// - Input: a load that just started
/// - Output: the bytes of the file
fn read_whole_pdf(page: &Page, pdf_number: &Value) -> Vec<u8> {
    let mut content = Vec::new();
    loop {
        let (chunk, bytes) = page
            .call("read_pdf_chunk", json!({ "pdf_number": pdf_number }), b"")
            .expect("the next piece should come");
        content.extend_from_slice(&bytes);
        if chunk["is_whole"] == true {
            assert!(bytes.is_empty(), "the end comes alone");
            break content;
        }
        assert!(
            (1..=PIECE_BYTE_COUNT).contains(&bytes.len()),
            "a piece is small"
        );
    }
}

/// - Puts a packet together the way the front end does
///
/// # Arguments
/// - `head`: the arguments
/// - `payload`: what follows them
///
/// # Returns
/// - the packet
///
/// # Example
/// - Input: `null` and `hi`
/// - Output: `[4, 0, 0, 0]`, then `null`, then `hi`
fn join_packet(head: &Value, payload: &[u8]) -> Vec<u8> {
    let head = head.to_string();
    let length = u32::try_from(head.len()).expect("the head is short");
    [&length.to_le_bytes(), head.as_bytes(), payload].concat()
}

/// - Takes a packet apart the way the front end does
///
/// # Arguments
/// - `packet`: the answer
///
/// # Returns
/// - its head and its payload
///
/// # Example
/// - Input: `[4, 0, 0, 0]`, then `null`, then `hi`
/// - Output: `null` and `hi`
fn split_packet(packet: &[u8]) -> (Value, Vec<u8>) {
    let (length, rest) = packet
        .split_first_chunk::<4>()
        .expect("a packet has a length");
    let head_length = usize::try_from(u32::from_le_bytes(*length)).expect("the length fits");
    let (head, payload) = rest.split_at(head_length);
    let head = serde_json::from_slice(head).expect("the head is JSON");
    (head, payload.to_owned())
}

//////////////////////////////////////////////////////////////////////
// BRIDGE TESTS
//////////////////////////////////////////////////////////////////////

/// - A new window opens on Start, on Connect, or with a folder, and the window that asked stays as
///   it is; a folder that cannot be opened makes no window
///
/// # Example
/// - Input: a window with `site`, whose operator picks `private` for a new window
/// - Output: the run logs `windows_opened`
#[test]
fn new_window_gets_a_folder_of_its_own() {
    sysconf::init_logging();
    let bench = Bench::new();
    let take_view = || {
        let mut view_list = bench.desk.view_list.lock().expect("the lock is whole");
        view_list.pop()
    };
    let (one, start) = bench.open_window("one", FirstView::Start);
    assert_eq!(start["first_screen"], "start", "a plain window shows Start");
    let (_, one_number) = bench.open_folder(&one, "site");

    let private = bench.make_folder("private");
    let (is_opened, _) = one
        .call("pick_folder_in_new_window", Value::Null, b"")
        .expect("the folder should open");
    assert_eq!(is_opened, true, "a window was asked for");
    let view = take_view().expect("the program should open a window");
    let (two, start) = bench.open_window("two", view);
    tracing::info!(%start, "windows_opened");
    assert_eq!(
        start["folder"]["path"],
        json!(private),
        "the folder is open"
    );
    assert_ne!(
        start["folder"]["folder_number"], one_number,
        "each folder has its own number"
    );
    let (again, _) = two
        .call("load_window", Value::Null, b"")
        .expect("the page should start again");
    assert_eq!(again["folder"], start["folder"], "it is opened only once");
    let args = json!({ "folder_number": one_number, "path": "a.md" });
    let (_, text) = one
        .call("open_file", args, b"")
        .expect("the first window should keep its folder");
    assert_eq!(text, b"text of site", "the first folder is still there");

    one.call("open_window", json!({ "first_screen": "connect" }), b"")
        .expect("a window should open");
    let view = take_view().expect("the program should open a window");
    let (_, start) = bench.open_window("three", view);
    assert_eq!(start["first_screen"], "connect", "it starts with a server");
    assert_eq!(start["folder"], Value::Null, "it has no folder yet");

    *bench.desk.choice.lock().expect("the lock is whole") = Some(bench.root.join("missing"));
    let kind = one.refusal("pick_folder_in_new_window", Value::Null);
    assert_eq!(
        kind, "not_found",
        "the error comes to the window that asked"
    );
    *bench.desk.choice.lock().expect("the lock is whole") = None;
    let (is_opened, _) = one
        .call("pick_folder_in_new_window", Value::Null, b"")
        .expect("a cancelled dialog is no error");
    assert_eq!(is_opened, false, "nothing was picked");
    assert!(take_view().is_none(), "neither made a window");
    *bench.desk.is_full.lock().expect("the lock is whole") = true;
    let kind = one.refusal("open_window", json!({ "first_screen": "start" }));
    assert_eq!(kind, "failed", "a window that cannot open is an error");
    let title_list = bench.desk.title_list.lock().expect("the lock is whole");
    assert_eq!(
        *title_list,
        [
            ("one".to_owned(), "site — Folio".to_owned()),
            ("two".to_owned(), "private — Folio".to_owned()),
        ],
        "each title names its folder"
    );
}

/// - A window uses the numbers and the secret of another one and reaches nothing: no folder, shell,
///   PDF, search, or stream; and closing it leaves the other window at work
///
/// # Example
/// - Input: two windows with a folder, a shell, and a PDF each, on the same channel numbers
/// - Output: the run logs `windows_kept_apart`
#[test]
fn windows_stay_apart_and_close_alone() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (one, _) = bench.open_window("one", FirstView::Start);
    let (two, _) = bench.open_window("two", FirstView::Start);
    let (one_folder, one_number) = bench.open_folder(&one, "site");
    let (_, two_number) = bench.open_folder(&two, "private");
    let (one_terminal, one_pdf) = bench.start_work(&one, &one_number);
    let (two_terminal, two_pdf) = bench.start_work(&two, &two_number);
    assert_ne!(one_terminal, two_terminal, "each shell has its own number");
    assert_ne!(one_pdf, two_pdf, "each PDF has its own number");

    let thief = Page {
        webview: two.webview.clone(),
        secret: one.secret.clone(),
    };
    let kind = thief.refusal("load_window", Value::Null);
    assert_eq!(kind, "not_allowed", "a secret works in its own window only");
    let entry = json!({ "folder_number": one_number, "path": "paper.pdf" });
    for name in [
        "list_folder",
        "delete_entry",
        "create_file",
        "open_pdf_in_browser",
    ] {
        let kind = two.refusal(name, entry.clone());
        assert_eq!(kind, "folder_not_open", "{name} should stay in its window");
    }
    let search = json!({
        "folder_number": one_number,
        "pattern": "text",
        "is_case_sensitive": true,
        "is_regex": false,
    });
    let terminal = json!({ "folder_number": one_number, "row_count": 24, "column_count": 80 });
    for (name, args) in [
        ("load_pdf", entry),
        ("search_text", search),
        ("open_terminal", terminal),
    ] {
        let err = two
            .stream(name, args, SEARCH_CHANNEL)
            .expect_err("the folder of another window is not open here");
        assert_eq!(err["kind"], "folder_not_open", "{name} should stay outside");
    }
    let kind = two.refusal("read_pdf_chunk", json!({ "pdf_number": one_pdf }));
    assert_eq!(kind, "pdf_gone", "the PDF of another window");
    let err = two
        .call(
            "send_terminal_keys",
            json!({ "terminal_number": one_terminal }),
            b"exit\r",
        )
        .expect_err("the shell of another window");
    assert_eq!(err["kind"], "terminal_gone", "the keys are refused");

    // The second window closes its own streams, whose numbers the first window uses too
    for channel in [TERMINAL_CHANNEL, PDF_CHANNEL] {
        two.call("close_stream", json!({ "stream_number": channel }), b"")
            .expect("the stream should close");
    }
    let kind = two.refusal("read_pdf_chunk", json!({ "pdf_number": two_pdf }));
    assert_eq!(kind, "pdf_gone", "its own load has stopped");
    bench.check_shell(&one, &one_terminal);
    let (chunk, _) = one
        .call("read_pdf_chunk", json!({ "pdf_number": one_pdf }), b"")
        .expect("the first window should load on");
    assert_eq!(
        chunk["read_byte_count"], PIECE_BYTE_COUNT,
        "the first piece"
    );

    bench.start_work(&two, &two_number);
    bench.bridge.remove_window("two");
    let kind = two.refusal("load_window", Value::Null);
    assert_eq!(kind, "not_allowed", "a closed window is forgotten");
    bench.check_shell(&one, &one_terminal);
    let rest = read_whole_pdf(&one, &one_pdf);
    assert_eq!(
        rest.len(),
        PDF_BYTE_COUNT - PIECE_BYTE_COUNT,
        "the PDF of the first window loads to its end"
    );
    while bench.wait_for("one", NOTICE_CHANNEL, "folder_changed")["path_list"] != Value::Null {}
    fs::write(one_folder.join("new.md"), "new").expect("another program should write");
    let notice = bench.wait_for("one", NOTICE_CHANNEL, "folder_changed");
    tracing::info!(%notice, "windows_kept_apart");
    assert_eq!(
        notice["folder_number"], one_number,
        "the first window still hears of its folder"
    );
    tauri::async_runtime::block_on(bench.bridge.close_connections());
}

/// - A PDF arrives whole in small pieces; a closed stream, another folder, and a new page stop the
///   load; and a file that is too large or gone does not start one
///
/// # Example
/// - Input: a PDF of 5,000,000 bytes
/// - Output: the run logs `pdf_loaded`, with 20 pieces
#[test]
fn pdf_loads_in_pieces_and_stops() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (page, _) = bench.open_window("one", FirstView::Start);
    let (folder, number) = bench.open_folder(&page, "site");
    let entry = |path: &str| json!({ "folder_number": number, "path": path });
    let start_pdf = |folder_number: &Value| {
        let args = json!({ "folder_number": folder_number, "path": "paper.pdf" });
        page.stream("load_pdf", args, PDF_CHANNEL)
            .expect("the PDF should open");
        bench.wait_for("one", PDF_CHANNEL, "started")["pdf_number"].clone()
    };
    let read_refusal =
        |pdf_number: &Value| page.refusal("read_pdf_chunk", json!({ "pdf_number": pdf_number }));

    let pdf_number = start_pdf(&number);
    let content = read_whole_pdf(&page, &pdf_number);
    tracing::info!(byte_count = content.len(), "pdf_loaded");
    assert!(content == pdf_content(), "every byte arrives in its place");
    assert_eq!(read_refusal(&pdf_number), "pdf_gone", "the load has ended");

    let pdf_number = start_pdf(&number);
    let args = json!({ "stream_number": PDF_CHANNEL });
    page.call("close_stream", args, b"")
        .expect("the load should be cancelled");
    assert_eq!(read_refusal(&pdf_number), "pdf_gone", "Cancel stops it");

    let pdf_number = start_pdf(&number);
    page.call("load_window", Value::Null, b"")
        .expect("the page should start again");
    assert_eq!(read_refusal(&pdf_number), "pdf_gone", "a new page stops it");

    File::create(folder.join("huge.pdf"))
        .and_then(|file| file.set_len(256 * 1024 * 1024 + 1))
        .expect("a large file is made");
    for (path, wanted) in [("huge.pdf", "too_large"), ("missing.pdf", "not_found")] {
        let err = page
            .stream("load_pdf", entry(path), PDF_CHANNEL)
            .expect_err("the load should not start");
        assert_eq!(err["kind"], wanted, "{path} is refused at once");
    }

    page.call("open_pdf_in_browser", entry("paper.pdf"), b"")
        .expect("the browser should open");
    let opened = fs::read_to_string(bench.root.join("opened.txt")).expect("it was opened");
    let copy = fs::read_to_string(opened.trim()).expect("the browser gets a page");
    assert!(
        Path::new(opened.trim()).starts_with(bench.root.join("copies"))
            && copy.contains("paper.pdf"),
        "the page shows the PDF at its own place"
    );
    let kind = page.refusal("open_pdf_in_browser", entry("a.md"));
    assert_eq!(kind, "not_a_pdf", "a text is no PDF");

    let pdf_number = start_pdf(&number);
    bench.open_folder(&page, "private");
    assert_eq!(
        read_refusal(&pdf_number),
        "pdf_gone",
        "another folder stops it"
    );
}

/// - A new font and a new size reach the page of every window, and a window that opens later starts
///   with them; a bad one reaches nobody
///
/// # Example
/// - Input: `Menlo` from one window, and the size 16 from the other
/// - Output: the run logs `font_shared`, and both pages have both
#[test]
fn font_change_reaches_every_window() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (one, _) = bench.open_window("one", FirstView::Start);
    let (two, _) = bench.open_window("two", FirstView::Start);
    let wait_for_font = |label: &str| {
        let notice = bench.wait_for(label, NOTICE_CHANNEL, "settings_changed");
        (notice["font"].clone(), notice["font_size"].clone())
    };
    for label in ["one", "two"] {
        let font = wait_for_font(label);
        assert_eq!(font, (json!("JetBrains Mono"), json!(14)), "the first news");
    }
    let (font_list, _) = one
        .call("list_fonts", Value::Null, b"")
        .expect("the fonts should be listed");
    assert_eq!(font_list[0], "JetBrains Mono", "Folio's own font is first");

    let err = one.call("set_font_size", json!({ "font_size": 40 }), b"");
    assert_eq!(
        err,
        Err(json!({ "kind": "bad_font_size", "min": 10, "max": 24 })),
        "the range comes with the refusal"
    );
    let kind = one.refusal("set_font", json!({ "font": "a; color: red" }));
    assert_eq!(kind, "bad_font", "no style rule gets in");
    one.call("set_font", json!({ "font": "Menlo" }), b"")
        .expect("the font should be set");
    two.call("set_font_size", json!({ "font_size": 16 }), b"")
        .expect("the size should be set");
    for label in ["one", "two"] {
        let font_list = [wait_for_font(label), wait_for_font(label)];
        tracing::info!(label, ?font_list, "font_shared");
        assert_eq!(
            font_list,
            [(json!("Menlo"), json!(14)), (json!("Menlo"), json!(16))],
            "both changes arrive in their order, and the bad ones do not"
        );
    }
    let (_, start) = bench.open_window("three", FirstView::Start);
    assert_eq!(start["font"], "Menlo", "a new window has the font");
    assert_eq!(start["font_size"], 16, "a new window has the size");
}

/// - A flip of the page mode reaches the page of every window, and a window that opens later
///   starts with it
///
/// # Example
/// - Input: the light page from one window, then the dark page from the other
/// - Output: the run logs `page_light_shared`, and both pages get both
#[test]
fn page_light_reaches_every_window() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (one, start) = bench.open_window("one", FirstView::Start);
    let (two, _) = bench.open_window("two", FirstView::Start);
    assert_eq!(start["page_light"], false, "the dark page comes first");
    let wait_for_mode = |label: &str| {
        let notice = bench.wait_for(label, NOTICE_CHANNEL, "settings_changed");
        notice["page_light"].clone()
    };
    for label in ["one", "two"] {
        assert_eq!(wait_for_mode(label), json!(false), "the first news");
    }
    one.call("set_page_light", json!({ "page_light": true }), b"")
        .expect("the light page should be set");
    two.call("set_page_light", json!({ "page_light": false }), b"")
        .expect("the dark page should be set");
    for label in ["one", "two"] {
        let mode_list = [wait_for_mode(label), wait_for_mode(label)];
        tracing::info!(label, ?mode_list, "page_light_shared");
        assert_eq!(
            mode_list,
            [json!(true), json!(false)],
            "both flips arrive in their order"
        );
    }
    one.call("set_page_light", json!({ "page_light": true }), b"")
        .expect("the light page should be set");
    let (_, start) = bench.open_window("three", FirstView::Start);
    assert_eq!(start["page_light"], true, "a new window has the light page");
}

/// - Hiding the contents in one window reaches the page of every window, and a window that opens
///   later starts with them hidden
///
/// # Example
/// - Input: the contents hidden from one window
/// - Output: the run logs `contents_shown_shared`, both pages get `false`, and a new window starts
///   with `false`
#[test]
fn contents_choice_reaches_every_window() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (one, start) = bench.open_window("one", FirstView::Start);
    let (_two, _) = bench.open_window("two", FirstView::Start);
    assert_eq!(start["contents_shown"], true, "the contents show first");
    let wait_for_choice = |label: &str| {
        let notice = bench.wait_for(label, NOTICE_CHANNEL, "settings_changed");
        notice["contents_shown"].clone()
    };
    for label in ["one", "two"] {
        assert_eq!(wait_for_choice(label), json!(true), "the first news");
    }
    one.call(
        "set_contents_shown",
        json!({ "contents_shown": false }),
        b"",
    )
    .expect("the hidden contents should be set");
    for label in ["one", "two"] {
        let choice = wait_for_choice(label);
        tracing::info!(label, ?choice, "contents_shown_shared");
        assert_eq!(choice, json!(false), "the change reaches every window");
    }
    let (_, start) = bench.open_window("three", FirstView::Start);
    assert_eq!(
        start["contents_shown"], false,
        "a new window has the contents hidden"
    );
}

/// - A recent folder comes off the list in every window, the whole list clears, a folder that
///   opens again returns to the top, and the folder on the disk is never touched
///
/// # Example
/// - Input: two windows, three folders opened, one removed, then all cleared, then one opened again
/// - Output: the run logs `recent_removal_shared`, both pages get each list in order, and the
///   files of every folder are as they were
#[test]
fn recent_folders_come_off_in_every_window() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (one, start) = bench.open_window("one", FirstView::Start);
    let (two, _) = bench.open_window("two", FirstView::Start);
    assert_eq!(
        start["recent_folder_list"],
        json!([]),
        "a first run has no recent folder"
    );
    let wait_for_list = |label: &str| -> Vec<String> {
        let notice = bench.wait_for(label, NOTICE_CHANNEL, "settings_changed");
        notice["recent_folder_list"]
            .as_array()
            .expect("the notice should hold the list")
            .iter()
            .map(|folder| folder["path"].as_str().unwrap_or_default().to_owned())
            .collect()
    };
    for label in ["one", "two"] {
        assert!(wait_for_list(label).is_empty(), "the first news is empty");
    }
    let (site, _) = bench.open_folder(&one, "site");
    let (notes, _) = bench.open_folder(&two, "notes");
    let (docs, _) = bench.open_folder(&two, "docs");
    let path_of = |folder: &Path| folder.to_string_lossy().into_owned();
    let (site_path, notes_path, docs_path) = (path_of(&site), path_of(&notes), path_of(&docs));
    for label in ["one", "two"] {
        wait_for_list(label);
        wait_for_list(label);
        assert_eq!(
            wait_for_list(label),
            [docs_path.clone(), notes_path.clone(), site_path.clone()],
            "a folder that opens comes first in every window"
        );
    }

    // One row comes off, and the other window hears of it
    two.call(
        "remove_recent_folder",
        json!({ "path": notes_path, "host": null }),
        b"",
    )
    .expect("the row should come off");
    for label in ["one", "two"] {
        assert_eq!(
            wait_for_list(label),
            [docs_path.clone(), site_path.clone()],
            "the row is off the list of both windows"
        );
    }
    let kind = two.refusal("open_recent_folder", json!({ "path": notes_path }));
    assert_eq!(
        kind, "not_a_recent_folder",
        "a row that is off the list does not open"
    );
    // A row that is gone, or a path that was never listed, changes nothing
    for path in [notes_path.as_str(), "/etc"] {
        two.call(
            "remove_recent_folder",
            json!({ "path": path, "host": null }),
            b"",
        )
        .expect("an unlisted row should change nothing");
        for label in ["one", "two"] {
            assert_eq!(
                wait_for_list(label),
                [docs_path.clone(), site_path.clone()],
                "an unlisted row leaves the list as it is"
            );
        }
    }
    assert!(
        Path::new("/etc").exists(),
        "a removal never touches a folder"
    );

    // Clear all, and a folder that opens again comes back to the top
    one.call("clear_recent_folders", Value::Null, b"")
        .expect("the list should clear");
    for label in ["one", "two"] {
        assert!(wait_for_list(label).is_empty(), "both lists are empty");
    }
    let (_, start) = bench.open_window("three", FirstView::Start);
    assert_eq!(
        start["recent_folder_list"],
        json!([]),
        "a new window sees the empty list"
    );
    two.call("open_recent_folder", json!({ "path": site_path }), b"")
        .expect_err("a cleared row does not open");
    let (reopened, _) = bench.open_folder(&one, "notes");
    assert_eq!(reopened, notes, "the folder is opened again by its path");
    for label in ["one", "two"] {
        assert_eq!(
            wait_for_list(label),
            std::slice::from_ref(&notes_path),
            "a folder that opens again is back at the top"
        );
    }

    // Every folder on the disk is as it was
    for (folder, name) in [(&site, "site"), (&notes, "notes"), (&docs, "docs")] {
        assert_eq!(
            fs::read_to_string(folder.join("a.md")).expect("the file should still be there"),
            format!("text of {name}"),
            "the folder {name} is untouched"
        );
        assert_eq!(
            fs::read(folder.join("paper.pdf")).expect("the PDF should still be there"),
            pdf_content(),
            "the PDF of {name} is untouched"
        );
    }
    tracing::info!(site = %site.display(), "recent_removal_shared");
}
