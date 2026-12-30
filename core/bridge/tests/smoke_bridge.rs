//! smoke_bridge.rs — calls the bridge the way a window page does, through the door of Tauri
//! - Windows are Tauri's test windows, and files, folders, and programs are real
//! - Nothing opens on the operator's screen, and every file sits in a temporary folder

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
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

use bridge::{
    Bridge, BridgeParts, FirstView, LocalShell, MenuCommand, Notice, WindowHost,
    contract_typescript,
};
use browser_copies::{BrowserCopies, Opener};
use documents::RecoveryStore;
use settings::SettingsStore;
use ssh_connection::{SshFiles, SshOptions};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The number the test pages give their channel
const CHANNEL_NUMBER: u32 = 12;

/// Long enough for a slow machine; a notice normally takes a tenth of a second
const NOTICE_WAIT: Duration = Duration::from_secs(20);

/// Long enough to see that nothing arrives
const QUIET_WAIT: Duration = Duration::from_millis(600);

/// 10 MB, the largest file of the requirement
const LARGE_BYTE_COUNT: usize = 10_000_000;

/// Every call that exists; a new one is added here once its arguments were checked for a free path
const KNOWN_CALL_LIST: [&str; 59] = [
    "load_window",
    "close_window",
    "close_stream",
    "pick_folder",
    "open_recent_folder",
    "remove_recent_folder",
    "clear_recent_folders",
    "open_window",
    "pick_folder_in_new_window",
    "list_folder",
    "create_file",
    "create_folder",
    "rename_entry",
    "move_entry",
    "measure_entry",
    "delete_entry",
    "restore_edits",
    "open_file",
    "read_file_start",
    "save_file",
    "keep_my_version",
    "load_other_version",
    "check_file",
    "discard_file",
    "read_image",
    "resolve_link",
    "open_in_browser",
    "read_pdf_chunk",
    "open_pdf_in_browser",
    "open_address",
    "list_fonts",
    "set_font",
    "set_font_size",
    "set_page_light",
    "set_contents_shown",
    "list_hosts",
    "trust_host_key",
    "answer_secret",
    "list_remote_folders",
    "open_remote_folder",
    "send_terminal_keys",
    "resize_terminal",
    "confirm_terminal_output",
    "is_terminal_busy",
    "prepare_quick_open",
    "find_files",
    "search_notebook_environments",
    "pick_notebook_environment",
    "run_notebook_cell",
    "stop_notebook_cell",
    "restart_notebook_python",
    "close_notebook_python",
    "read_notebook_events",
    "notices",
    "log_in",
    "open_terminal",
    "search_text",
    "load_pdf",
    "open_notebook",
];

/// The smallest PNG file: one pixel
const PNG_CONTENT: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// What the test operator does in a dialog
#[derive(Default)]
struct Operator {
    /// The folder they pick next, or nothing when they cancel
    choice: Mutex<Option<PathBuf>>,
    /// Whether the dialog stays open, with its answers kept here
    is_slow: Mutex<bool>,
    open_dialog_list: Mutex<Vec<oneshot::Sender<Option<PathBuf>>>>,
    closed_window_list: Mutex<Vec<String>>,
}

/// The program, as far as the bridge sees it
struct TestHost(Arc<Operator>);

impl WindowHost for TestHost {
    fn pick_folder(&self, _: &str, answer: oneshot::Sender<Option<PathBuf>>) {
        let is_slow = *self.0.is_slow.lock().expect("the lock should be whole");
        if is_slow {
            let mut dialog_list = self.0.open_dialog_list.lock().expect("the lock is whole");
            dialog_list.push(answer);
        } else {
            let choice = self.0.choice.lock().expect("the lock should be whole");
            answer.send(choice.clone()).expect("the bridge should wait");
        }
    }

    fn open_window(&self, _: FirstView, answer: oneshot::Sender<()>) {
        drop(answer);
    }

    fn set_title(&self, _: &str, _: &str) {}

