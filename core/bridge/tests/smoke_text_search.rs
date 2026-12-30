//! smoke_text_search.rs — searches a folder and finds its files through the bridge
//! - The folder and its files are real and temporary

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        mpsc::{Receiver, channel},
    },
    time::{Duration, Instant},
};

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
use browser_copies::{BrowserCopies, Opener};
use documents::RecoveryStore;
use settings::SettingsStore;
use ssh_connection::{SshFiles, SshOptions};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Long enough for a slow machine; a message normally takes a tenth of a second
const NOTICE_WAIT: Duration = Duration::from_secs(20);

/// Long enough to see that nothing arrives
const QUIET_WAIT: Duration = Duration::from_millis(600);

/// The number the test pages give their channel of notices
const CHANNEL_NUMBER: u32 = 12;

/// The channel of a search
const SEARCH_CHANNEL: u32 = 30;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// The program, as far as the bridge sees it
struct TestHost(Arc<Mutex<Option<PathBuf>>>);

impl WindowHost for TestHost {
    fn pick_folder(&self, _: &str, answer: oneshot::Sender<Option<PathBuf>>) {
        let choice = self.0.lock().expect("the lock should be whole");
        answer.send(choice.clone()).expect("the bridge should wait");
    }

    fn open_window(&self, _: FirstView, answer: oneshot::Sender<()>) {
        drop(answer);
    }

    fn set_title(&self, _: &str, _: &str) {}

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

    /// - Opens the stream of notices
    ///
    /// # Example
    /// - Input: a page that just started
    /// - Output: notices arrive on channel 12
    fn listen(&self) {
        let channel_text = format!("__CHANNEL__:{CHANNEL_NUMBER}");
        let header_list = [
            ("Folio-Secret", self.secret.as_str()),
            ("Folio-Channel", channel_text.as_str()),
        ];
        self.send(
            "notices",
            &header_list,
            join_packet(&Value::Null, b"").into(),
        )
        .expect("the stream should open");
    }
}

/// A program with real stores in a temporary folder, whose shells are a plain bash
struct Bench {
    app: App<MockRuntime>,
    bridge: Bridge,
    /// The folder that the test operator picks next
    choice: Arc<Mutex<Option<PathBuf>>>,
    message_receiver: Receiver<(u32, Value)>,
    root: PathBuf,
    _temp: TempDir,
}

