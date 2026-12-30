//! smoke_notebook.rs — runs a notebook through the bridge, the way a window page does
//! - The project is a throwaway one in a temporary folder, and its Python is a real one

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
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

/// The channel of the notices of a page
const NOTICE_CHANNEL: u32 = 10;

/// The channel of the notebook of a page
const NOTEBOOK_CHANNEL: u32 = 20;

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

/// - Runs uv in a folder, as the operator would
///
/// # Arguments
/// - `folder`: the folder
/// - `word_list`: the words after `uv`
///
/// # Example
/// - Input: `["venv", "--offline"]`
/// - Output: a `.venv` in the folder
fn run_uv(folder: &Path, word_list: &[&str]) {
    let output = Command::new("uv")
        .args(word_list)
        .current_dir(folder)
        .env_remove("VIRTUAL_ENV")
        .output()
        .expect("uv should run");
    assert!(
        output.status.success(),
        "uv should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// - Reads the events of a notebook until one of a kind
///
/// # Arguments
/// - `page`: the page
/// - `notebook`: the arguments that name the notebook
/// - `kind`: the kind of the last event to read
///
/// # Returns
/// - every event up to the batch that holds it
///
/// # Example
/// - Input: a run of `print(1)`, and `run_done`
/// - Output: `ready`, `run_started`, `output`, and `run_done`
fn read_until(page: &Page, notebook: &Value, kind: &str) -> Vec<Value> {
    let mut event_list: Vec<Value> = Vec::new();
    while !event_list.iter().any(|event| event["kind"] == kind) {
        let (batch, _) = page
            .call("read_notebook_events", notebook.clone(), b"")
            .expect("the notebook should be open");
        event_list.extend(batch.as_array().cloned().unwrap_or_default());
    }
    event_list
}

/// - Runs one cell of a notebook to its end
///
/// # Arguments
/// - `page`: the page
/// - `notebook`: the arguments that name the notebook
/// - `code`: the code of the cell
///
/// # Returns
/// - the text that it printed
///
/// # Example
/// - Input: `print(1)`
/// - Output: `1` and a line break
fn run_cell(page: &Page, notebook: &Value, code: &str) -> String {
    let mut args = notebook.clone();
    args["cell_id"] = json!("cell-1");
    page.call("run_notebook_cell", args, code.as_bytes())
        .expect("the cell should be queued");
    read_until(page, notebook, "run_done")
        .iter()
        .filter_map(|event| event["output"]["text"].as_str())
        .collect()
}

//////////////////////////////////////////////////////////////////////
// BRIDGE TESTS
//////////////////////////////////////////////////////////////////////

/// - A notebook runs in the nearest environment, then in the picked one, and its Python ends with
///   its stream
/// - Opening and searching start nothing
///
/// # Example
/// - Input: an environment in the opened folder and one in the notebook's folder
/// - Output: the run logs `notebook_run` with the states of the chip
#[test]
fn notebook_runs_where_the_operator_picks() {
    sysconf::init_logging();
    if Command::new("uv").arg("--version").output().is_err() {
        tracing::warn!(test = "notebook_runs", reason = "no_uv", "test_skipped");
        return;
    }
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, folder_number) = bench.open_folder(&page, "research");
    fs::create_dir(folder.join("daily")).expect("the folder should be made");
    for place in [folder.clone(), folder.join("daily")] {
        run_uv(&place, &["venv", "--offline"]);
    }
    page.stream("notices", Value::Null, NOTICE_CHANNEL)
        .expect("the notices should open");
    let entry = json!({ "folder_number": folder_number, "path": "daily/a.ipynb" });
    page.stream("open_notebook", entry, NOTEBOOK_CHANNEL)
        .expect("the notebook should open");
    let started = bench
        .next_on(NOTEBOOK_CHANNEL, NOTICE_WAIT)
        .expect("the notebook should say its number");
    let notebook = json!({ "notebook_number": started["notebook_number"] });
    let (search, _) = page
        .call("search_notebook_environments", notebook.clone(), b"")
        .expect("the search should work");
    assert_eq!(search["used_folder"], "daily", "the nearest is used");
    assert_eq!(
        search["environment_list"].as_array().map(Vec::len),
        Some(2),
        "both should be listed"
    );
    assert!(
        !folder.join("../bytecode").exists(),
        "no Python should have started"
    );

    let code = "import os, sys\nprint(os.getpid(), \
                [p for p in sys.path if '.venv' in p][0], sep='\\n')";
    let near_text = run_cell(&page, &notebook, code);
    assert!(
        near_text.contains("/research/daily/.venv/"),
        "the first run is in the nearest one: {near_text}"
    );
    let mut pick = notebook.clone();
    pick["environment_folder"] = json!("");
    page.call("pick_notebook_environment", pick, b"")
        .expect("the other one should be picked");
    let event_list = read_until(&page, &notebook, "ended");
    assert_eq!(
        event_list.last().map(|event| event["end"]["kind"].clone()),
        Some(json!("stopped")),
        "the Python of the old one should end"
    );
    let far_text = run_cell(&page, &notebook, code);
    assert!(
        far_text.contains("/research/.venv/"),
        "the next run is in the picked one: {far_text}"
    );
    let (search, _) = page
        .call("restart_notebook_python", notebook.clone(), b"")
        .expect("the Python should restart");
    assert_eq!(search["used_folder"], "", "the pick should be remembered");
    read_until(&page, &notebook, "restarted");

    let mut state_list = Vec::new();
    while let Some(notice) = bench.next_on(NOTICE_CHANNEL, Duration::from_millis(300)) {
        if notice["kind"] == "notebook_python_changed" {
            state_list.push(notice["state"].as_str().unwrap_or_default().to_owned());
        }
    }
    let kernel_id = run_cell(&page, &notebook, "import os\nprint(os.getpid())");
    page.call(
        "close_stream",
        json!({ "stream_number": NOTEBOOK_CHANNEL }),
        b"",
    )
    .expect("the notebook should close");
    let is_left = Command::new("/bin/kill")
        .args(["-0", kernel_id.trim()])
        .output()
        .is_ok_and(|output| output.status.success());
    tracing::info!(?state_list, is_left, "notebook_run");
    for state in ["starting", "idle", "busy", "stopped"] {
        assert!(
            state_list.iter().any(|one| one == state),
            "the chip should hear {state}: {state_list:?}"
        );
    }
    assert!(!is_left, "the Python should end with its notebook");
    assert_eq!(
        page.refusal("read_notebook_events", notebook),
        "notebook_gone",
        "a closed notebook has no events"
    );
}

/// - A call that fits no notebook of its window is refused before anything starts
///
/// # Example
/// - Input: a text file, a folder with no environment, another window, and a bad cell id
/// - Output: the run logs `notebook_refused`
#[test]
fn notebook_calls_are_checked() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, folder_number) = bench.open_folder(&page, "plain");
    let open = |path: &str| {
        let entry = json!({ "folder_number": folder_number, "path": path });
        page.stream("open_notebook", entry, NOTEBOOK_CHANNEL)
    };
    for (path, kind) in [("a.md", "not_a_notebook"), ("../a.ipynb", "bad_path")] {
        let refusal = open(path).expect_err("the path should be refused");
        assert_eq!(refusal["kind"], kind, "the refusal of {path}");
    }
    open("a.IPYNB").expect("any letter case should open");
    let started = bench
        .next_on(NOTEBOOK_CHANNEL, NOTICE_WAIT)
        .expect("the notebook should say its number");
    let notebook = json!({ "notebook_number": started["notebook_number"] });
    let (search, _) = page
        .call("search_notebook_environments", notebook.clone(), b"")
        .expect("the search should work");
    assert_eq!(
        search["fix"],
        json!({ "command": "uv_venv", "folder": "" }),
        "the command that makes one should be named"
    );
    let mut run = notebook.clone();
    run["cell_id"] = json!("a1");
    assert_eq!(
        page.refusal("run_notebook_cell", run.clone()),
        "no_environment",
        "nothing should run without one"
    );
    run["cell_id"] = json!("a 1");
    assert_eq!(
        page.refusal("run_notebook_cell", run),
        "bad_call",
        "a text with a space is no id"
    );
    let mut pick = notebook.clone();
    pick["environment_folder"] = json!("elsewhere");
    assert_eq!(
        page.refusal("pick_notebook_environment", pick),
        "environment_gone",
        "only what the search found can be picked"
    );
    let other_page = bench.open_window("other");
    assert_eq!(
        other_page.refusal("search_notebook_environments", notebook),
        "notebook_gone",
        "another window should not reach it"
    );
    tracing::info!("notebook_refused");
    assert!(
        !folder.join(".venv").exists(),
        "no environment should be made"
    );
}