    fn close_window(&self, window_label: &str) {
        let mut closed_list = self.0.closed_window_list.lock().expect("the lock is whole");
        closed_list.push(window_label.to_owned());
    }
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

/// A program with real stores in a temporary folder
struct Bench {
    app: App<MockRuntime>,
    bridge: Bridge,
    operator: Arc<Operator>,
    message_receiver: Receiver<(u32, Value)>,
    root: PathBuf,
    _temp: TempDir,
}

impl Bench {
    /// - Starts a program with no window
    /// - Web addresses go to a script that writes them into `opened.txt`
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
        let operator = Arc::new(Operator::default());
        let bridge = Bridge::new(BridgeParts {
            settings: SettingsStore::new(&root.join("settings")),
            recovery: RecoveryStore::new(&root.join("recovery")),
            browser_copies: BrowserCopies::new(&root.join("copies"), Opener::new("true")),
            opener: Opener::new(script_path),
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
            host: Box::new(TestHost(Arc::clone(&operator))),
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
            operator,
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
        *self.operator.choice.lock().expect("the lock is whole") = Some(folder.clone());
        let (opened, _) = page
            .call("pick_folder", Value::Null, b"")
            .expect("the picked folder should open");
        assert_eq!(opened["path"], json!(folder), "the picked folder is open");
        (folder, opened["folder_number"].clone())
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

    /// - Gives every address that reached the system
    ///
    /// # Returns
    /// - the addresses, in the order they were opened
    ///
    /// # Example
    /// - Input: a program that opened nothing
    /// - Output: an empty text
    fn opened_text(&self) -> String {
        fs::read_to_string(self.root.join("opened.txt")).unwrap_or_default()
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

/// - Writes the arguments of an edit
///
/// # Arguments
/// - `folder_number`: the folder
/// - `load_number`: the load the text grew from
/// - `edit_number`: the number of the edit
///
/// # Returns
/// - the arguments for `a.md`
///
/// # Example
/// - Input: folder 1, load 1, edit 1
/// - Output: `{"folder_number":1,"path":"a.md","load_number":1,"edit_number":1}`
fn edit_args(folder_number: &Value, load_number: &Value, edit_number: u32) -> Value {
    json!({
        "folder_number": folder_number,
        "path": "a.md",
        "load_number": load_number,
        "edit_number": edit_number,
    })
}

/// - Lists the calls that the contract offers the front end
///
/// # Returns
/// - the name of each request, then of each stream
///
/// # Example
/// - Input: `contract_call_list()`
/// - Output: a list that starts with `load_window`
fn contract_call_list() -> Vec<String> {
    contract_typescript()
        .lines()
        .filter_map(|line| line.trim().split_once(": { args: "))
        .map(|(name, _)| name.to_owned())
        .collect()
}

//////////////////////////////////////////////////////////////////////
// BRIDGE TESTS
//////////////////////////////////////////////////////////////////////

/// - Every call of the contract is refused without the secret, with a wrong one, and with the
///   secret of another window
///
/// # Example
/// - Input: each call, three times
/// - Output: logs `calls_refused call_count=31`
#[test]
fn call_needs_the_secret_of_its_window() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (page, other_page) = (bench.open_window("main"), bench.open_window("other"));
    let refused = json!({ "kind": "not_allowed" });
    let call_list = contract_call_list();
    for name in &call_list {
        let packet = join_packet(&Value::Null, b"");
        for header_list in [
            &[][..],
            &[("Folio-Secret", "")][..],
            &[("Folio-Secret", "0".repeat(64).as_str())][..],
            &[("Folio-Secret", other_page.secret.as_str())][..],
        ] {
            let answer = page.send(name, header_list, packet.clone().into());
            assert_eq!(answer, Err(refused.clone()), "{name} should be refused");
        }
    }
    tracing::info!(call_count = call_list.len(), "calls_refused");
    let start = page.call("load_window", Value::Null, b"");
    assert!(start.is_ok(), "the right secret should be accepted");
    bench.bridge.remove_window("main");
    let answer = page.call("load_window", Value::Null, b"");
    assert_eq!(answer, Err(refused), "a closed window should be refused");
}

/// - A log line and a frame never get the secret
///
/// # Example
/// - Input: a new secret
/// - Output: `WindowSecret(..)`, and a script that does nothing inside a frame
#[test]
fn secret_stays_out_of_logs_and_frames() {
    sysconf::init_logging();
    let bench = Bench::new();
    let secret = bench
        .bridge
        .add_window("main", FirstView::Start)
        .expect("a secret is made");
    let shown = format!("{secret:?}");
    tracing::info!(shown, "secret_shown");
    assert_eq!(
        shown, "WindowSecret(..)",
        "a log line should hide the secret"
    );
    assert!(
        secret
            .page_script()
            .starts_with("if (window === window.top)"),
        "the script should do nothing inside a frame"
    );
}

/// - A window gets nothing from the folder of another window, from a folder it left, or from a
///   path outside its folder
///
/// # Example
/// - Input: every folder request, with the number of another window's folder
/// - Output: logs `folder_calls_refused call_count=10`
#[test]
fn window_reaches_only_its_own_folder() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (page, other_page) = (bench.open_window("main"), bench.open_window("other"));
    let (folder, number) = bench.open_folder(&page, "site");
    let (_, other_number) = bench.open_folder(&other_page, "private");
    let folder_call_list: Vec<String> = contract_typescript()
        .lines()
        // A stream is tried with a channel, in the tests of several windows
        .filter(|line| line.contains("answer: "))
        .filter(|line| {
            [
                "EntryArgs",
                "RenameArgs",
                "MoveArgs",
                "EditArgs",
                "LinkArgs",
                "FolderArgs",
                "FileQueryArgs",
            ]
            .iter()
            .any(|args| line.contains(&format!("{{ args: {args};")))
        })
        .filter_map(|line| line.trim().split_once(':').map(|(name, _)| name.to_owned()))
        .collect();
    let mut args = edit_args(&other_number, &json!(1), 1);
    args["link"] = json!("a.md");
    args["text"] = json!("a");
    args["new_name"] = json!("b.md");
    args["target_path"] = json!("");
    for name in &folder_call_list {
        let kind = page.refusal(name, args.clone());
        assert_eq!(kind, "folder_not_open", "{name} should stay in its window");
    }
    tracing::info!(call_count = folder_call_list.len(), "folder_calls_refused");
    assert_eq!(folder_call_list.len(), 20, "every folder call was tried");

    for path in [
        "/etc/passwd",
        "../private/a.md",
        "x/../../private/a.md",
        ".",
    ] {
        let kind = page.refusal(
            "open_file",
            json!({ "folder_number": number, "path": path }),
        );
        assert_eq!(kind, "bad_path", "{path} should be refused");
    }
    symlink("/etc", folder.join("outside")).expect("the link should be made");
    for link in ["../private/a.png", "../../etc/passwd"] {
        let link_args = json!({ "folder_number": number, "path": "a.md", "link": link });
        let kind = page.refusal("read_image", link_args);
        assert_eq!(kind, "outside_folder", "{link} should be refused");
    }
    let link_args = json!({ "folder_number": number, "path": "a.md", "link": "outside/hosts" });
    let kind = page.refusal("read_image", link_args);
    assert_eq!(
        kind, "outside_folder",
        "a link on the disk should be refused"
    );

    bench.open_folder(&page, "second");
    let kind = page.refusal(
        "list_folder",
        json!({ "folder_number": number, "path": "" }),
    );
    assert_eq!(kind, "folder_not_open", "a folder that was left is closed");
}

/// - Only web and mail addresses reach the system, and every other kind starts no program
///
/// # Example
/// - Input: `https://example.com/a`, `file:///etc/passwd`, and others
/// - Output: logs `addresses_opened` with three addresses
#[test]
fn only_web_and_mail_addresses_leave() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    for address in [
        "file:///etc/passwd",
        "/bin/ls",
        "-a",
        "",
        "javascript:alert(1)",
        "data:text/html,hi",
        "ftp://example.com",
        "ssh://example.com",
        "vscode://file/etc/passwd",
        "mailto:a@example.com?attach=/etc/passwd",
        "mailto:a@example.com?subject=hi&ATTACHMENT=/etc/passwd",
    ] {
        let kind = page.refusal("open_address", json!({ "address": address }));
        assert_eq!(kind, "address_refused", "{address} should be refused");
    }
    assert_eq!(bench.opened_text(), "", "a refused address starts nothing");
    for address in [
        "HTTPS://example.com/a?b=c#d",
        "http://example.com",
        "mailto:a@example.com?subject=hi",
    ] {
        page.call("open_address", json!({ "address": address }), b"")
            .expect("the address should open");
    }
    let opened_text = bench.opened_text();
    tracing::info!(opened_text, "addresses_opened");
    assert_eq!(
        opened_text,
        "https://example.com/a?b=c#d\nhttp://example.com/\nmailto:a@example.com?subject=hi\n",
        "each address should reach the system once"
    );
}

/// - The contract offers only the calls that were checked, and none opens a path of the page's
///   choice or runs a program
///
/// # Example
/// - Input: `/etc`, which the operator never opened
/// - Output: `not_a_recent_folder`
#[test]
fn no_call_takes_a_free_path_or_program() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let call_list = contract_call_list();
    tracing::info!(?call_list, "contract_calls");
    assert_eq!(call_list, KNOWN_CALL_LIST, "a new call needs a check first");
    for name in ["run_program", "read_path", "write_path", "LOAD_WINDOW", ""] {
        assert_eq!(
            page.refusal(name, Value::Null),
            "bad_call",
            "{name} is no call"
        );
    }
    let (folder, _) = bench.open_folder(&page, "site");
    let other_folder = bench.root.join("private");
    fs::create_dir(&other_folder).expect("the folder should be made");
    for path in [Path::new("/etc"), &other_folder, &folder.join(".")] {
        let path_text = path.display().to_string();
        let kind = page.refusal("open_recent_folder", json!({ "path": path_text }));
        assert_eq!(kind, "not_a_recent_folder", "{path_text} should be refused");
    }
    let (opened, _) = page
        .call("open_recent_folder", json!({ "path": folder }), b"")
        .expect("a folder of the list should open");
    assert_eq!(opened["path"], json!(folder), "the recent folder is open");
    let (start, _) = page
        .call("load_window", Value::Null, b"")
        .expect("the page should start again");
    assert_eq!(start["folder"], opened, "the folder outlives its page");
    assert_eq!(
        start["recent_folder_list"],
        json!([{ "path": folder, "host": null }]),
        "the folder is in the list once"
    );
}

/// - A text goes to the page and back, and an outside change is found, kept, and loaded
///
/// # Example
/// - Input: edits of `a.md`, with other programs writing it in between
/// - Output: the file holds what the operator chose each time
#[test]
fn text_round_trip() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, number) = bench.open_folder(&page, "site");
    let (file_path, entry_args) = (
        folder.join("a.md"),
        json!({ "folder_number": number, "path": "a.md" }),
    );
    let read_file = || fs::read_to_string(&file_path).expect("the file should be there");

    let kind = page.refusal("check_file", entry_args.clone());
    assert_eq!(kind, "file_not_open", "a file is opened first");
    let (head, text) = page
        .call("open_file", entry_args.clone(), b"")
        .expect("the file should open");
    assert_eq!(text, b"text of site", "the text is the payload");
    let load_number = head["load_number"].clone();

    let (start_head, start) = page
        .call("read_file_start", entry_args.clone(), b"")
        .expect("the start of the file should be read");
    assert_eq!(start, b"text of site", "a small file is read whole");
    assert_eq!(start_head["byte_count"], 12, "the size of the file");

    let edit_text = "một\nhai 🎉\n";
    let (outcome, _) = page
        .call(
            "save_file",
            edit_args(&number, &load_number, 1),
            edit_text.as_bytes(),
        )
        .expect("the edit should be saved");
    assert_eq!(
        outcome,
        json!({ "kind": "saved" }),
        "the save should end well"
    );
    assert_eq!(read_file(), edit_text, "the file holds the edit");
    let (change, _) = page
        .call("check_file", entry_args.clone(), b"")
        .expect("the file should be checked");
    assert_eq!(change, Value::Null, "Folio's own save is no outside change");

    fs::write(&file_path, "other").expect("another program should write");
    let (outcome, _) = page
        .call("save_file", edit_args(&number, &load_number, 2), b"mine")
        .expect("a conflict is no error");
    let conflict = json!({ "kind": "conflict", "change": "changed" });
    assert_eq!(outcome, conflict, "the outside change should be found");
    assert_eq!(read_file(), "other", "nothing was written");
    let kind = page.refusal("open_file", entry_args.clone());
    assert_eq!(kind, "edit_waiting", "a waiting edit is not lost by a load");
    let (outcome, _) = page
        .call(
            "keep_my_version",
            edit_args(&number, &load_number, 3),
            b"mine",
        )
        .expect("the choice should be saved");
    assert_eq!(outcome, json!({ "kind": "saved" }), "the choice wins");
    assert_eq!(read_file(), "mine", "the file holds the operator's version");

    fs::write(&file_path, "newer").expect("another program should write");
    let (_, text) = page
        .call("load_other_version", entry_args.clone(), b"")
        .expect("the other version should load");
    assert_eq!(text, b"newer", "the payload is the other version");
    page.call("discard_file", entry_args, b"")
        .expect("the file should be forgotten");

    let broken = page.call("save_file", edit_args(&number, &load_number, 4), b"\xff");
    let kind = broken.expect_err("a broken text is refused")["kind"].clone();
    assert_eq!(kind, "bad_call", "a text is UTF-8");
}