impl Bench {
    /// - Starts a program with no window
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
        let choice = Arc::new(Mutex::new(None));
        let bridge = Bridge::new(BridgeParts {
            settings: SettingsStore::new(&root.join("settings")),
            recovery: RecoveryStore::new(&root.join("recovery")),
            browser_copies: BrowserCopies::new(&root.join("copies"), Opener::new("true")),
            opener: Opener::new("true"),
            ssh: SshOptions {
                helper_program: PathBuf::from(env!("CARGO_BIN_EXE_bridge_password_helper")),
                files: SshFiles::for_test(&root.join("known_hosts"), &root.join("ssh_config"))
                    .expect("a temporary path should be plain"),
            },
            // No test of this file starts a shell
            local_shell: LocalShell::default(),
            trash_folder: Some(root.join("trash")),
            bytecode_folder: root.join("bytecode"),
            host: Box::new(TestHost(Arc::clone(&choice))),
        });
        let (message_sender, message_receiver) = channel();
        let app = mock_builder()
            .invoke_handler(bridge.invoke_handler())
            .channel_interceptor(move |_, callback, _, message| {
                let InvokeResponseBody::Json(text) = message else {
                    panic!("a notice should be JSON");
                };
                assert!(
                    text.len() < 8_192,
                    "a notice should go straight to the page"
                );
                let value = serde_json::from_str(text).expect("a notice should be JSON");
                message_sender.send((callback.0, value)).is_ok()
            })
            .build(mock_context(noop_assets()))
            .expect("the test program should start");
        Self {
            app,
            bridge,
            choice,
            message_receiver,
            root,
            _temp: temp,
        }
    }

    /// - Opens a window, and reads its secret out of the script for its page
    ///
    /// # Arguments
    /// - `label`: the name of the window
    ///
    /// # Returns
    /// - the page of the window
    ///
    /// # Example
    /// - Input: `main`
    /// - Output: a page whose calls are answered
    fn open_window(&self, label: &str) -> Page {
        let script = self
            .bridge
            .add_window(label, FirstView::Start)
            .expect("the window should get a secret")
            .page_script();
        let secret = script
            .split('"')
            .find(|part| part.len() == 64)
            .expect("the script should hold the secret");
        Page {
            webview: WebviewWindowBuilder::new(&self.app, label, Default::default())
                .build()
                .expect("the test window should open"),
            secret: secret.to_owned(),
        }
    }

    /// - Makes a folder with `a.md` and lets the operator pick it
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
    /// - Output: a folder whose `a.md` holds `text of site`
    fn open_folder(&self, page: &Page, name: &str) -> (PathBuf, Value) {
        let folder = self.root.join(name);
        fs::create_dir_all(&folder).expect("the folder should be made");
        fs::write(folder.join("a.md"), format!("text of {name}")).expect("a file is written");
        *self.choice.lock().expect("the lock is whole") = Some(folder.clone());
        let (opened, _) = page
            .call("pick_folder", Value::Null, b"")
            .expect("the picked folder should open");
        assert_eq!(opened["path"], json!(folder), "the picked folder is open");
        (folder, opened["folder_number"].clone())
    }

    /// - Waits for the next message on one channel, and passes over the other channels
    ///
    /// # Arguments
    /// - `channel`: the channel
    /// - `wait`: how long to wait
    ///
    /// # Returns
    /// - the message, or `None` when none came in time
    ///
    /// # Example
    /// - Input: channel 30 after a search started
    /// - Output: `{"kind":"started","uses_extended_patterns":false}`
    fn next_on(&self, channel: u32, wait: Duration) -> Option<Value> {
        let deadline = Instant::now() + wait;
        loop {
            let rest = deadline.saturating_duration_since(Instant::now());
            match self.message_receiver.recv_timeout(rest) {
                Ok((number, message)) if number == channel => break Some(message),
                Ok(_) => {}
                Err(_) => break None,
            }
        }
    }

    /// - Waits for the next notice of one kind, and passes over the others
    ///
    /// # Arguments
    /// - `kind`: the kind
    /// - `is_wanted`: what else must be true of it
    ///
    /// # Returns
    /// - the notice
    ///
    /// # Example
    /// - Input: `folder_changed`, with `a.md` in its list
    /// - Output: that notice
    fn wait_for_notice(&self, kind: &str, is_wanted: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + NOTICE_WAIT;
        loop {
            let rest = deadline.saturating_duration_since(Instant::now());
            let (number, notice) = self
                .message_receiver
                .recv_timeout(rest)
                .expect("the notice should arrive in time");
            assert_eq!(number, CHANNEL_NUMBER, "a notice goes to the open stream");
            if notice["kind"] == kind && is_wanted(&notice) {
                break notice;
            }
        }
    }

    /// - Runs one search to its end
    ///
    /// # Arguments
    /// - `page`: the page
    /// - `folder_number`: its folder
    /// - `pattern`: the pattern
    /// - `is_regex`: whether it is a regular expression
    ///
    /// # Returns
    /// - every message, the last one included
    ///
    /// # Example
    /// - Input: `cat`
    /// - Output: `started`, one `found`, and `done`
    fn search(
        &self,
        page: &Page,
        folder_number: &Value,
        pattern: &str,
        is_regex: bool,
    ) -> Vec<Value> {
        let args = json!({
            "folder_number": folder_number,
            "pattern": pattern,
            "is_case_sensitive": false,
            "is_regex": is_regex,
        });
        page.stream("search_text", args, SEARCH_CHANNEL)
            .expect("the search should start");
        let mut message_list: Vec<Value> = Vec::new();
        while !message_list.last().is_some_and(|message| {
            ["done", "bad_pattern", "failed"]
                .iter()
                .any(|kind| message["kind"] == *kind)
        }) {
            message_list.push(
                self.next_on(SEARCH_CHANNEL, NOTICE_WAIT)
                    .expect("the search should go on"),
            );
        }
        message_list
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
// TEXT SEARCH TESTS
//////////////////////////////////////////////////////////////////////

/// - A search gives its matches with places that a JavaScript string counts, names what is wrong
///   with a pattern, and quick open finds files, also new ones
///
/// # Example
/// - Input: a folder with `docs/é notes.md`
/// - Output: the run logs `folder_searched` and `files_found`
#[test]
fn folder_is_searched_and_files_found() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    page.listen();
    let (folder, number) = bench.open_folder(&page, "site");
    // The first notice says that the folder is watched, so a later change is reported
    bench.wait_for_notice("folder_changed", |_| true);
    fs::create_dir(folder.join("docs")).expect("the folder should be made");
    let long_line = "q".repeat(600);
    fs::write(
        folder.join("docs/é notes.md"),
        format!("first\né 🙂 Cat sat\n{long_line}\n"),
    )
    .expect("the file should be written");

    let message_list = bench.search(&page, &number, "cat", false);
    tracing::info!(message_list = ?message_list, "folder_searched");
    assert_eq!(
        message_list,
        [
            json!({ "kind": "started", "uses_extended_patterns": false }),
            json!({
                "kind": "found",
                "path": "docs/é notes.md",
                "line_number": 2,
                "line_text": "é 🙂 Cat sat",
                "range_list": [{ "start": 5, "end": 8 }],
                "is_cut_before": false,
                "is_cut_after": false,
            }),
            json!({ "kind": "done", "is_cut": false }),
        ],
        "the places count as JavaScript counts"
    );
    let message_list = bench.search(&page, &number, "q", false);
    let range_count = message_list[1]["range_list"].as_array().map(Vec::len);
    assert_eq!(range_count, Some(100), "a line keeps at most 100 marks");
    let message_list = bench.search(&page, &number, "(", true);
    assert_eq!(message_list.len(), 1, "a bad pattern is the only message");
    assert_eq!(
        message_list[0]["kind"], "bad_pattern",
        "the pattern is unfinished"
    );

    let folder_args = json!({ "folder_number": number });
    page.call("prepare_quick_open", folder_args.clone(), b"")
        .expect("the files should be listed");
    let query = json!({ "folder_number": number, "text": "NOTES" });
    let (found, _) = page
        .call("find_files", query, b"")
        .expect("the files should be found");
    tracing::info!(found = %found, "files_found");
    assert_eq!(
        found,
        json!({
            "file_list": [{ "path": "docs/é notes.md", "range": { "start": 7, "end": 12 } }],
            "is_list_cut": false,
        }),
        "the file is found by a part of its name"
    );
    fs::write(folder.join("later.md"), "new").expect("the file should be written");
    bench.wait_for_notice("folder_changed", |notice| {
        notice["path_list"]
            .as_array()
            .is_some_and(|list| list.iter().any(|path| path == "later.md"))
    });
    let query = json!({ "folder_number": number, "text": "later" });
    let deadline = Instant::now() + NOTICE_WAIT;
    let mut file_count = 0;
    while file_count == 0 && Instant::now() < deadline {
        page.call("prepare_quick_open", folder_args.clone(), b"")
            .expect("the files should be listed");
        let (found, _) = page
            .call("find_files", query.clone(), b"")
            .expect("the files should be found");
        file_count = found["file_list"].as_array().map_or(0, Vec::len);
    }
    assert_eq!(file_count, 1, "a change marks the list as out of date");
}

