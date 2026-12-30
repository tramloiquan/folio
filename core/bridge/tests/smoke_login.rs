//! smoke_login.rs — logs a window in to the test servers through the bridge, as a page does
//! - Windows are Tauri's test windows; the SSH program, the servers, and the files are real
//! - Every SSH file sits in a temporary folder, so no test touches the operator's `~/.ssh`
//! - A test that needs the servers skips itself while their keys in `sysconf/.env` are empty

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::VecDeque,
    fs,
    path::PathBuf,
    process::Command,
    sync::{
        Mutex, PoisonError,
        mpsc::{Receiver, channel},
    },
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tauri::{
    App, WebviewWindow, WebviewWindowBuilder,
    async_runtime::block_on,
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets},
    webview::InvokeRequest,
};
use tempfile::TempDir;
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{oneshot, watch},
};

use bridge::{Bridge, BridgeParts, FirstView, LocalShell, WindowHost};
use browser_copies::{BrowserCopies, Opener};
use documents::RecoveryStore;
use settings::SettingsStore;
use ssh_connection::{
    HostAddress, LoginEvent, Secret, ServerCommand, SshConnection, SshFiles, SshOptions,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The password helper of these tests, which answers the SSH program as Folio does
const HELPER_PROGRAM: &str = env!("CARGO_BIN_EXE_bridge_password_helper");

/// The channel of the notices of a test page
const NOTICE_CHANNEL: u32 = 12;

/// The channel of the first login of a test page
const LOGIN_CHANNEL: u32 = 13;

/// The channel of the second login of a test page
const RELOGIN_CHANNEL: u32 = 14;

/// The channel of the terminal of a test page
const TERMINAL_CHANNEL: u32 = 15;

/// The channel of the login of the second test page
const OTHER_LOGIN_CHANNEL: u32 = 17;

/// The channel of the PDF of the first test page
const PDF_CHANNEL: u32 = 18;

/// The channel of the PDF of the second test page
const OTHER_PDF_CHANNEL: u32 = 19;

/// The size of the PDF on the server, which is several pieces
const PDF_BYTE_COUNT: usize = 3_000_000;

/// The channel of a search of a test page
const SEARCH_CHANNEL: u32 = 16;

/// Long enough for a slow login; a login to the test server normally takes a second
const MESSAGE_WAIT: Duration = Duration::from_secs(40);

/// Long enough for any output of the setup commands
const MAX_OUTPUT: usize = 64 * 1024;

/// The smallest PNG file, one pixel, as base64, since a command takes no zero byte
const PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

/// The logins of these tests run one at a time, so the servers never see too many at once
static SERVER_ROOM: Mutex<()> = Mutex::new(());

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// The program, as far as the bridge sees it; no test opens a dialog
struct TestHost;

impl WindowHost for TestHost {
    fn pick_folder(&self, _: &str, answer: oneshot::Sender<Option<PathBuf>>) {
        let _ = answer.send(None);
    }

    fn open_window(&self, _: FirstView, answer: oneshot::Sender<()>) {
        drop(answer);
    }

    fn set_title(&self, _: &str, _: &str) {}

    fn close_window(&self, _: &str) {}
}

/// What the test servers need, read from `sysconf/.env`
struct Servers {
    port: String,
    jump_port: String,
    password: String,
}

impl Servers {
    /// - Reads the keys of the test servers
    ///
    /// # Arguments
    /// - `test`: the name of the test, for the skip line
    ///
    /// # Returns
    /// - the keys, or `None` when one is empty
    ///
    /// # Example
    /// - Input: a machine with an empty `.env`
    /// - Output: `None`, and the line `test_skipped`
    fn read(test: &str) -> Option<Self> {
        let key_list = [
            "FOLIO_TEST_SSH_PORT",
            "FOLIO_TEST_SSH_JUMP_PORT",
            "FOLIO_TEST_SSH_PASSWORD",
        ]
        .map(|key| sysconf::conf(key).ok().map(str::to_owned));
        if let [Some(port), Some(jump_port), Some(password)] = key_list {
            Some(Self {
                port,
                jump_port,
                password,
            })
        } else {
            tracing::warn!(test, reason = "no_test_servers", "test_skipped");
            None
        }
    }
}

/// One window with the secret of its page
struct Page {
    webview: WebviewWindow<MockRuntime>,
    secret: String,
}

impl Page {
    /// - Sends one call the way the page does
    ///
    /// # Arguments
    /// - `name`: the call
    /// - `args`: its arguments
    /// - `payload`: what follows them
    /// - `channel`: the channel of a stream, or `None` for a request
    ///
    /// # Returns
    /// - the answer and its payload, or the named error
    ///
    /// # Example
    /// - Input: `list_hosts`, `null`, nothing, and no channel
    /// - Output: `["web", "jump", "inner"]`
    fn send(
        &self,
        name: &str,
        args: &Value,
        payload: &[u8],
        channel: Option<u32>,
    ) -> Result<(Value, Vec<u8>), Value> {
        let channel_text = channel.map(|number| format!("__CHANNEL__:{number}"));
        let mut header_list = vec![("Folio-Secret", self.secret.clone())];
        header_list.extend(channel_text.map(|text| ("Folio-Channel", text)));
        let head = args.to_string();
        let length = u32::try_from(head.len()).expect("the head is short");
        let packet = [&length.to_le_bytes(), head.as_bytes(), payload].concat();
        let request = InvokeRequest {
            cmd: name.to_owned(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().expect("the address is valid"),
            body: InvokeBody::Raw(packet),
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
            InvokeResponseBody::Raw(packet) => {
                let (length, rest) = packet.split_first_chunk::<4>().expect("a length");
                let head_length = usize::try_from(u32::from_le_bytes(*length)).expect("it fits");
                let (head, payload) = rest.split_at(head_length);
                let head = serde_json::from_slice(head).expect("the head is JSON");
                (head, payload.to_owned())
            }
            InvokeResponseBody::Json(text) => panic!("the answer should be raw, not {text}"),
        })
    }

    /// - Sends a request that must work
    ///
    /// # Arguments
    /// - `name`: the request
    /// - `args`: its arguments
    ///
    /// # Returns
    /// - the answer and its payload
    ///
    /// # Example
    /// - Input: `open_remote_folder` with `~`
    /// - Output: the open folder
    fn call(&self, name: &str, args: Value) -> (Value, Vec<u8>) {
        self.send(name, &args, b"", None)
            .unwrap_or_else(|err| panic!("{name} should work, not fail with {err}"))
    }

    /// - Sends a call that must fail, and gives the kind of its error
    ///
    /// # Arguments
    /// - `name`: the call
    /// - `args`: its arguments
    /// - `payload`: what follows them
    /// - `channel`: the channel of a stream, or `None`
    ///
    /// # Returns
    /// - the `kind` of the error
    ///
    /// # Example
    /// - Input: `list_remote_folders` in a window that never logged in
    /// - Output: `not_connected`
    fn refusal(&self, name: &str, args: Value, payload: &[u8], channel: Option<u32>) -> String {
        let err = self
            .send(name, &args, payload, channel)
            .expect_err("the call should fail");
        err["kind"]
            .as_str()
            .expect("an error has a kind")
            .to_owned()
    }

    /// - Opens a stream
    ///
    /// # Arguments
    /// - `name`: the stream
    /// - `args`: its arguments
    /// - `channel`: the number of its channel
    ///
    /// # Example
    /// - Input: `log_in` with `web`, on channel 13
    /// - Output: the messages of the login arrive on channel 13
    fn open_stream(&self, name: &str, args: Value, channel: u32) {
        self.send(name, &args, b"", Some(channel))
            .unwrap_or_else(|err| panic!("{name} should open, not fail with {err}"));
    }
}

/// A program with real stores and SSH files in a temporary folder
struct Bench {
    app: App<MockRuntime>,
    bridge: Bridge,
    message_receiver: Receiver<(u32, Value)>,
    message_stash: VecDeque<(u32, Value)>,
    root: PathBuf,
    _temp: TempDir,
}

impl Bench {
    /// - Starts a program with no window, whose SSH settings name the test servers
    /// - `web` is the server, `jump` the jump host, and `inner` the server behind it
    /// - No key and no agent of the operator can be used
    ///
    /// # Arguments
    /// - `port`: the port of the server, which a test may replace by a relay
    /// - `jump_port`: the port of the jump host
    ///
    /// # Returns
    /// - the program
    ///
    /// # Example
    /// - Input: `2222` and `2223`
    /// - Output: a program whose `known_hosts` starts empty
    fn new(port: &str, jump_port: &str) -> Self {
        let temp = tempfile::tempdir().expect("a temporary folder should be made");
        let root = fs::canonicalize(temp.path()).expect("the folder should be there");
        let settings_path = root.join("ssh_config");
        fs::write(
            &settings_path,
            format!(
                "Host web\n  HostName 127.0.0.1\n  Port {port}\nHost jump\n  HostName 127.0.0.1\n  \
                 Port {jump_port}\nHost inner\n  HostName server\n  ProxyJump jump\nHost *\n  \
                 User folio\n  IdentityFile none\n  IdentityAgent none\n  IdentitiesOnly yes\n"
            ),
        )
        .expect("the settings should be written");
        let bridge = Bridge::new(BridgeParts {
            settings: SettingsStore::new(&root.join("settings")),
            recovery: RecoveryStore::new(&root.join("recovery")),
            browser_copies: BrowserCopies::new(&root.join("copies"), Opener::new("true")),
            opener: Opener::new("true"),
            ssh: SshOptions {
                helper_program: PathBuf::from(HELPER_PROGRAM),
                files: SshFiles::for_test(&root.join("known_hosts"), &settings_path)
                    .expect("a temporary path should be plain"),
            },
            local_shell: LocalShell::default(),
            trash_folder: Some(root.join("trash")),
            bytecode_folder: root.join("bytecode"),
            host: Box::new(TestHost),
        });
        let (message_sender, message_receiver) = channel();
        let app = mock_builder()
            .invoke_handler(bridge.invoke_handler())
            .channel_interceptor(move |_, callback, _, message| {
                let InvokeResponseBody::Json(text) = message else {
                    panic!("a message of a stream should be JSON");
                };
                assert!(
                    text.len() < 8_192,
                    "a message should go straight to the page"
                );
                let value = serde_json::from_str(text).expect("a message should be JSON");
                message_sender.send((callback.0, value)).is_ok()
            })
            .build(mock_context(noop_assets()))
            .expect("the test program should start");
        Self {
            app,
            bridge,
            message_receiver,
            message_stash: VecDeque::new(),
            root,
            _temp: temp,
        }
    }

    /// - Opens a window, and its stream of notices
    ///
    /// # Arguments
    /// - `label`: the name of the window
    ///
    /// # Returns
    /// - the page of the window
    ///
    /// # Example
    /// - Input: `main`
    /// - Output: a page whose notices arrive on channel 12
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
        let page = Page {
            webview: WebviewWindowBuilder::new(&self.app, label, Default::default())
                .build()
                .expect("the test window should open"),
            secret: secret.to_owned(),
        };
        page.call("load_window", Value::Null);
        page.open_stream("notices", Value::Null, NOTICE_CHANNEL);
        page
    }

    /// - Waits for the next message of one kind on one channel; the others wait their turn
    ///
    /// # Arguments
    /// - `channel`: the channel
    /// - `kind`: the kind
    ///
    /// # Returns
    /// - the message
    ///
    /// # Example
    /// - Input: channel 13 and `connected`
    /// - Output: `{"kind":"connected"}`
    fn wait_for(&mut self, channel: u32, kind: &str) -> Value {
        let is_wanted =
            |(number, message): &(u32, Value)| *number == channel && message["kind"] == kind;
        let deadline = Instant::now() + MESSAGE_WAIT;
        let stashed = self.message_stash.iter().position(is_wanted);
        match stashed.and_then(|place| self.message_stash.remove(place)) {
            Some((_, message)) => message,
            None => loop {
                let rest = deadline.saturating_duration_since(Instant::now());
                let pair = self
                    .message_receiver
                    .recv_timeout(rest)
                    .unwrap_or_else(|_| panic!("{kind} should arrive on channel {channel}"));
                if is_wanted(&pair) {
                    break pair.1;
                }
                self.message_stash.push_back(pair);
            },
        }
    }

    /// - Leads a login of the page to its end, trusting each host key and typing each password
    ///
    /// # Arguments
    /// - `page`: the page
    /// - `address`: the host to log in to
    /// - `channel`: the channel of this login
    /// - `password`: the password of every account
    ///
    /// # Returns
    /// - every message of the login, the last one included
    ///
    /// # Example
    /// - Input: `web`, a new known hosts file, and the password
    /// - Output: `started`, the progress, `host_key`, `secret`, and `connected`
    fn lead_login(
        &mut self,
        page: &Page,
        address: &str,
        channel: u32,
        password: &str,
    ) -> Vec<Value> {
        page.open_stream("log_in", json!({ "address": address }), channel);
        let mut message_list: Vec<Value> = Vec::new();
        while !message_list
            .last()
            .is_some_and(|message| message["kind"] == "connected" || message["kind"] == "failed")
        {
            let deadline = Instant::now() + MESSAGE_WAIT;
            let stashed = self
                .message_stash
                .iter()
                .position(|(number, _)| *number == channel);
            let message = match stashed.and_then(|place| self.message_stash.remove(place)) {
                Some((_, message)) => message,
                None => loop {
                    let rest = deadline.saturating_duration_since(Instant::now());
                    let (number, message) = self
                        .message_receiver
                        .recv_timeout(rest)
                        .expect("the login should go on in time");
                    if number == channel {
                        break message;
                    }
                    self.message_stash.push_back((number, message));
                },
            };
            let question = json!({ "question_number": message["question_number"] });
            if message["kind"] == "host_key" {
                page.call("trust_host_key", question);
            } else if message["kind"] == "secret" {
                page.send("answer_secret", &question, password.as_bytes(), None)
                    .expect("the password should be taken");
            }
            message_list.push(message);
        }
        tracing::info!(message_list = ?message_list, "login_led");
        message_list
    }
}