/// - An edit that waits comes back when the page is loaded again
///
/// # Example
/// - Input: two edits that met an outside change, then a new page
/// - Output: both texts, cut out of one payload
#[test]
fn waiting_edits_come_back() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, number) = bench.open_folder(&page, "site");
    fs::write(folder.join("b.md"), "text b").expect("a file is written");
    for (name, edit_text) in [("a.md", "edit của a"), ("b.md", "edit b")] {
        let args = json!({ "folder_number": number, "path": name });
        let (head, _) = page.call("open_file", args, b"").expect("the file opens");
        fs::write(folder.join(name), "other").expect("another program should write");
        let mut args = edit_args(&number, &head["load_number"], 1);
        args["path"] = json!(name);
        page.call("save_file", args, edit_text.as_bytes())
            .expect("a conflict is no error");
    }
    page.call("load_window", Value::Null, b"")
        .expect("the page should start again");
    let (restored, mut payload) = page
        .call("restore_edits", json!({ "folder_number": number }), b"")
        .expect("the edits should come back");
    tracing::info!(%restored, "edits_restored");
    let mut text_list = Vec::new();
    for document in restored["document_list"].as_array().expect("a list") {
        let byte_count = document["byte_count"].as_u64().expect("a length");
        let rest = payload.split_off(usize::try_from(byte_count).expect("it is short"));
        let text = String::from_utf8(payload).expect("a text is UTF-8");
        text_list.push((document["path"].clone(), text));
        payload = rest;
    }
    assert_eq!(
        text_list,
        [
            (json!("a.md"), "edit của a".to_owned()),
            (json!("b.md"), "edit b".to_owned())
        ],
        "each text belongs to its file"
    );
    assert!(payload.is_empty(), "the lengths should cover the payload");
}

