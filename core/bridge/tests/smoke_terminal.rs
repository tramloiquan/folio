//! smoke_terminal.rs — runs shells through the bridge, the way a window page does
//! - The shells are a real bash with a temporary home, so no file of the operator is read

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        Arc, Mutex,
        mpsc::{Receiver, channel},
    },
    thread,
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
use browser_copies::{BrowserCopies, Opener};
use documents::RecoveryStore;
use settings::SettingsStore;
use ssh_connection::{SshFiles, SshOptions};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Long enough for a slow machine; a message normally takes a tenth of a second
const NOTICE_WAIT: Duration = Duration::from_secs(20);

/// Long enough to see that a terminal waits, far longer than the 4 ms that it gathers output
const STALL_WAIT: Duration = Duration::from_millis(800);

/// The channel of the terminal of the first test page
const TERMINAL_CHANNEL: u32 = 20;

/// The channel of the terminal of the second test page
const OTHER_TERMINAL_CHANNEL: u32 = 21;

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

    /// - Sends keys to a shell, which must be taken
    ///
    /// # Arguments
    /// - `terminal_number`: the shell
    /// - `keys`: the keys
    ///
    /// # Example
    /// - Input: `ls` and Enter
    /// - Output: the shell runs `ls`
    fn type_keys(&self, terminal_number: &Value, keys: &str) {
        let args = json!({ "terminal_number": terminal_number });
        self.call("send_terminal_keys", args, keys.as_bytes())
            .expect("the shell should take the keys");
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

    /// - Reads a terminal until its output holds a text, and confirms each piece
    ///
    /// # Arguments
    /// - `page`: the page of the terminal
    /// - `channel`: its channel
    /// - `terminal_number`: its number
    /// - `wanted`: the text to wait for
    ///
    /// # Returns
    /// - everything that was read
    ///
    /// # Example
    /// - Input: a shell that was told to `echo ready`
    /// - Output: the output up to `ready`
    fn read_until(
        &self,
        page: &Page,
        channel: u32,
        terminal_number: &Value,
        wanted: &str,
    ) -> String {
        let mut text = String::new();
        while !text.contains(wanted) {
            let message = self
                .next_on(channel, NOTICE_WAIT)
                .unwrap_or_else(|| panic!("{wanted:?} should arrive, after {text:?}"));
            assert_eq!(message["kind"], "output", "the shell should run: {text:?}");
            text.push_str(&decode_output(&message));
            let args = json!({ "terminal_number": terminal_number, "message_count": 1 });
            page.call("confirm_terminal_output", args, b"")
                .expect("the output should be confirmed");
        }
        text
    }

    /// - Starts a terminal in the open folder of a page, and gives its number
    ///
    /// # Arguments
    /// - `page`: the page
    /// - `folder_number`: its folder
    /// - `channel`: the channel of the terminal
    ///
    /// # Returns
    /// - the number of the terminal
    ///
    /// # Example
    /// - Input: an open folder
    /// - Output: `1`
    fn open_terminal(&self, page: &Page, folder_number: &Value, channel: u32) -> Value {
        let args = json!({
            "folder_number": folder_number,
            "row_count": 24,
            "column_count": 200,
        });
        // A shell that was ended on this channel may have left output that nobody read
        while self.next_on(channel, Duration::ZERO).is_some() {}
        page.stream("open_terminal", args, channel)
            .expect("the terminal should open");
        let started = self
            .next_on(channel, NOTICE_WAIT)
            .expect("the terminal should start");
        assert_eq!(started["kind"], "started", "the first message says so");
        assert_eq!(
            started["host"],
            Value::Null,
            "the shell runs on this computer"
        );
        started["terminal_number"].clone()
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

/// - Reads the bytes of an `output` message as text
///
/// # Arguments
/// - `message`: the message
///
/// # Returns
/// - the text, with unreadable bytes replaced
///
/// # Example
/// - Input: `{"kind":"output","data":"aGk="}`
/// - Output: `hi`
fn decode_output(message: &Value) -> String {
    let data = message["data"].as_str().expect("output holds data");
    let bytes = STANDARD.decode(data).expect("the data is base64");
    String::from_utf8_lossy(&bytes).into_owned()
}

/// - Tells whether a process still runs
///
/// # Arguments
/// - `process_number`: the number of the process
///
/// # Returns
/// - whether a signal could reach it
///
/// # Example
/// - Input: the number of a shell that has ended
/// - Output: `false`
fn is_running(process_number: &str) -> bool {
    Command::new("/bin/kill")
        .args(["-0", process_number])
        .stderr(Stdio::null())
        .status()
        .expect("kill should run")
        .success()
}

/// - Starts a `sleep` in a shell and in its background, and gives the numbers of all three
///
/// # Arguments
/// - `bench`: the program
/// - `page`: the page of the terminal
/// - `channel`: its channel
/// - `terminal_number`: its number
///
/// # Returns
/// - the numbers of the shell and of its job
///
/// # Example
/// - Input: a new terminal
/// - Output: two numbers of running processes
fn start_job(bench: &Bench, page: &Page, channel: u32, terminal_number: &Value) -> Vec<String> {
    page.type_keys(terminal_number, "sleep 60 & echo job:$$:$! r$((6*7))\r");
    // `r42` is in the answer alone; the echo of the typed line holds the sum
    let text = bench.read_until(page, channel, terminal_number, "r42");
    let answer = text.rsplit("job:").next().expect("a split gives a part");
    let number_list: Vec<String> = answer
        .split(' ')
        .next()
        .expect("a split gives a part")
        .split(':')
        .map(str::to_owned)
        .collect();
    assert_eq!(
        number_list.len(),
        2,
        "the shell prints its number and the job's: {text:?}"
    );
    assert!(
        number_list.iter().all(|number| is_running(number)),
        "the shell and its job should run"
    );
    number_list
}

/// - Waits for processes to end
///
/// # Arguments
/// - `number_list`: the numbers of the processes
///
/// # Returns
/// - whether all of them ended in time
///
/// # Example
/// - Input: the processes of a closed terminal
/// - Output: `true`
fn wait_for_end(number_list: &[String]) -> bool {
    let deadline = Instant::now() + NOTICE_WAIT;
    while number_list.iter().any(|number| is_running(number)) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    !number_list.iter().any(|number| is_running(number))
}

//////////////////////////////////////////////////////////////////////
// TERMINAL TESTS
//////////////////////////////////////////////////////////////////////

/// - A shell runs in the open folder, takes keys and a new size, and says how it ended
///
/// # Example
/// - Input: a command, a resize, and `exit 3`
/// - Output: the run logs `terminal_used`
#[test]
fn terminal_runs_in_the_folder() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (folder, number) = bench.open_folder(&page, "site");
    let terminal = bench.open_terminal(&page, &number, TERMINAL_CHANNEL);
    page.type_keys(&terminal, "echo \"$((6*7)) in $(pwd -P)\"\r");
    let wanted = format!("42 in {}", folder.display());
    bench.read_until(&page, TERMINAL_CHANNEL, &terminal, &wanted);
    let size = json!({ "terminal_number": terminal, "row_count": 31, "column_count": 101 });
    page.call("resize_terminal", size, b"")
        .expect("the shell should take the size");
    page.type_keys(&terminal, "stty size\r");
    bench.read_until(&page, TERMINAL_CHANNEL, &terminal, "31 101");
    let no_size = json!({ "terminal_number": terminal, "row_count": 0, "column_count": 80 });
    assert_eq!(
        page.refusal("resize_terminal", no_size),
        "bad_call",
        "no screen of no row"
    );
    page.type_keys(&terminal, "exit 3\r");
    let end = loop {
        let message = bench
            .next_on(TERMINAL_CHANNEL, NOTICE_WAIT)
            .expect("the shell should say that it ended");
        if message["kind"] != "output" {
            break message;
        }
    };
    tracing::info!(end = %end, "terminal_used");
    assert_eq!(
        end,
        json!({ "kind": "exited", "exit_code": 3 }),
        "the exit code"
    );
    let args = json!({ "terminal_number": terminal });
    let err = page
        .call("send_terminal_keys", args, b"a")
        .expect_err("an ended shell takes no key");
    assert_eq!(err["kind"], "terminal_gone", "the shell is gone");
}

/// - The page learns whether a program runs in front of the shell, which it asks before it closes
///   the terminal tab, and another window cannot ask
///
/// # Example
/// - Input: the prompt, `sleep 3191`, then `Ctrl+C`
/// - Output: `false`, `true`, and `false`, and `terminal_gone` for the other window
#[test]
fn terminal_says_whether_a_program_runs() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (page, other) = (bench.open_window("main"), bench.open_window("other"));
    let (_, number) = bench.open_folder(&page, "site");
    let terminal = bench.open_terminal(&page, &number, TERMINAL_CHANNEL);
    page.type_keys(&terminal, "echo ready-$((2+3))\r");
    bench.read_until(&page, TERMINAL_CHANNEL, &terminal, "ready-5");
    let args = json!({ "terminal_number": terminal });
    let ask = || {
        page.call("is_terminal_busy", args.clone(), b"")
            .expect("the page should learn whether a program runs")
            .0
    };
    assert_eq!(ask(), json!(false), "a shell at its prompt runs no program");
    page.type_keys(&terminal, "sleep 3191\r");
    let start = Instant::now();
    while ask() != json!(true) && start.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    let is_busy = ask();
    tracing::info!(is_busy = %is_busy, "program_in_front");
    assert_eq!(
        is_busy,
        json!(true),
        "sleep 3191 runs in front of the shell"
    );
    page.type_keys(&terminal, "\u{3}");
    let start = Instant::now();
    while ask() != json!(false) && start.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(
        ask(),
        json!(false),
        "the shell is in front again after Ctrl+C"
    );
    assert_eq!(
        other.refusal("is_terminal_busy", args.clone()),
        "terminal_gone",
        "another window cannot ask"
    );
}