/// - Reads a terminal until its output holds a text, and confirms each piece
///
/// # Arguments
/// - `bench`: the program
/// - `page`: the page of the terminal
/// - `terminal_number`: its number
/// - `wanted`: the text to wait for
///
/// # Example
/// - Input: a shell that was told to `echo ready`
/// - Output: returns once `ready` has arrived
fn read_until(bench: &mut Bench, page: &Page, terminal_number: &Value, wanted: &str) {
    let mut text = String::new();
    while !text.contains(wanted) {
        let message = bench.wait_for(TERMINAL_CHANNEL, "output");
        let data = message["data"].as_str().expect("output holds data");
        let bytes = STANDARD.decode(data).expect("the data is base64");
        text.push_str(&String::from_utf8_lossy(&bytes));
        let args = json!({ "terminal_number": terminal_number, "message_count": 1 });
        page.call("confirm_terminal_output", args);
    }
}

/// - Logs in beside the bridge, straight to the server, to put files there or take them away
///
/// # Arguments
/// - `bench`: the program, whose folder holds the SSH files of this connection too
/// - `servers`: the port and the password of the server
///
/// # Returns
/// - a connection to the server, which no relay can cut
///
/// # Example
/// - Input: a bench and the test servers
/// - Output: an open connection
fn connect_beside(bench: &Bench, servers: &Servers) -> SshConnection {
    let settings_path = bench.root.join("beside_config");
    fs::write(
        &settings_path,
        format!(
            "Host web\n  HostName 127.0.0.1\n  Port {}\n  User folio\n  IdentityFile none\n  \
             IdentityAgent none\n  IdentitiesOnly yes\n",
            servers.port
        ),
    )
    .expect("the settings should be written");
    let connection = SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program: PathBuf::from(HELPER_PROGRAM),
            files: SshFiles::for_test(&bench.root.join("beside_known_hosts"), &settings_path)
                .expect("a temporary path should be plain"),
        },
    );
    let password = servers.password.clone();
    block_on(async {
        let mut login = connection.log_in().await.expect("the login should start");
        loop {
            match login.next_event().await.expect("the login should go on") {
                LoginEvent::Progress(_) => {}
                LoginEvent::HostKey(question) => question.trust(),
                LoginEvent::Secret(question) => question.answer(
                    Secret::new(password.clone()).expect("the password should be accepted"),
                ),
                LoginEvent::Connected => break,
            }
        }
    });
    connection
}