/// - Changes of the folder, menu commands, and the wish to close reach the page that listens,
///   until its stream closes
///
/// # Example
/// - Input: another program writes `new.md`
/// - Output: logs `notice_received` with `new.md` in its list
#[test]
fn notices_reach_the_page() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let is_heard = bench.bridge.send_notice("main", &Notice::CloseRequested);
    assert!(!is_heard, "nobody listens yet");
    let missing_channel = page.refusal("notices", Value::Null);
    assert_eq!(missing_channel, "bad_call", "a stream needs a channel");
    page.listen();
    let (folder, number) = bench.open_folder(&page, "site");
    bench.wait_for_notice("folder_changed", |notice| {
        notice["path_list"].is_null() && notice["folder_number"] == number
    });
    fs::write(folder.join("new.md"), "new").expect("another program should write");
    let notice = bench.wait_for_notice("folder_changed", |notice| {
        notice["path_list"]
            .as_array()
            .is_none_or(|path_list| path_list.contains(&json!("new.md")))
    });
    tracing::info!(%notice, "notice_received");

    let command = MenuCommand::Find;
    let is_heard = bench
        .bridge
        .send_notice("main", &Notice::MenuCommand { command });
    assert!(is_heard, "the page listens");
    let notice = bench.wait_for_notice("menu_command", |_| true);
    assert_eq!(notice["command"], "find", "the command arrives");

    let long_notice = Notice::FolderChanged {
        folder_number: 99,
        path_list: Some(vec!["a long name.md".to_owned(); 1_000]),
    };
    assert!(bench.bridge.send_notice("main", &long_notice), "it is sent");
    let notice = bench.wait_for_notice("folder_changed", |notice| notice["folder_number"] == 99);
    assert!(notice["path_list"].is_null(), "a long list is left out");

    page.call(
        "close_stream",
        json!({ "stream_number": CHANNEL_NUMBER }),
        b"",
    )
    .expect("the stream should close");
    let is_heard = bench.bridge.send_notice("main", &Notice::CloseRequested);
    assert!(!is_heard, "a closed stream takes nothing");
    page.listen();
    page.call("load_window", Value::Null, b"")
        .expect("the page should start again");
    let is_heard = bench.bridge.send_notice("main", &Notice::CloseRequested);
    assert!(!is_heard, "the streams of the page before are closed");
    page.call("close_window", Value::Null, b"")
        .expect("the window should close");
    let closed_list = bench.operator.closed_window_list.lock();
    let closed_list = closed_list.expect("the lock should be whole");
    assert_eq!(*closed_list, ["main"], "the program closes the window");
}