/// - No window types into, resizes, or ends the shell of another window
///
/// # Example
/// - Input: the number of the first window's shell, sent by the second window
/// - Output: `terminal_gone`, and the shell of the first window still answers
#[test]
fn window_reaches_only_its_own_shell() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (first, second) = (bench.open_window("main"), bench.open_window("other"));
    let (_, first_number) = bench.open_folder(&first, "site");
    let (_, second_number) = bench.open_folder(&second, "private");
    let first_terminal = bench.open_terminal(&first, &first_number, TERMINAL_CHANNEL);
    let args = json!({ "terminal_number": first_terminal });
    let err = second
        .call("send_terminal_keys", args.clone(), b"exit\r")
        .expect_err("another window has no such shell");
    assert_eq!(err["kind"], "terminal_gone", "the keys are refused");
    let second_terminal = bench.open_terminal(&second, &second_number, OTHER_TERMINAL_CHANNEL);
    assert_ne!(
        first_terminal, second_terminal,
        "each shell has its own number"
    );
    let size = json!({ "terminal_number": first_terminal, "row_count": 9, "column_count": 9 });
    assert_eq!(
        second.refusal("resize_terminal", size),
        "terminal_gone",
        "no resize"
    );
    let confirm = json!({ "terminal_number": first_terminal, "message_count": 5 });
    second
        .call("confirm_terminal_output", confirm, b"")
        .expect("a confirmation of a shell that is not there changes nothing");
    second
        .call(
            "close_stream",
            json!({ "stream_number": TERMINAL_CHANNEL }),
            b"",
        )
        .expect("a stream the window does not have is closed already");
    first.type_keys(&first_terminal, "echo still-$((1+1))\r");
    bench.read_until(&first, TERMINAL_CHANNEL, &first_terminal, "still-2");
    let folder_of_other = json!({
        "folder_number": first_number,
        "row_count": 24,
        "column_count": 80,
    });
    let err = second
        .stream("open_terminal", folder_of_other, OTHER_TERMINAL_CHANNEL)
        .expect_err("the folder of another window is not open here");
    assert_eq!(err["kind"], "folder_not_open", "no shell in another folder");
    tracing::info!("shells_kept_apart");
    tauri::async_runtime::block_on(bench.bridge.close_connections());
}