/// - Runs a shell script on the server that must succeed
///
/// # Arguments
/// - `connection`: an open connection
/// - `script`: the script, which reads its arguments as `$1`, `$2`, and so on
/// - `argument_list`: the arguments
///
/// # Example
/// - Input: `rm -rf -- "$1"` and a folder
/// - Output: the folder is gone
fn run_on_server(connection: &SshConnection, script: &'static str, argument_list: &[&str]) {
    let command = argument_list
        .iter()
        .fold(ServerCommand::new(script), |command, argument| {
            command.argument(argument)
        });
    let output =
        block_on(connection.run_command(&command, MAX_OUTPUT)).expect("the command should run");
    assert_eq!(
        output.exit_code,
        Some(0),
        "the script {script:?} should succeed"
    );
}

/// Takes the folder of a test off the server when the test ends, pass or fail
struct ServerFolder<'a> {
    connection: &'a SshConnection,
    folder: String,
}

impl Drop for ServerFolder<'_> {
    /// - Removes the folder
    ///
    /// # Example
    /// - Input: the folder `bridge_test_4242`
    /// - Output: the folder is gone from the server
    fn drop(&mut self) {
        let command = ServerCommand::new("rm -rf -- \"$1\"").argument(&self.folder);
        if let Err(err) = block_on(self.connection.run_command(&command, MAX_OUTPUT)) {
            tracing::warn!(error = %err, "server_folder_not_removed");
        }
    }
}