/// - The watch of a folder ends with its window
///
/// # Example
/// - Input: a write into the folder of a closed window
/// - Output: no notice
#[test]
fn closed_window_hears_nothing() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    page.listen();
    let (folder, _) = bench.open_folder(&page, "site");
    bench.wait_for_notice("folder_changed", |notice| notice["path_list"].is_null());
    bench.bridge.remove_window("main");
    // What was already on its way may still arrive
    std::thread::sleep(QUIET_WAIT);
    let late_count = bench.message_receiver.try_iter().count();
    fs::write(folder.join("new.md"), "new").expect("another program should write");
    let notice = bench.message_receiver.recv_timeout(QUIET_WAIT);
    tracing::info!(late_count, ?notice, "window_closed");
    assert!(notice.is_err(), "the watch should have ended");
}

/// - The folder is listed, a picture is read, a link is followed, and a page opens
///
/// # Example
/// - Input: `a.md` with a picture in `img/`
/// - Output: `image/png`, and the bytes of the picture
#[test]
fn folder_picture_link_and_page() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, number) = bench.open_folder(&page, "site");
    fs::create_dir(folder.join("img")).expect("the folder should be made");
    fs::write(folder.join("img/b c.png"), PNG_CONTENT).expect("a picture is written");
    let (listing, _) = page
        .call(
            "list_folder",
            json!({ "folder_number": number, "path": "" }),
            b"",
        )
        .expect("the folder should be listed");
    assert_eq!(
        listing,
        json!({
            "entry_list": [
                { "name": "a.md", "kind": "file", "is_link": false },
                { "name": "img", "kind": "folder", "is_link": false },
            ],
            "skipped_count": 0,
            "is_cut": false,
        }),
        "the listing should name both entries"
    );
    let link_args = json!({ "folder_number": number, "path": "a.md", "link": "img/b c.png" });
    let (head, content) = page
        .call("read_image", link_args.clone(), b"")
        .expect("the picture should be read");
    assert_eq!(head["media_type"], "image/png", "the kind is found");
    assert_eq!(content, PNG_CONTENT, "the payload is the picture");
    let (path, _) = page
        .call("resolve_link", link_args, b"")
        .expect("the link should be followed");
    assert_eq!(path, "img/b c.png", "the link names an entry");
    page.call(
        "open_in_browser",
        json!({ "title": "a.md", "page_light": false }),
        b"<h1>Notes</h1>",
    )
    .expect("the page should open");
    let copy_count = fs::read_dir(bench.root.join("copies"))
        .expect("the copies have a folder")
        .count();
    assert_eq!(copy_count, 1, "one copy was written");
}