/// - A search that its stream closes says nothing more, and a search of many matches says that
///   it was cut
///
/// # Example
/// - Input: 3,000 matching lines
/// - Output: the run logs `search_stopped` and `search_cut`
#[test]
fn closed_search_says_nothing_more() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, number) = bench.open_folder(&page, "site");
    fs::write(folder.join("many.txt"), "match\n".repeat(3_000)).expect("a file is written");
    let message_list = bench.search(&page, &number, "match", false);
    let found_count = message_list.len() - 2;
    tracing::info!(found_count, "search_cut");
    assert_eq!(found_count, 2_000, "the search stops at its limit");
    assert_eq!(
        message_list.last(),
        Some(&json!({ "kind": "done", "is_cut": true })),
        "and says so"
    );
    // Enough text that the search is still at work when the next call closes it
    for file_number in 0..40 {
        let name = format!("large_{file_number}.txt");
        fs::write(folder.join(name), "nothing\n".repeat(130_000)).expect("a file is written");
    }
    let args = json!({
        "folder_number": number,
        "pattern": "absent",
        "is_case_sensitive": false,
        "is_regex": false,
    });
    page.stream("search_text", args, SEARCH_CHANNEL)
        .expect("the search should start");
    page.call(
        "close_stream",
        json!({ "stream_number": SEARCH_CHANNEL }),
        b"",
    )
    .expect("the stream should close");
    // A search that goes on would say `done` within this wait
    let late_list: Vec<Value> =
        std::iter::from_fn(|| bench.next_on(SEARCH_CHANNEL, QUIET_WAIT * 5)).collect();
    tracing::info!(late_list = ?late_list, "search_stopped");
    assert!(
        late_list.iter().all(|message| message["kind"] == "started"),
        "a stopped search says nothing: {late_list:?}"
    );
}