/// - Passes connections on to a server until it is told to cut them
///
/// # Arguments
/// - `port`: the port of the server
///
/// # Returns
/// - the port of the relay, and the switch that cuts every connection
///
/// # Example
/// - Input: `2222`
/// - Output: `50123`; sending `true` closes both sides at once
fn start_relay(port: &str) -> (u16, watch::Sender<bool>) {
    let target = format!("127.0.0.1:{port}");
    let listener = block_on(TcpListener::bind("127.0.0.1:0")).expect("a free port is found");
    let relay_port = listener.local_addr().expect("the relay has a port").port();
    let (switch, is_cut) = watch::channel(false);
    tauri::async_runtime::spawn(async move {
        while let Ok((mut near, _)) = listener.accept().await {
            let Ok(mut far) = TcpStream::connect(&target).await else {
                continue;
            };
            let mut is_cut = is_cut.clone();
            tauri::async_runtime::spawn(async move {
                tokio::select! {
                    _ = tokio::io::copy_bidirectional(&mut near, &mut far) => {}
                    _ = is_cut.wait_for(|is_cut| *is_cut) => {}
                }
            });
        }
    });
    (relay_port, switch)
}

//////////////////////////////////////////////////////////////////////
// LOGIN TESTS
//////////////////////////////////////////////////////////////////////

/// - Every call of a login is refused cleanly before a login, and the hosts come from the settings
///
/// # Example
/// - Input: a window that never logged in, and settings with three hosts
/// - Output: the run logs `hosts_listed` and `login_calls_refused`
#[test]
fn login_calls_need_a_connection() {
    sysconf::init_logging();
    let bench = Bench::new("2222", "2223");
    let page = bench.open_window("main");
    let (host_list, _) = page.call("list_hosts", Value::Null);
    tracing::info!(host_list = %host_list, "hosts_listed");
    assert_eq!(
        host_list,
        json!(["web", "jump", "inner"]),
        "the hosts stand in order"
    );
    let question = json!({ "question_number": 1 });
    let kind_list = [
        page.refusal(
            "log_in",
            json!({ "address": "-oProxyCommand=sh" }),
            b"",
            Some(LOGIN_CHANNEL),
        ),
        page.refusal(
            "log_in",
            json!({ "address": "web; rm -rf ~" }),
            b"",
            Some(LOGIN_CHANNEL),
        ),
        page.refusal("trust_host_key", question.clone(), b"", None),
        page.refusal("answer_secret", question.clone(), b"line\nbreak", None),
        page.refusal("answer_secret", question, b"hunter2", None),
        page.refusal("list_remote_folders", json!({ "path": "~" }), b"", None),
        page.refusal("open_remote_folder", json!({ "path": "/" }), b"", None),
    ];
    tracing::info!(kind_list = ?kind_list, "login_calls_refused");
    assert_eq!(
        kind_list,
        [
            "bad_address",
            "bad_address",
            "question_gone",
            "bad_secret",
            "question_gone",
            "not_connected",
            "not_connected",
        ],
        "each call names why it cannot work"
    );
}