/// - Creates, renames, moves, counts, and deletes in the open folder, and never replaces what is there
/// - A delete goes to a trash folder of the test, not to the one of the operator
///
/// # Example
/// - Input: a folder with `a.md`
/// - Output: the run logs `entries_changed`, and the trash of the test holds the folder `drafts`
#[test]
fn file_actions_change_the_folder() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, number) = bench.open_folder(&page, "site");
    let entry = |path: &str| json!({ "folder_number": number, "path": path });
    let act = |name: &str, args: Value| {
        page.call(name, args, b"")
            .unwrap_or_else(|err| panic!("{name} should work: {err}"))
            .0
    };
    act("prepare_quick_open", json!({ "folder_number": number }));
    act("create_folder", entry("drafts"));
    act("create_file", entry("drafts/new.md"));
    assert_eq!(
        page.refusal("create_file", entry("a.md")),
        "already_exists",
        "a file is never replaced"
    );
    let rename = |path: &str, new_name: &str| json!({ "folder_number": number, "path": path, "new_name": new_name });
    let new_path = act("rename_entry", rename("drafts/new.md", "one.md"));
    assert_eq!(new_path, "drafts/one.md", "the answer is the new path");
    assert_eq!(
        page.refusal("rename_entry", rename("a.md", "../b.md")),
        "bad_path",
        "a name is no path"
    );
    let move_args = |path: &str, target_path: &str| json!({ "folder_number": number, "path": path, "target_path": target_path });
    let new_path = act("move_entry", move_args("a.md", "drafts"));
    assert_eq!(new_path, "drafts/a.md", "the answer is the new path");
    assert_eq!(
        page.refusal("move_entry", move_args("drafts", "drafts")),
        "into_itself",
        "a folder stays out of itself"
    );
    act("prepare_quick_open", json!({ "folder_number": number }));
    let query = json!({ "folder_number": number, "text": "one" });
    let found = act("find_files", query);
    assert_eq!(
        found["file_list"][0]["path"], "drafts/one.md",
        "quick open knows the new name"
    );
    let measure = act("measure_entry", entry("drafts"));
    assert_eq!(
        measure,
        json!({ "kind": "folder", "is_link": false, "item_count": 2, "is_cut": false }),
        "the question before a delete can name the size"
    );
    let text = fs::read_to_string(folder.join("drafts/a.md")).expect("the file moved");
    let removal = act("delete_entry", entry("drafts"));
    tracing::info!(%measure, %removal, "entries_changed");
    assert_eq!(text, "text of site", "a move keeps the text");
    assert_eq!(removal, "trashed", "a local delete goes to the trash");
    assert!(!folder.join("drafts").exists(), "the folder is gone");
    let trashed_count = fs::read_dir(bench.root.join("trash"))
        .expect("the trash of the test should be used")
        .count();
    assert_eq!(trashed_count, 1, "the trash holds the folder");
    assert_eq!(
        page.refusal("delete_entry", entry("")),
        "bad_path",
        "the open folder itself stays"
    );
}