/// - Each way a shell's window can lose it ends the shell and the job it started: a closed stream,
///   a second shell, another folder, a reloaded page, a closed window, and the end of the program
///
/// # Example
/// - Input: a shell with `sleep 60` in its background, six times
/// - Output: the run logs `shells_ended`
#[test]
fn lost_shell_leaves_no_process() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (_, number) = bench.open_folder(&page, "site");
    let start = |page: &Page, number: &Value| {
        let terminal = bench.open_terminal(page, number, TERMINAL_CHANNEL);
        start_job(&bench, page, TERMINAL_CHANNEL, &terminal)
    };

    let process_list = start(&page, &number);
    let stream = json!({ "stream_number": TERMINAL_CHANNEL });
    page.call("close_stream", stream, b"")
        .expect("the stream should close");
    assert!(
        !is_running(&process_list[0]),
        "the shell has ended when the call returns"
    );
    assert!(
        wait_for_end(&process_list),
        "a closed stream ends the shell"
    );

    let process_list = start(&page, &number);
    bench.open_terminal(&page, &number, OTHER_TERMINAL_CHANNEL);
    assert!(wait_for_end(&process_list), "a second shell ends the first");

    let process_list = start(&page, &number);
    let (_, number) = bench.open_folder(&page, "other");
    assert!(wait_for_end(&process_list), "another folder ends the shell");

    let process_list = start(&page, &number);
    page.call("load_window", Value::Null, b"")
        .expect("the page should start again");
    assert!(wait_for_end(&process_list), "a new page ends the shell");

    let process_list = start(&page, &number);
    bench.bridge.remove_window("main");
    assert!(
        wait_for_end(&process_list),
        "a closed window ends the shell"
    );

    let page = bench.open_window("last");
    let (_, number) = bench.open_folder(&page, "site");
    let process_list = start(&page, &number);
    tauri::async_runtime::block_on(bench.bridge.close_connections());
    assert!(
        !is_running(&process_list[0]),
        "the program waits for the shell to end"
    );
    assert!(
        wait_for_end(&process_list),
        "the end of the program ends the shell"
    );
    tracing::info!("shells_ended");
}