/// - A password login through the bridge trusts the host key, and opens and saves a remote folder
/// - Story S12 and S15: the tree, a text, a save, a picture, and a page for the browser
///
/// # Example
/// - Input: the test server, its password, and a folder made for this test
/// - Output: the run logs `login_led`, `remote_listed`, and `remote_folder_used`
#[test]
fn password_login_opens_remote_folder() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("password_login_opens_remote_folder") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let mut bench = Bench::new(&servers.port, &servers.jump_port);
    let page = bench.open_window("main");
    let message_list = bench.lead_login(&page, "web", LOGIN_CHANNEL, &servers.password);
    let kind_list: Vec<&str> = message_list
        .iter()
        .filter_map(|message| message["kind"].as_str())
        .filter(|kind| *kind != "progress")
        .collect();
    assert_eq!(
        kind_list,
        ["started", "host_key", "secret", "connected"],
        "each step comes once"
    );
    assert_eq!(
        message_list[0]["machine_list"],
        json!(["web"]),
        "one machine"
    );
    let asker = &message_list
        .iter()
        .find(|message| message["kind"] == "secret")
        .expect("the password was asked")["asker"];
    assert_eq!(
        *asker,
        json!({ "kind": "account", "machine": "web", "user": "folio", "host": "127.0.0.1" }),
        "the question names who asks"
    );
    let notice = bench.wait_for(NOTICE_CHANNEL, "connection_changed");
    assert_eq!(notice["host"], "web", "the notice names the server");

    let beside = connect_beside(&bench, &servers);
    let folder = format!("bridge_test_{}", std::process::id());
    run_on_server(
        &beside,
        "mkdir -p \"$1/img\" \"$1/docs\" && printf '%s' \"$2\" > \"$1/notes.md\" && \
         printf '%s' \"$3\" | base64 -d > \"$1/img/a.png\"",
        &[&folder, "# Notes\n\n![a](img/a.png)\n", PNG_BASE64],
    );
    let server_folder = ServerFolder {
        connection: &beside,
        folder: folder.clone(),
    };
    let (listing, _) = page.call("list_remote_folders", json!({ "path": "~" }));
    tracing::info!(listing = %listing, "remote_listed");
    assert_eq!(listing["path"], "/home/folio", "the home folder is listed");
    let folder_list = listing["folder_list"].as_array().expect("a list");
    assert!(
        folder_list.contains(&json!(folder)),
        "the test folder is listed"
    );
    let (inner, _) = page.call(
        "list_remote_folders",
        json!({ "path": format!("~/{folder}") }),
    );
    assert_eq!(
        inner["folder_list"],
        json!(["docs", "img"]),
        "only folders are listed"
    );
    let missing = page.refusal(
        "list_remote_folders",
        json!({ "path": "/no/such/place" }),
        b"",
        None,
    );
    assert_eq!(missing, "not_found", "a wrong path is named");

    let (opened, _) = page.call(
        "open_remote_folder",
        json!({ "path": format!("~/{folder}") }),
    );
    assert_eq!(opened["host"], "web", "the folder names its server");
    assert_eq!(
        opened["path"],
        format!("/home/folio/{folder}"),
        "the full path"
    );
    let folder_number = opened["folder_number"].clone();
    let unwatched = bench.wait_for(NOTICE_CHANNEL, "folder_not_watched");
    assert_eq!(
        unwatched["folder_number"], folder_number,
        "the page checks files itself"
    );
    page.call("restore_edits", json!({ "folder_number": folder_number }));
    let (tree, _) = page.call(
        "list_folder",
        json!({ "folder_number": folder_number, "path": "" }),
    );
    assert_eq!(
        tree["entry_list"].as_array().map(Vec::len),
        Some(3),
        "two folders and a file"
    );
    let entry = json!({ "folder_number": folder_number, "path": "notes.md" });
    let (head, text) = page.call("open_file", entry.clone());
    assert_eq!(
        text, b"# Notes\n\n![a](img/a.png)\n",
        "the remote text arrives"
    );
    let edit = json!({
        "folder_number": folder_number,
        "path": "notes.md",
        "load_number": head["load_number"],
        "edit_number": 1,
    });
    let (saved, _) = page
        .send(
            "save_file",
            &edit,
            b"# Notes\n\nsaved from the bridge\n",
            None,
        )
        .expect("the save should work");
    assert_eq!(
        saved,
        json!({ "kind": "saved" }),
        "the edit reaches the server"
    );
    let (change, _) = page.call("check_file", entry);
    assert_eq!(change, Value::Null, "Folio's own save is no outside change");
    let link = json!({ "folder_number": folder_number, "path": "notes.md", "link": "img/a.png" });
    let (image, bytes) = page.call("read_image", link);
    assert_eq!(
        image["media_type"], "image/png",
        "the remote picture arrives"
    );
    assert!(bytes.starts_with(b"\x89PNG"), "with its bytes");
    page.send(
        "open_in_browser",
        &json!({ "title": "notes.md", "page_light": false }),
        b"<p>page</p>",
        None,
    )
    .expect("the page should open in the browser");
    let (start, _) = page.call("load_window", Value::Null);
    assert_eq!(
        start["folder"], opened,
        "the remote folder outlives its page"
    );
    assert_eq!(
        start["connection"],
        json!({ "host": "web", "state": "connected" }),
        "so does the connection"
    );
    assert_eq!(
        start["recent_folder_list"][0],
        json!({ "path": format!("/home/folio/{folder}"), "host": "web" }),
        "the remote folder is first in the recent list"
    );
    let saved_text = block_on(beside.run_command(
        &ServerCommand::new("cat -- \"$1/notes.md\"").argument(&folder),
        MAX_OUTPUT,
    ))
    .expect("the file should be read");
    tracing::info!(byte_count = saved_text.stdout.len(), "remote_folder_used");
    assert_eq!(
        saved_text.stdout, b"# Notes\n\nsaved from the bridge\n",
        "the server holds it"
    );
    drop(server_folder);
    block_on(beside.close());
    block_on(bench.bridge.close_connections());
}

/// - A login through the jump host names each machine, and asks each one for its own password
/// - Story S11
///
/// # Example
/// - Input: `inner`, which the settings reach through `jump`
/// - Output: the run logs `login_led` with two host keys and two passwords
#[test]
fn jump_host_login_names_each_machine() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("jump_host_login_names_each_machine") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let mut bench = Bench::new(&servers.port, &servers.jump_port);
    let page = bench.open_window("main");
    let message_list = bench.lead_login(&page, "inner", LOGIN_CHANNEL, &servers.password);
    block_on(bench.bridge.close_connections());
    assert_eq!(
        message_list[0]["machine_list"],
        json!(["jump", "inner"]),
        "both machines"
    );
    let machine_list: Vec<&Value> = message_list
        .iter()
        .filter(|message| message["kind"] == "secret")
        .map(|message| &message["asker"]["machine"])
        .collect();
    assert_eq!(
        machine_list,
        [&json!("jump"), &json!("inner")],
        "each asks in turn"
    );
    assert_eq!(
        message_list
            .iter()
            .filter(|message| message["kind"] == "host_key")
            .count(),
        2,
        "each host key is shown"
    );
    assert_eq!(
        message_list.last().map(|message| &message["kind"]),
        Some(&json!("connected"))
    );
}