/// - An open dialog holds up neither the window's thread nor another call, and cancels when it
///   goes away
///
/// # Example
/// - Input: `pick_folder`, whose dialog stays open, then `load_window`
/// - Output: `load_window` is answered first
#[test]
fn slow_call_holds_up_nothing() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    *bench.operator.is_slow.lock().expect("the lock is whole") = true;
    std::thread::scope(|scope| {
        let waiting = scope.spawn(|| page.call("pick_folder", Value::Null, b""));
        let start = page.call("load_window", Value::Null, b"");
        assert!(start.is_ok(), "another call is answered meanwhile");
        let deadline = Instant::now() + NOTICE_WAIT;
        let dialog = loop {
            let dialog = bench
                .operator
                .open_dialog_list
                .lock()
                .expect("the lock should be whole")
                .pop();
            if let Some(dialog) = dialog {
                break dialog;
            }
            assert!(Instant::now() < deadline, "the dialog should open");
            std::thread::sleep(Duration::from_millis(5));
        };
        assert!(!waiting.is_finished(), "the first call still waits");
        drop(dialog);
        let answer = waiting.join().expect("the call should not panic");
        tracing::info!(?answer, "dialog_closed");
        assert_eq!(
            answer,
            Ok((Value::Null, Vec::new())),
            "it counts as cancelled"
        );
    });
}