/// - A shell that prints much waits once 32 messages are unconfirmed, and goes on when the page
///   confirms; nothing is lost
///
/// # Example
/// - Input: 2,000,000 letters that the page does not confirm at first
/// - Output: the run logs `terminal_waited message_count=32`
#[test]
fn output_waits_for_the_page() {
    sysconf::init_logging();
    let bench = Bench::new();
    let page = bench.open_window("main");
    let (_, number) = bench.open_folder(&page, "site");
    let terminal = bench.open_terminal(&page, &number, TERMINAL_CHANNEL);
    page.type_keys(
        &terminal,
        "head -c 2000000 /dev/zero | tr '\\0' '\\132'; exit\r",
    );
    let mut message_list = Vec::new();
    while let Some(message) = bench.next_on(TERMINAL_CHANNEL, STALL_WAIT) {
        message_list.push(message);
    }
    tracing::info!(message_count = message_list.len(), "terminal_waited");
    assert_eq!(message_list.len(), 32, "the core stops at the limit");
    let mut letter_count = 0;
    let mut unconfirmed_count = message_list.len();
    let mut end = None;
    for message in message_list {
        letter_count += decode_output(&message).matches('Z').count();
    }
    while end.is_none() {
        let confirm = json!({ "terminal_number": terminal, "message_count": unconfirmed_count });
        page.call("confirm_terminal_output", confirm, b"")
            .expect("the output should be confirmed");
        let message = bench
            .next_on(TERMINAL_CHANNEL, NOTICE_WAIT)
            .expect("the output should go on");
        if message["kind"] == "output" {
            letter_count += decode_output(&message).matches('Z').count();
            unconfirmed_count = 1;
        } else {
            end = Some(message);
        }
    }
    assert_eq!(letter_count, 2_000_000, "every letter arrives");
    let end = end.expect("the shell ended");
    assert_eq!(end["kind"], "exited", "the end comes after the output");
}