/// - A port where nothing listens ends the login as a machine with no SSH server, in Folio's own
///   words, with no test server needed
///
/// # Example
/// - Input: `web` on a port of this computer that was just freed
/// - Output: the run logs `login_led` ending in `failed` with `no_ssh_server` and that port
#[test]
fn closed_port_names_no_ssh_server() {
    sysconf::init_logging();
    let closed_port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a free port should be found")
        .port()
        .to_string();
    let mut bench = Bench::new(&closed_port, &closed_port);
    let page = bench.open_window("main");
    let message_list = bench.lead_login(&page, "web", LOGIN_CHANNEL, "");
    let error = &message_list.last().expect("the login ended")["error"];
    assert_eq!(
        error,
        &json!({ "kind": "no_ssh_server", "machine": "web", "port": closed_port.parse::<u16>().expect("a port is a number") }),
        "the machine and the port are named, and no words of the SSH program"
    );
}

/// - A login that the server refused names the user that the SSH program tried
///
/// # Example
/// - Input: `web`, with a wrong password at each of the three questions
/// - Output: the run logs `login_led` ending in `failed` with `login_refused` for `folio`
#[test]
fn refused_login_names_the_user() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("refused_login_names_the_user") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let mut bench = Bench::new(&servers.port, &servers.jump_port);
    let page = bench.open_window("main");
    let message_list = bench.lead_login(&page, "web", LOGIN_CHANNEL, "not the password");
    let error = &message_list.last().expect("the login ended")["error"];
    assert_eq!(
        error,
        &json!({ "kind": "login_refused", "machine": "web", "user": "folio" }),
        "the refused login names the user of the settings"
    );
}

/// - A changed host key ends the login with both fingerprints, and no call goes on from there
/// - Story S09
///
/// # Example
/// - Input: a known hosts file that holds a foreign key for the server
/// - Output: the run logs `login_led` ending in `failed` with `host_key_changed`
#[test]
fn changed_host_key_is_refused() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("changed_host_key_is_refused") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let mut bench = Bench::new(&servers.port, &servers.jump_port);
    let key = bench.root.join("foreign");
    let keygen = Command::new("/usr/bin/ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-f"])
        .arg(&key)
        .status()
        .expect("ssh-keygen should run");
    assert!(keygen.success(), "a foreign key should be made");
    let public_key = fs::read_to_string(key.with_extension("pub")).expect("the key is there");
    let known_hosts = bench.root.join("known_hosts");
    fs::write(
        &known_hosts,
        format!("[127.0.0.1]:{} {public_key}", servers.port),
    )
    .expect("the foreign key should be recorded");
    let page = bench.open_window("main");
    let message_list = bench.lead_login(&page, "web", LOGIN_CHANNEL, &servers.password);
    let error = &message_list.last().expect("the login ended")["error"];
    assert_eq!(error["kind"], "host_key_changed", "the change is named");
    assert_eq!(
        error["recorded_file"],
        json!(known_hosts.display().to_string()),
        "and the file"
    );
    assert!(
        error["sent_fingerprint"]
            .as_str()
            .is_some_and(|text| text.starts_with("SHA256:")),
        "the new fingerprint is shown"
    );
    assert!(
        !message_list
            .iter()
            .any(|message| message["kind"] == "host_key"),
        "no question offers to go on"
    );
    let kind = page.refusal("list_remote_folders", json!({ "path": "~" }), b"", None);
    assert_eq!(kind, "not_connected", "nothing runs on that server");
}

/// - Closing the stream of a login cancels it, its question is gone, and the next login works
///
/// # Example
/// - Input: a login that waits for its password, then its stream is closed
/// - Output: the run logs `login_led` for a second login that ends `connected`
#[test]
fn closed_login_stream_cancels_it() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("closed_login_stream_cancels_it") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let mut bench = Bench::new(&servers.port, &servers.jump_port);
    let page = bench.open_window("main");
    page.open_stream("log_in", json!({ "address": "web" }), LOGIN_CHANNEL);
    let host_key = bench.wait_for(LOGIN_CHANNEL, "host_key");
    page.call(
        "trust_host_key",
        json!({ "question_number": host_key["question_number"] }),
    );
    let secret = bench.wait_for(LOGIN_CHANNEL, "secret");
    page.call("close_stream", json!({ "stream_number": LOGIN_CHANNEL }));
    let question = json!({ "question_number": secret["question_number"] });
    let kind = page.refusal("answer_secret", question, servers.password.as_bytes(), None);
    assert_eq!(kind, "question_gone", "the question went with its login");
    let message_list = bench.lead_login(&page, "web", RELOGIN_CHANNEL, &servers.password);
    block_on(bench.bridge.close_connections());
    assert_eq!(
        message_list.last().map(|message| &message["kind"]),
        Some(&json!("connected")),
        "a new login works at once"
    );
}