/// - A text of 10 MB travels as raw bytes, and the program can wait for its save
/// - Logs how long each way takes
///
/// # Example
/// - Input: a file of 10 MB
/// - Output: logs `large_text_moved open_ms=… save_ms=…`
#[test]
fn large_text_travels_raw() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, number) = bench.open_folder(&page, "site");
    let content = "0123456789abcde\n".repeat(LARGE_BYTE_COUNT / 16);
    fs::write(folder.join("a.md"), &content).expect("a large file is written");
    let start = Instant::now();
    let args = json!({ "folder_number": number, "path": "a.md" });
    let (head, mut text) = page.call("open_file", args, b"").expect("it should open");
    let open_ms = start.elapsed().as_millis();
    assert!(text == content.as_bytes(), "the whole text should arrive");
    text[0] = b'X';
    let start = Instant::now();
    page.call(
        "save_file",
        edit_args(&number, &head["load_number"], 1),
        &text,
    )
    .expect("it should be saved");
    let save_ms = start.elapsed().as_millis();
    tauri::async_runtime::block_on(bench.bridge.wait_for_saves());
    tracing::info!(open_ms, save_ms, "large_text_moved");
    let saved = fs::read(folder.join("a.md")).expect("the file should be there");
    assert!(saved == text, "the whole edit should be in the file");
}

/// - A call still works when Tauri falls back to a list of numbers, and any other body is refused
///
/// # Example
/// - Input: the packet of `load_window` as `[4,0,0,0,110,117,108,108]`
/// - Output: the same answer as for raw bytes
#[test]
fn packet_may_come_as_numbers() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let header_list = [("Folio-Secret", page.secret.as_str())];
    let packet = json!(join_packet(&Value::Null, b""));
    let (start, _) = page
        .send("load_window", &header_list, packet.into())
        .expect("the numbers should be read");
    tracing::info!(%start, "window_loaded");
    assert_eq!(start["font"], "JetBrains Mono", "the default font is given");
    for body in [
        json!({ "path": "a" }).into(),
        vec![1, 2].into(),
        vec![9, 0, 0, 0, 1].into(),
        join_packet(&json!({ "path": 1 }), b"").into(),
        join_packet(&Value::Null, b"more").into(),
    ] {
        let answer = page.send("load_window", &header_list, body);
        let err = answer.expect_err("a broken packet is refused");
        assert_eq!(err["kind"], "bad_call", "it does not fit the contract");
    }
}