/// - A cut connection is told to the page, the folder waits, and a new login on the same server
///   lets the waiting edit reach its file
/// - Story S14
///
/// # Example
/// - Input: a relay to the server that cuts the connection after the folder opened
/// - Output: the run logs `login_led` twice, and `edit_saved_after_reconnect`
#[test]
fn lost_connection_reconnects_same_folder() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("lost_connection_reconnects_same_folder") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let (relay_port, cut_switch) = start_relay(&servers.port);
    let mut bench = Bench::new(&relay_port.to_string(), &servers.jump_port);
    let page = bench.open_window("main");
    bench.lead_login(&page, "web", LOGIN_CHANNEL, &servers.password);
    let (opened, _) = page.call("open_remote_folder", json!({ "path": "/tmp" }));
    let folder_number = opened["folder_number"].clone();
    let name = format!("bridge_lost_{}.md", std::process::id());
    let entry = json!({ "folder_number": folder_number, "path": name });
    let missing = page.refusal("open_file", entry.clone(), b"", None);
    assert_eq!(missing, "not_found", "the file does not exist yet");
    let beside = connect_beside(&bench, &servers);
    let full_path = format!("/tmp/{name}");
    run_on_server(&beside, "printf 'before\\n' > \"$1\"", &[&full_path]);
    let (head, _) = page.call("open_file", entry.clone());
    let edit = json!({
        "folder_number": folder_number,
        "path": name,
        "load_number": head["load_number"],
        "edit_number": 1,
    });

    cut_switch.send(true).expect("the relay should listen");
    let lost = loop {
        let notice = bench.wait_for(NOTICE_CHANNEL, "connection_changed");
        if notice["state"] == "lost" {
            break notice;
        }
    };
    assert_eq!(lost["host"], "web", "the page is told which server is lost");
    let kind = page.refusal("save_file", edit.clone(), b"after\n", None);
    assert_eq!(kind, "connection_lost", "the save waits for a new login");
    cut_switch.send(false).expect("the relay should listen");

    let message_list = bench.lead_login(&page, "web", RELOGIN_CHANNEL, &servers.password);
    assert!(
        !message_list
            .iter()
            .any(|message| message["kind"] == "host_key"),
        "the host key is known now"
    );
    let edit = json!({
        "folder_number": folder_number,
        "path": name,
        "load_number": head["load_number"],
        "edit_number": 2,
    });
    let saved = page.send("save_file", &edit, b"after\n", None);
    let content = block_on(beside.run_command(
        &ServerCommand::new("cat -- \"$1\"").argument(&full_path),
        MAX_OUTPUT,
    ));
    run_on_server(&beside, "rm -f -- \"$1\"", &[&full_path]);
    block_on(beside.close());
    block_on(bench.bridge.close_connections());
    let (saved, _) = saved.expect("the edit should be saved after the new login");
    tracing::info!(saved = %saved, "edit_saved_after_reconnect");
    assert_eq!(
        saved,
        json!({ "kind": "saved" }),
        "the same folder saves again"
    );
    assert_eq!(
        content.expect("the file should be read").stdout,
        b"after\n",
        "the server holds the edit"
    );
}

/// - A folder on a server runs a shell there, is searched, and lists its files; when the
///   connection is lost, the shell and a new search both say so
///
/// # Example
/// - Input: a relay to the server, and a folder with `docs/plan.md`
/// - Output: the run logs `remote_streams_used`
#[test]
fn remote_folder_runs_shell_and_search() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("remote_folder_runs_shell_and_search") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let (relay_port, cut_switch) = start_relay(&servers.port);
    let mut bench = Bench::new(&relay_port.to_string(), &servers.jump_port);
    let page = bench.open_window("main");
    bench.lead_login(&page, "web", LOGIN_CHANNEL, &servers.password);
    let beside = connect_beside(&bench, &servers);
    let folder = format!("bridge_streams_{}", std::process::id());
    run_on_server(
        &beside,
        "mkdir -p \"$1/docs\" && printf 'alpha\\nthe needle\\n' > \"$1/docs/plan.md\"",
        &[&folder],
    );
    let server_folder = ServerFolder {
        connection: &beside,
        folder: folder.clone(),
    };
    let (opened, _) = page.call(
        "open_remote_folder",
        json!({ "path": format!("~/{folder}") }),
    );
    let folder_number = opened["folder_number"].clone();

    let args = json!({ "folder_number": folder_number, "row_count": 24, "column_count": 200 });
    page.open_stream("open_terminal", args, TERMINAL_CHANNEL);
    let started = bench.wait_for(TERMINAL_CHANNEL, "started");
    assert_eq!(started["host"], "web", "the shell runs on the server");
    let terminal_number = started["terminal_number"].clone();
    let keys = b"echo \"$((6*7)) in $(pwd)\"\r";
    let args = json!({ "terminal_number": terminal_number });
    page.send("send_terminal_keys", &args, keys, None)
        .expect("the shell should take the keys");
    let wanted = format!("42 in /home/folio/{folder}");
    read_until(&mut bench, &page, &terminal_number, &wanted);

    let search = json!({
        "folder_number": folder_number,
        "pattern": "needle",
        "is_case_sensitive": true,
        "is_regex": false,
    });
    page.open_stream("search_text", search.clone(), SEARCH_CHANNEL);
    let found = bench.wait_for(SEARCH_CHANNEL, "found");
    assert_eq!(found["path"], "docs/plan.md", "the file on the server");
    assert_eq!(found["range_list"], json!([{ "start": 4, "end": 10 }]));
    bench.wait_for(SEARCH_CHANNEL, "done");
    page.call(
        "prepare_quick_open",
        json!({ "folder_number": folder_number }),
    );
    let query = json!({ "folder_number": folder_number, "text": "plan" });
    let (file_list, _) = page.call("find_files", query);
    assert_eq!(
        file_list["file_list"][0]["path"], "docs/plan.md",
        "quick open lists the files of the server"
    );

    cut_switch.send(true).expect("the relay should listen");
    bench.wait_for(TERMINAL_CHANNEL, "connection_lost");
    page.open_stream("search_text", search, SEARCH_CHANNEL);
    let failed = bench.wait_for(SEARCH_CHANNEL, "failed");
    tracing::info!(failed = %failed, "remote_streams_used");
    assert_eq!(
        failed["error"]["kind"], "connection_lost",
        "the search names the lost connection"
    );
    let args = json!({ "terminal_number": terminal_number });
    let kind = page.refusal("send_terminal_keys", args, b"a", None);
    assert_eq!(kind, "terminal_gone", "the shell is gone");
    block_on(bench.bridge.close_connections());
    drop(server_folder);
    block_on(beside.close());
}

/// - Two windows on one server have a login each: neither uses the other's, and closing one leaves
///   the other connected; file actions and a PDF work on the server
///
/// # Example
/// - Input: two windows logged in to `web`, with the same folder open
/// - Output: the run logs `server_shared_by_windows`
#[test]
fn windows_on_one_server_stay_apart() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("windows_on_one_server_stay_apart") else {
        return;
    };
    let _place = SERVER_ROOM.lock().unwrap_or_else(PoisonError::into_inner);
    let mut bench = Bench::new(&servers.port, &servers.jump_port);
    let (one, two) = (bench.open_window("one"), bench.open_window("two"));
    bench.lead_login(&one, "web", LOGIN_CHANNEL, &servers.password);
    let kind = two.refusal("list_remote_folders", json!({ "path": "" }), b"", None);
    assert_eq!(kind, "not_connected", "a login serves its own window only");
    bench.lead_login(&two, "web", OTHER_LOGIN_CHANNEL, &servers.password);
    let beside = connect_beside(&bench, &servers);
    let folder = format!("bridge_windows_{}", std::process::id());
    run_on_server(
        &beside,
        "mkdir -p \"$1/docs\" && printf 'text' > \"$1/a.md\" && { printf '%%PDF-1.7\\n'; \
         head -c 2999991 /dev/zero; } > \"$1/paper.pdf\"",
        &[&folder],
    );
    let server_folder = ServerFolder {
        connection: &beside,
        folder: folder.clone(),
    };
    let path = json!({ "path": format!("~/{folder}") });
    let one_number = one.call("open_remote_folder", path.clone()).0["folder_number"].clone();
    let two_number = two.call("open_remote_folder", path).0["folder_number"].clone();
    let entry = |number: &Value, path: &str| json!({ "folder_number": number, "path": path });

    one.call("create_file", entry(&one_number, "new.md"));
    let kind = one.refusal("create_file", entry(&one_number, "a.md"), b"", None);
    assert_eq!(kind, "already_exists", "a file is never replaced");
    let args = json!({ "folder_number": one_number, "path": "new.md", "new_name": "b.md" });
    assert_eq!(one.call("rename_entry", args).0, "b.md", "the new name");
    let args = json!({ "folder_number": one_number, "path": "b.md", "target_path": "docs" });
    assert_eq!(one.call("move_entry", args).0, "docs/b.md", "the new place");
    let measure = one.call("measure_entry", entry(&one_number, "docs")).0;
    assert_eq!(measure["item_count"], 1, "the folder holds the file");
    let removal = one.call("delete_entry", entry(&one_number, "docs")).0;
    assert_eq!(removal, "erased", "a delete on a server is for good");

    let load = |page: &Page, number: &Value, channel: u32, bench: &mut Bench| {
        page.open_stream("load_pdf", entry(number, "paper.pdf"), channel);
        let started = bench.wait_for(channel, "started");
        assert_eq!(started["byte_count"], PDF_BYTE_COUNT, "the size is known");
        json!({ "pdf_number": started["pdf_number"] })
    };
    let read_whole = |page: &Page, pdf: &Value| {
        let mut byte_count = 0;
        loop {
            let (chunk, bytes) = page.call("read_pdf_chunk", pdf.clone());
            byte_count += bytes.len();
            if chunk["is_whole"] == true {
                break byte_count;
            }
        }
    };
    let one_pdf = load(&one, &one_number, PDF_CHANNEL, &mut bench);
    let two_pdf = load(&two, &two_number, OTHER_PDF_CHANNEL, &mut bench);
    let kind = two.refusal("read_pdf_chunk", one_pdf.clone(), b"", None);
    assert_eq!(kind, "pdf_gone", "the PDF of the other window");
    two.call(
        "close_stream",
        json!({ "stream_number": OTHER_PDF_CHANNEL }),
    );
    let kind = two.refusal("read_pdf_chunk", two_pdf, b"", None);
    assert_eq!(kind, "pdf_gone", "Cancel stops the load");
    two.call("open_pdf_in_browser", entry(&two_number, "paper.pdf"));
    let has_copy = fs::read_dir(bench.root.join("copies"))
        .expect("the copies have a folder")
        .flatten()
        .any(|item| item.metadata().is_ok_and(|data| data.len() == 3_000_000));
    assert!(has_copy, "the browser gets a copy of the whole file");

    bench.bridge.remove_window("two");
    std::thread::sleep(Duration::from_secs(1));
    let byte_count = read_whole(&one, &one_pdf);
    let listing = one.call("list_folder", entry(&one_number, "")).0;
    tracing::info!(byte_count, %listing, "server_shared_by_windows");
    assert_eq!(byte_count, PDF_BYTE_COUNT, "the first window loads on");
    assert_eq!(
        listing["entry_list"].as_array().map(Vec::len),
        Some(2),
        "the first window is still connected"
    );
    block_on(bench.bridge.close_connections());
    drop(server_folder);
    block_on(beside.close());
}

/// - Everything that a login through the bridge writes to its log is free of the password
///
/// # Example
/// - Input: the output of `password_login_opens_remote_folder` in a run of its own
/// - Output: the run logs `log_searched`
#[test]
fn password_is_not_logged() {
    sysconf::init_logging();
    let Some(servers) = Servers::read("password_is_not_logged") else {
        return;
    };
    let output = Command::new(std::env::current_exe().expect("the test program should be known"))
        .args([
            "--exact",
            "password_login_opens_remote_folder",
            "--nocapture",
        ])
        .output()
        .expect("the test program should run");
    let text = [output.stdout, output.stderr].concat();
    let text = String::from_utf8_lossy(&text);
    tracing::info!(byte_count = text.len(), "log_searched");
    assert!(output.status.success(), "the login run should pass");
    assert!(
        text.contains("login_connected"),
        "the login should be logged"
    );
    assert!(
        !text.contains(&servers.password),
        "the log should not hold the password"
    );
}
