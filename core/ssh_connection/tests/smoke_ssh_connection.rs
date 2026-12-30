//! smoke_ssh_connection.rs — logs in to the real test servers, and tries to break each login rule
//! - Every key, agent, settings file, and known hosts file is made for one test and deleted with it
//! - Needs the servers of `docker/docker-compose.yml`, and skips itself without their config keys

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    time::{Duration, Instant},
};

use ssh_connection::{
    Asker, CommandOutput, ConnectionState, Error, FileTransfer, HELPER_VARIABLE_LIST, HostAddress,
    LoginEvent, LoginStep, Secret, ServerCommand, SshConnection, SshFiles, SshOptions,
    close_leftover_logins,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Semaphore, watch},
    time::{sleep, timeout},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The program that answers the SSH program in these tests, as Folio does when it is installed
const HELPER_PROGRAM: &str = env!("CARGO_BIN_EXE_ssh_password_helper");

/// The server drops new logins at random once 10 of them are unfinished
static LOGIN_ROOM: Semaphore = Semaphore::const_new(5);

/// Output that every command of these tests stays under
const MAX_OUTPUT: usize = 64 * 1024;

/// Passphrase of the throwaway keys
const PASSPHRASE: &str = "made up for one test";

/// Greeting of the SFTP protocol: length, kind `1`, and version 3
const SFTP_GREETING: [u8; 9] = [0, 0, 0, 5, 1, 0, 0, 0, 3];

/// Names the work folder of the run that `leftover_login_is_closed` kills
const LEFTOVER_FOLDER_VAR: &str = "FOLIO_TEST_LEFTOVER_FOLDER";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// Kills a program that a test started, pass or fail
struct ProcessGuard(Child);

impl Drop for ProcessGuard {
    /// - Ends the program
    ///
    /// # Example
    /// - Input: the SSH agent of a test
    /// - Output: no process is left
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The SSH files of one test, and what it knows about the test servers
struct Workbench {
    folder: TempDir,
    port: String,
    jump_port: String,
    password: String,
}

impl Workbench {
    /// - Reads the config keys of the test servers, and makes the folder of one test
    ///
    /// # Arguments
    /// - `test`: the name of the test, for the skip line
    ///
    /// # Returns
    /// - the workbench, or `None` when the servers are not configured
    ///
    /// # Example
    /// - Input: a machine with an empty `.env`
    /// - Output: `None`, and the line `test_skipped`
    fn open(test: &str) -> Option<Self> {
        sysconf::init_logging();
        let key_list = [
            "FOLIO_TEST_SSH_PORT",
            "FOLIO_TEST_SSH_JUMP_PORT",
            "FOLIO_TEST_SSH_PASSWORD",
        ]
        .map(|key| sysconf::conf(key).ok().map(str::to_owned));
        if let [Some(port), Some(jump_port), Some(password)] = key_list {
            Some(Self {
                folder: tempfile::tempdir().expect("a temporary folder should be made"),
                port,
                jump_port,
                password,
            })
        } else {
            tracing::warn!(test, reason = "no_test_servers", "test_skipped");
            None
        }
    }

    /// - Gives the place of a file of this test
    ///
    /// # Arguments
    /// - `name`: the name of the file
    ///
    /// # Returns
    /// - its full path
    ///
    /// # Example
    /// - Input: `key`
    /// - Output: `/tmp/.tmpXa91/key`
    fn path(&self, name: &str) -> PathBuf {
        self.folder.path().join(name)
    }

    /// - Writes the SSH settings of the test, with its own lines first
    /// - `web` is the server, `jump` the jump host, and `inner` the server behind it
    /// - No key and no agent of the operator can be used, whatever the lines say
    ///
    /// # Arguments
    /// - `line_list`: settings for every host
    ///
    /// # Returns
    /// - the files for a connection
    ///
    /// # Example
    /// - Input: `StrictHostKeyChecking no`
    /// - Output: settings that would accept any key in a terminal
    fn files(&self, line_list: &str) -> SshFiles {
        let settings = self.path("config");
        fs::write(
            &settings,
            format!(
                "{line_list}\nHost web\n  HostName 127.0.0.1\n  Port {}\nHost jump\n  \
                 HostName 127.0.0.1\n  Port {}\nHost inner\n  HostName server\n  ProxyJump jump\n\
                 Host *\n  User folio\n  IdentityFile none\n  IdentityAgent none\n  \
                 IdentitiesOnly yes\n",
                self.port, self.jump_port
            ),
        )
        .expect("the settings should be written");
        SshFiles::for_test(&self.path("known_hosts"), &settings)
            .expect("a temporary path should be plain")
    }

    /// - Prepares a connection with the settings of this test
    ///
    /// # Arguments
    /// - `host`: a host of the settings
    /// - `line_list`: settings for every host
    ///
    /// # Returns
    /// - a connection that is not logged in
    ///
    /// # Example
    /// - Input: `web` and no line
    /// - Output: a connection to the test server
    fn connection(&self, host: &str, line_list: &str) -> SshConnection {
        SshConnection::new(
            HostAddress::parse(host).expect("the host should be accepted"),
            SshOptions {
                helper_program: PathBuf::from(HELPER_PROGRAM),
                files: self.files(line_list),
            },
        )
    }

    /// - Logs in with the password, and trusts the host keys, which no test has recorded yet
    ///
    /// # Arguments
    /// - `connection`: the connection
    ///
    /// # Returns
    /// - what happened, one line per event
    ///
    /// # Example
    /// - Input: a connection to `web`
    /// - Output: `["0 ReachingServer", …, "connected"]`
    async fn log_in(&self, connection: &SshConnection) -> Vec<String> {
        lead_login(connection, &[&self.password])
            .await
            .expect("the login should succeed")
    }

    /// - Makes a throwaway key, and lets it log in to the server
    ///
    /// # Arguments
    /// - `passphrase`: the passphrase of the key, or an empty text
    /// - `option_text`: options in front of the key on the server, such as `command="…"`
    ///
    /// # Returns
    /// - the settings line that uses the key
    ///
    /// # Example
    /// - Input: no passphrase and no option
    /// - Output: `IdentityFile /tmp/.tmpXa91/key`
    async fn add_key(&self, passphrase: &str, option_text: &str) -> String {
        let key = self.path("key");
        run_tool(
            Command::new("/usr/bin/ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", passphrase, "-C"])
                .arg(self.key_mark())
                .arg("-f")
                .arg(&key),
        );
        let public_key =
            fs::read_to_string(key.with_extension("pub")).expect("the public key should be there");
        let connection = self.connection("web", "");
        self.log_in(&connection).await;
        let command = ServerCommand::new(
            "mkdir -p -m 700 ~/.ssh && exec 9>~/.ssh/test_lock && flock 9 && \
             printf '%s\\n' \"$1\" >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys",
        )
        .argument(format!("{option_text} {}", public_key.trim()).trim());
        run_well(&connection, &command).await;
        connection.close().await;
        format!("IdentityFile {}", key.display())
    }

    /// - Takes the key of this test off the server
    ///
    /// # Example
    /// - Input: a test that called `add_key`
    /// - Output: the key can no longer log in
    async fn remove_key(&self) {
        let connection = self.connection("web", "");
        self.log_in(&connection).await;
        let command = ServerCommand::new(
            "exec 9>~/.ssh/test_lock && flock 9 && f=~/.ssh/authorized_keys && \
             { grep -vF -- \"$1\" $f > $f.new; cat $f.new > $f; rm $f.new; }",
        )
        .argument(self.key_mark());
        run_well(&connection, &command).await;
        connection.close().await;
    }

    /// - Gives the comment that marks the key of this test
    ///
    /// # Returns
    /// - a text that no other test uses
    ///
    /// # Example
    /// - Input: a test with the folder `/tmp/.tmpXa91`
    /// - Output: `folio-test-.tmpXa91`
    fn key_mark(&self) -> String {
        let name = self.folder.path().file_name().unwrap_or_default();
        format!("folio-test-{}", name.to_string_lossy())
    }

    /// - Records a host key that is not the server's
    ///
    /// # Arguments
    /// - `known_name`: the host as the known hosts file writes it
    ///
    /// # Returns
    /// - the fingerprint of the recorded key
    ///
    /// # Example
    /// - Input: `[127.0.0.1]:2222`
    /// - Output: line 2 of the known hosts file holds a foreign key
    fn record_foreign_key(&self, known_name: &str) -> String {
        let key = self.path("foreign");
        run_tool(
            Command::new("/usr/bin/ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", "", "-f"])
                .arg(&key),
        );
        let public_key =
            fs::read_to_string(key.with_extension("pub")).expect("the public key should be there");
        fs::write(
            self.path("known_hosts"),
            format!("# recorded by a test\n{known_name} {public_key}"),
        )
        .expect("the known hosts file should be written");
        let output = run_tool(Command::new("/usr/bin/ssh-keygen").arg("-lf").arg(&key));
        String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .nth(1)
            .expect("the fingerprint should be printed")
            .to_owned()
    }
}

/// - Runs a local tool, and stops the test when it fails
///
/// # Arguments
/// - `command`: the tool with its arguments
///
/// # Returns
/// - its output
///
/// # Example
/// - Input: `ssh-keygen -lf key`
/// - Output: the fingerprint line
fn run_tool(command: &mut Command) -> Output {
    let output = command.output().expect("the tool should start");
    assert!(
        output.status.success(),
        "{command:?} should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

/// - Leads a login to its end: trusts unknown host keys, and answers with the given secrets
///
/// # Arguments
/// - `connection`: the connection
/// - `secret_list`: the answers in their order
///
/// # Returns
/// - what happened, one line per event
///
/// # Errors
/// - the error with which the login ended
///
/// # Example
/// - Input: a server that asks for a password, and the right one
/// - Output: a last line `connected`
async fn lead_login(
    connection: &SshConnection,
    secret_list: &[&str],
) -> Result<Vec<String>, Error> {
    let _place = LOGIN_ROOM
        .acquire()
        .await
        .expect("the room should stay open");
    let mut login = connection.log_in().await?;
    let mut secret_iter = secret_list.iter();
    let mut event_list = Vec::new();
    while event_list.last().is_none_or(|event| event != "connected") {
        event_list.push(match login.next_event().await? {
            LoginEvent::Progress(progress) => {
                format!("{} {:?}", progress.machine_index, progress.step)
            }
            LoginEvent::HostKey(question) => {
                let line = format!("trust {} {}", question.machine, question.fingerprint);
                question.trust();
                line
            }
            LoginEvent::Secret(question) => {
                let line = format!("{:?} retry={}", question.asker, question.is_retry);
                let text = secret_iter
                    .next()
                    .unwrap_or_else(|| panic!("no answer was planned for {line}"));
                question
                    .answer(Secret::new((*text).to_owned()).expect("the text should be accepted"));
                line
            }
            LoginEvent::Connected => "connected".to_owned(),
        });
    }
    tracing::info!(event_list = ?event_list, "login_led");
    Ok(event_list)
}

/// - Runs a command that must succeed
///
/// # Arguments
/// - `connection`: an open connection
/// - `command`: the command
///
/// # Returns
/// - its standard output as text
///
/// # Example
/// - Input: `whoami`
/// - Output: `folio\n`
async fn run_well(connection: &SshConnection, command: &ServerCommand) -> String {
    let output = connection
        .run_command(command, MAX_OUTPUT)
        .await
        .expect("the command should run");
    assert_eq!(output.exit_code, Some(0), "it should succeed: {output:?}");
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// - Greets the SFTP server and reads the start of its answer
///
/// # Arguments
/// - `transfer`: the file transfer
///
/// # Returns
/// - whether an SFTP server answered with a version
///
/// # Example
/// - Input: a new file transfer
/// - Output: `true`
async fn greets_sftp(transfer: &mut FileTransfer) -> bool {
    let mut head = [0; 9];
    let _ = transfer.stream.write_all(&SFTP_GREETING).await;
    let is_read = transfer.stream.read_exact(&mut head).await.is_ok();
    is_read && head[4] == 2 && head[5..] == [0, 0, 0, 3]
}

/// - Lists the programs of this computer with their arguments, and with their variables where the
///   system shows them
///
/// # Returns
/// - one line per program
///
/// # Example
/// - Input: a login that waits for a password
/// - Output: a text with `/usr/bin/ssh -v -N -T -F /…/config`
fn list_programs() -> String {
    String::from_utf8_lossy(&run_tool(Command::new("ps").args(["axeww", "-o", "command"])).stdout)
        .into_owned()
}

/// - Passes a connection on to the test server until it is told to fall silent
/// - A silent relay keeps both sides open and moves nothing, as a network that stopped does
///
/// # Arguments
/// - `port`: the port of the test server
///
/// # Returns
/// - the port of the relay, and the switch that makes it silent
///
/// # Example
/// - Input: `2222`
/// - Output: `50123`
async fn start_relay(port: &str) -> (u16, watch::Sender<bool>) {
    let target = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("a free port should be found");
    let relay_port = listener
        .local_addr()
        .expect("the relay should have a port")
        .port();
    let (switch, is_silent) = watch::channel(false);
    tokio::spawn(async move {
        while let Ok((mut near, _)) = listener.accept().await {
            let mut far = TcpStream::connect(&target)
                .await
                .expect("the test server should be there");
            let mut is_silent = is_silent.clone();
            tokio::spawn(async move {
                let is_stopped = tokio::select! {
                    _ = tokio::io::copy_bidirectional(&mut near, &mut far) => false,
                    change = is_silent.wait_for(|is_silent| *is_silent) => change.is_ok(),
                };
                if is_stopped {
                    // both sides stay open, so nobody is told that the network stopped
                    sleep(Duration::from_secs(120)).await;
                }
            });
        }
    });
    (relay_port, switch)
}

/// - Waits for a connection to be lost
///
/// # Arguments
/// - `connection`: an open connection
/// - `limit`: when the test gives up
///
/// # Returns
/// - how long it took
///
/// # Example
/// - Input: a server that ended the connection
/// - Output: a few milliseconds
async fn wait_until_lost(connection: &SshConnection, limit: Duration) -> Duration {
    let start = Instant::now();
    let mut state_watch = connection.watch();
    let state = if connection.state() == ConnectionState::Connected {
        timeout(limit, state_watch.next_change())
            .await
            .expect("the loss should be noticed in time")
    } else {
        Some(connection.state())
    };
    assert_eq!(state, Some(ConnectionState::Lost), "it should be lost");
    start.elapsed()
}

//////////////////////////////////////////////////////////////////////
// SSH CONNECTION TESTS
//////////////////////////////////////////////////////////////////////

/// - A password login shows its steps, records the host key it was told to trust, and ends cleanly
/// - The next login knows the host key, and asks for the password again
///
/// # Example
/// - Input: the test server and its password
/// - Output: the run logs `login_led` twice, the second time with no `trust`
#[tokio::test(flavor = "multi_thread")]
async fn password_login_runs_command() {
    let Some(bench) = Workbench::open("password_login_runs_command") else {
        return;
    };
    let connection = bench.connection("web", "");
    assert!(
        matches!(
            connection
                .run_command(&ServerCommand::new("true"), MAX_OUTPUT)
                .await,
            Err(Error::NotConnected { .. })
        ),
        "nothing should run before the login"
    );
    let event_list = bench.log_in(&connection).await;
    let known_hosts =
        fs::read_to_string(bench.path("known_hosts")).expect("the accepted key should be recorded");
    assert_eq!(
        event_list
            .iter()
            .map(|event| event.split(" SHA256").next().unwrap_or_default())
            .collect::<Vec<_>>(),
        [
            "0 ReachingServer",
            "0 CheckingHostKey",
            "trust web",
            "0 LoggingIn",
            "Account { machine: \"web\", user: \"folio\", host: \"127.0.0.1\" } retry=false",
            "0 Done",
            "connected",
        ],
        "each step and question should come once"
    );
    assert_eq!(known_hosts.lines().count(), 1, "one key should be recorded");
    assert_eq!(
        run_well(&connection, &ServerCommand::new("whoami")).await,
        "folio\n",
        "the command should run as the account"
    );
    assert!(
        matches!(
            connection.log_in().await,
            Err(Error::AlreadyConnected { .. })
        ),
        "a window should have one login"
    );

    let program_text = list_programs();
    let private_folder = program_text
        .split_whitespace()
        .filter_map(|word| word.strip_prefix("ControlPath="))
        .map(|path| Path::new(path).parent().expect("the socket has a folder"))
        .find(|folder| {
            fs::read_to_string(folder.join("config"))
                .is_ok_and(|text| text.contains(&bench.path("config").display().to_string()))
        })
        .expect("the SSH program should run")
        .to_owned();
    let mode = fs::metadata(&private_folder)
        .expect("the private folder should be there")
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o700, "only the operator should enter it");
    assert!(
        !private_folder.join("helper").exists(),
        "nobody should be able to ask after the login"
    );
    connection.close().await;
    assert_eq!(
        connection.state(),
        ConnectionState::NotConnected,
        "it should be closed"
    );
    assert!(!private_folder.exists(), "the folder should be deleted");
    assert!(
        !list_programs().contains(&private_folder.display().to_string()),
        "no SSH program should be left"
    );

    let event_list = bench.log_in(&connection).await;
    assert!(
        !event_list.iter().any(|event| event.starts_with("trust")),
        "the key should be known now"
    );
    assert!(
        event_list.iter().any(|event| event.starts_with("Account")),
        "the password should be asked for again"
    );
    connection.close().await;
}

/// - A wrong password is asked for again, and the third one ends the login
///
/// # Example
/// - Input: one wrong and one right password, then three wrong ones
/// - Output: `retry=true` at the second question, then `Error::LoginRefused` for the user `folio`
#[tokio::test(flavor = "multi_thread")]
async fn wrong_password_is_asked_again() {
    let Some(bench) = Workbench::open("wrong_password_is_asked_again") else {
        return;
    };
    let connection = bench.connection("web", "");
    let event_list = lead_login(&connection, &["wrong", &bench.password])
        .await
        .expect("the second password should be accepted");
    assert!(
        event_list.iter().any(|event| event.ends_with("retry=true")),
        "the second question should say that the first answer was wrong"
    );
    connection.close().await;
    let err = lead_login(&connection, &["wrong", "wrong", "wrong"])
        .await
        .expect_err("three wrong passwords should end the login");
    tracing::info!(error = %err, "login_refused");
    assert!(
        matches!(&err, Error::LoginRefused { machine, user } if machine == "web" && user == "folio"),
        "the error should name the machine and the user tried: {err:?}"
    );
    assert_eq!(
        connection.state(),
        ConnectionState::NotConnected,
        "a new login should be possible"
    );
}

/// - A key file asks for its passphrase by name, and an empty answer goes on to the password
///
/// # Example
/// - Input: a throwaway key with a passphrase
/// - Output: `KeyFile` with the path of the key, and no password question
#[tokio::test(flavor = "multi_thread")]
async fn key_login_asks_for_passphrase() {
    let Some(bench) = Workbench::open("key_login_asks_for_passphrase") else {
        return;
    };
    let line = bench.add_key(PASSPHRASE, "").await;
    let connection = bench.connection("web", &line);
    let with_key = lead_login(&connection, &["wrong", PASSPHRASE]).await;
    connection.close().await;
    let with_password = lead_login(&connection, &["", &bench.password]).await;
    connection.close().await;
    bench.remove_key().await;
    let question = format!("KeyFile {{ path: \"{}\" }}", bench.path("key").display());
    let with_key = with_key.expect("the passphrase should open the key");
    let asked_list = with_key
        .iter()
        .filter(|event| event.contains("retry="))
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(
        asked_list,
        [
            format!("{question} retry=false"),
            format!("{question} retry=true")
        ],
        "only the key file should ask"
    );
    assert!(
        with_password
            .expect("the password should be accepted")
            .iter()
            .any(|event| event.starts_with("Account")),
        "an empty passphrase should skip the key"
    );
}

/// - A key in the SSH agent logs in with no question
///
/// # Example
/// - Input: an agent of the test, which holds a throwaway key
/// - Output: a login with steps only
#[tokio::test(flavor = "multi_thread")]
async fn agent_login_asks_nothing() {
    let Some(bench) = Workbench::open("agent_login_asks_nothing") else {
        return;
    };
    bench.add_key("", "").await;
    let socket = bench.path("agent");
    let _agent = ProcessGuard(
        Command::new("/usr/bin/ssh-agent")
            .arg("-D")
            .arg("-a")
            .arg(&socket)
            .stdout(Stdio::null())
            .spawn()
            .expect("the agent should start"),
    );
    for _ in 0..100 {
        if !socket.exists() {
            sleep(Duration::from_millis(20)).await;
        }
    }
    run_tool(
        Command::new("/usr/bin/ssh-add")
            .arg(bench.path("key"))
            .env("SSH_AUTH_SOCK", &socket),
    );
    let connection = bench.connection(
        "web",
        &format!(
            "IdentityAgent {}\nIdentitiesOnly no\nPasswordAuthentication no",
            socket.display()
        ),
    );
    let outcome = lead_login(&connection, &[]).await;
    connection.close().await;
    bench.remove_key().await;
    let event_list = outcome.expect("the agent should log in");
    assert_eq!(
        event_list.last().map(String::as_str),
        Some("connected"),
        "the login should be open"
    );
}

/// - A login passes a jump host that asks for a password of its own, and names each machine
/// - The operator's settings cannot loosen the checks of the jump host or share its login
///
/// # Example
/// - Input: `inner`, which only `jump` can reach
/// - Output: two host key questions, two passwords, and a command that runs on the server
#[tokio::test(flavor = "multi_thread")]
async fn jump_host_login_names_each_machine() {
    let Some(bench) = Workbench::open("jump_host_login_names_each_machine") else {
        return;
    };
    let shared = bench.path("operator_shared");
    let connection = bench.connection(
        "inner",
        &format!(
            "StrictHostKeyChecking no\nUserKnownHostsFile /dev/null\nConnectTimeout 1\n\
             ControlMaster auto\nControlPath {}\nControlPersist 60\nLogLevel QUIET",
            shared.display()
        ),
    );
    let place = LOGIN_ROOM
        .acquire()
        .await
        .expect("the room should stay open");
    let mut login = connection.log_in().await.expect("the login should start");
    assert_eq!(login.machine_list(), ["jump", "inner"], "both should show");
    let mut asked_list = Vec::new();
    let mut step_list = Vec::new();
    let mut is_connected = false;
    while !is_connected {
        match login.next_event().await.expect("the login should go on") {
            LoginEvent::Progress(progress) => {
                step_list.push((progress.machine_index, progress.step));
            }
            LoginEvent::HostKey(question) => {
                asked_list.push(format!("key {}", question.machine));
                question.trust();
            }
            LoginEvent::Secret(question) => {
                let Asker::Account { machine, host, .. } = &question.asker else {
                    panic!("an account should ask: {:?}", question.asker);
                };
                asked_list.push(format!("password {machine} {host} {}", question.is_retry));
                // longer than the operator's ConnectTimeout, as a person who types is
                sleep(Duration::from_millis(1_500)).await;
                question.answer(
                    Secret::new(bench.password.clone()).expect("the password should be accepted"),
                );
            }
            LoginEvent::Connected => is_connected = true,
        }
    }
    drop(place);
    tracing::info!(asked_list = ?asked_list, step_list = ?step_list, "jump_login");
    let is_shared_outside = shared.exists();
    let group = run_well(&connection, &ServerCommand::new("hostname")).await;
    connection.close().await;
    assert_eq!(
        asked_list,
        [
            "key jump",
            "password jump 127.0.0.1 false",
            "key inner",
            "password inner server false",
        ],
        "each machine should ask for itself"
    );
    assert_eq!(
        step_list,
        [
            (0, LoginStep::ReachingServer),
            (0, LoginStep::CheckingHostKey),
            (0, LoginStep::LoggingIn),
            (0, LoginStep::Done),
            (1, LoginStep::ReachingServer),
            (1, LoginStep::CheckingHostKey),
            (1, LoginStep::LoggingIn),
            (1, LoginStep::Done),
        ],
        "each machine should get its own steps"
    );
    assert!(!group.trim().is_empty(), "the command should run");
    assert!(!is_shared_outside, "the jump login should not be shared");
}

/// - A server and its jump host with the same account at the same address are still told apart
///
/// # Example
/// - Input: `twin`, which is the jump host itself, reached through itself as `127.0.0.1`
/// - Output: one question for `jump` and one for `twin`, and neither counts as a second try
#[tokio::test(flavor = "multi_thread")]
async fn same_account_is_told_apart() {
    let Some(bench) = Workbench::open("same_account_is_told_apart") else {
        return;
    };
    let connection = bench.connection(
        "twin",
        "Host twin\n  HostName 127.0.0.1\n  Port 22\n  ProxyJump jump\nHost *",
    );
    let event_list = lead_login(&connection, &[&bench.password, &bench.password])
        .await
        .expect("the login should succeed");
    connection.close().await;
    let account = |machine: &str| {
        format!(
            "Account {{ machine: \"{machine}\", user: \"folio\", host: \"127.0.0.1\" }} retry=false"
        )
    };
    let asked_list = event_list
        .into_iter()
        .filter(|event| event.contains("retry="))
        .collect::<Vec<_>>();
    assert_eq!(
        asked_list,
        [account("jump"), account("twin")],
        "each machine should ask under its own name"
    );
}

/// - A changed host key ends the login with both fingerprints, before any password question
/// - The operator's settings and the loopback address change nothing about it
///
/// # Example
/// - Input: a known hosts file with a foreign key, and `StrictHostKeyChecking no`
/// - Output: `Error::HostKeyChanged` with line `2`, for the server and for the jump host
#[tokio::test(flavor = "multi_thread")]
async fn changed_host_key_ends_login() {
    let Some(bench) = Workbench::open("changed_host_key_ends_login") else {
        return;
    };
    let loose_lines = "StrictHostKeyChecking no\nUserKnownHostsFile /dev/null\n\
                       NoHostAuthenticationForLocalhost yes\nVerifyHostKeyDNS yes\n\
                       UpdateHostKeys yes\nBatchMode yes";
    for (host, machine, port) in [
        ("web", "web", &bench.port),
        ("inner", "jump", &bench.jump_port),
    ] {
        let recorded = bench.record_foreign_key(&format!("[127.0.0.1]:{port}"));
        let connection = bench.connection(host, loose_lines);
        let before = fs::read(bench.path("known_hosts")).expect("the file should be there");
        let err = lead_login(&connection, &[])
            .await
            .expect_err("a changed key should end the login");
        tracing::info!(error = ?err, "host_key_changed");
        let Error::HostKeyChanged(change) = err else {
            panic!("the reason should be the key: {err:?}");
        };
        let key = change
            .recorded_key
            .expect("the recorded key should be found");
        assert_eq!(change.machine, machine, "the right machine should be named");
        assert_eq!(key.fingerprint, Some(recorded), "it should be shown");
        assert_eq!(key.line_number, 2, "the line should be named");
        assert_eq!(
            Path::new(&key.file),
            bench.path("known_hosts"),
            "the file should be named"
        );
        assert!(
            change.sent_fingerprint.starts_with("SHA256:"),
            "the new key should be shown"
        );
        assert_eq!(
            fs::read(bench.path("known_hosts")).expect("the file should be there"),
            before,
            "nothing should be recorded"
        );
        fs::remove_file(bench.path("foreign")).expect("the foreign key should be deleted");
    }
}

/// - An unknown host key that nobody trusts is not recorded, and cancels the login
///
/// # Example
/// - Input: the question about the key is dropped, as **Cancel** does
/// - Output: `Error::LoginCancelled`, and no known hosts file
#[tokio::test(flavor = "multi_thread")]
async fn untrusted_host_key_is_not_recorded() {
    let Some(bench) = Workbench::open("untrusted_host_key_is_not_recorded") else {
        return;
    };
    let connection = bench.connection("web", "StrictHostKeyChecking accept-new");
    let mut login = connection.log_in().await.expect("the login should start");
    let outcome = loop {
        match login.next_event().await {
            Ok(LoginEvent::HostKey(question)) => drop(question),
            Ok(LoginEvent::Progress(_)) => {}
            other => break other,
        }
    };
    tracing::info!(outcome = ?outcome, "key_not_trusted");
    assert!(
        matches!(outcome, Err(Error::LoginCancelled)),
        "the login should be cancelled"
    );
    assert!(
        !bench.path("known_hosts").exists(),
        "the key should not be recorded"
    );

    let mut login = connection.log_in().await.expect("a new login should start");
    let _ = login.next_event().await;
    drop(login);
    let state = timeout(Duration::from_secs(5), connection.watch().next_change()).await;
    assert_eq!(
        state,
        Ok(Some(ConnectionState::NotConnected)),
        "a dropped login should end by itself"
    );
}

/// - Hostile names reach the script unchanged, and none of them runs or passes as an option
///
/// # Example
/// - Input: `$(touch pwned)`, quotes, a line break at the end, and `-rf`
/// - Output: the same names, and no file `pwned`
#[tokio::test(flavor = "multi_thread")]
async fn hostile_name_runs_nothing() {
    let Some(bench) = Workbench::open("hostile_name_runs_nothing") else {
        return;
    };
    let connection = bench.connection("web", "");
    bench.log_in(&connection).await;
    let name_list: [&[u8]; 9] = [
        b"$(touch pwned)",
        b"`touch pwned`; touch pwned & | \" ' \\ \\\\ !! * ~",
        b"'; touch pwned; '",
        b"-rf",
        b"ends with a line break\n\n",
        "ti\u{1ebf}ng vi\u{1ec7}t".as_bytes(),
        b"not UTF-8 \xff\xfe",
        b"%s %n \\n \\0101",
        b"",
    ];
    let command = name_list.iter().fold(
        ServerCommand::new(
            "d=$(mktemp -d) && cd \"$d\" || exit 1\n\
             printf '%s\\0' \"$@\"\n\
             mkdir -- \"$1\" \"$2\" \"$4\" && ls -d -- \"$4\" # it's a comment!\n\
             test -e pwned && echo PWNED\n\
             cd / && rm -r -- \"$d\"; exit 7",
        ),
        |command, name| command.argument(name),
    );
    let output = connection
        .run_command(&command, MAX_OUTPUT)
        .await
        .expect("the command should run");
    let endless = ServerCommand::new("while :; do echo 0123456789; done");
    let cut = connection
        .run_command(&endless, 100)
        .await
        .expect("an endless output should be cut");
    let refused = connection
        .run_command(&ServerCommand::new("true").argument("a\0b"), MAX_OUTPUT)
        .await;
    connection.close().await;
    tracing::info!(output = ?output, "hostile_names");
    let mut expected = name_list.join(&0);
    expected.extend(b"\0-rf\n");
    assert_eq!(output.stdout, expected, "each name should arrive unchanged");
    assert_eq!(output.exit_code, Some(7), "the exit code should arrive");
    assert!(
        matches!(&cut, CommandOutput { exit_code: None, is_cut: true, stdout, .. } if stdout.len() == 100),
        "the output should stop at the limit: {cut:?}"
    );
    assert!(
        matches!(refused, Err(Error::BadCommand { .. })),
        "a zero byte should be refused"
    );
}

/// - A greeting of the server is not read as a result, and an account without a shell is told apart
///
/// # Example
/// - Input: a key whose login prints `Welcome` first, then one that only prints it
/// - Output: `folio`, then `Error::CommandRefused`
#[tokio::test(flavor = "multi_thread")]
async fn greeting_is_not_a_result() {
    let greeting = r#"command="echo Welcome 123; echo note >&2; eval \"$SSH_ORIGINAL_COMMAND\"""#;
    for (option_text, has_shell) in [(greeting, true), (r#"command="echo Welcome""#, false)] {
        let Some(bench) = Workbench::open("greeting_is_not_a_result") else {
            return;
        };
        let line = bench.add_key("", option_text).await;
        let connection = bench.connection("web", &line);
        let is_open = lead_login(&connection, &[]).await.is_ok();
        let outcome = connection
            .run_command(&ServerCommand::new("whoami; echo late >&2"), MAX_OUTPUT)
            .await;
        connection.close().await;
        bench.remove_key().await;
        tracing::info!(is_open, outcome = ?outcome, "greeting_parted");
        assert!(is_open, "the key should log in");
        match outcome {
            Ok(output) => {
                assert!(has_shell, "a login without a shell should give no result");
                assert_eq!(output.stdout, b"folio\n", "the greeting should be left out");
                assert_eq!(output.stderr, b"late\n", "the note should be left out");
            }
            Err(err) => assert!(
                !has_shell && matches!(err, Error::CommandRefused { .. }),
                "only the missing shell should fail: {err:?}"
            ),
        }
    }
}

/// - A session that the server refuses fails, and never logs in by itself
///
/// # Example
/// - Input: more file transfers than the server allows on one connection
/// - Output: `Error::SessionRefused`, while the open ones and the connection go on
#[tokio::test(flavor = "multi_thread")]
async fn refused_session_does_not_log_in() {
    let Some(bench) = Workbench::open("refused_session_does_not_log_in") else {
        return;
    };
    // a key with no passphrase would let a session log in by itself without a question
    let line = bench.add_key("", "").await;
    let connection = bench.connection("web", &line);
    let is_open = lead_login(&connection, &[]).await.is_ok();
    let mut transfer_list = Vec::new();
    let mut refused_list = Vec::new();
    for _ in 0..12 {
        let mut transfer = connection
            .open_file_transfer()
            .await
            .expect("the SSH program should start");
        if greets_sftp(&mut transfer).await {
            transfer_list.push(transfer);
        } else {
            refused_list.push(transfer.session.end_reason().await);
        }
    }
    let command = ServerCommand::new("whoami");
    let while_full = connection.run_command(&command, MAX_OUTPUT).await;
    let state = connection.state();
    let open_count = transfer_list.len();
    transfer_list.clear();
    sleep(Duration::from_millis(500)).await;
    let after = connection.run_command(&command, MAX_OUTPUT).await;
    connection.close().await;
    bench.remove_key().await;
    tracing::info!(open_count, refused_list = ?refused_list, while_full = ?while_full, "sessions");
    assert!(is_open, "the key should log in");
    assert_eq!(open_count, 10, "the server allows 10 sessions");
    assert!(
        refused_list
            .iter()
            .chain(while_full.as_ref().err())
            .all(|err| matches!(err, Error::SessionRefused { .. })),
        "each further session should be refused"
    );
    assert!(while_full.is_err(), "a command is a session too");
    assert_eq!(state, ConnectionState::Connected, "the login should stand");
    assert!(
        after.is_ok(),
        "a free place should be used again: {after:?}"
    );
}

/// - A network that falls silent is noticed within 45 seconds, and the same connection logs in again
///
/// # Example
/// - Input: a relay that stops to pass anything on
/// - Output: the run logs `silence_noticed` with `elapsed_ms` of at most 45,000
#[tokio::test(flavor = "multi_thread")]
async fn silent_network_is_noticed() {
    let Some(mut bench) = Workbench::open("silent_network_is_noticed") else {
        return;
    };
    let (relay_port, switch) = start_relay(&bench.port).await;
    bench.port = relay_port.to_string();
    let connection = bench.connection("web", "ServerAliveInterval 0");
    bench.log_in(&connection).await;
    let mut transfer = connection
        .open_file_transfer()
        .await
        .expect("the file transfer should start");
    assert!(greets_sftp(&mut transfer).await, "it should answer");
    assert!(
        transfer.session.is_current(),
        "it should belong to the open login"
    );
    switch.send_replace(true);
    let elapsed = wait_until_lost(&connection, Duration::from_secs(50)).await;
    assert!(
        !transfer.session.is_current(),
        "a lost login should carry no session"
    );
    tracing::info!(elapsed_ms = elapsed.as_millis(), "silence_noticed");
    let mut rest = Vec::new();
    let _ = transfer.stream.read_to_end(&mut rest).await;
    let reason = transfer.session.end_reason().await;
    assert!(
        matches!(reason, Error::ConnectionLost { .. }),
        "the file transfer should say why it ended: {reason:?}"
    );
    let outcome = connection
        .run_command(&ServerCommand::new("true"), MAX_OUTPUT)
        .await;
    assert!(
        matches!(outcome, Err(Error::ConnectionLost { .. })),
        "a command should say that the connection is lost"
    );

    switch.send_replace(false);
    let event_list = bench.log_in(&connection).await;
    assert!(
        event_list.iter().any(|event| event.starts_with("Account")),
        "a new login should ask for the password again"
    );
    run_well(&connection, &ServerCommand::new("true")).await;
    connection.close().await;
}

/// - A connection that the server ends is noticed at once, also by a command that is running
///
/// # Example
/// - Input: a command that kills the server's side of its own connection
/// - Output: `Error::ConnectionLost`, and the state `Lost`
#[tokio::test(flavor = "multi_thread")]
async fn ended_server_is_noticed() {
    let Some(bench) = Workbench::open("ended_server_is_noticed") else {
        return;
    };
    let connection = bench.connection("web", "");
    bench.log_in(&connection).await;
    let outcome = connection
        .run_command(&ServerCommand::new("kill -9 $PPID; sleep 20"), MAX_OUTPUT)
        .await;
    let elapsed = wait_until_lost(&connection, Duration::from_secs(5)).await;
    tracing::info!(outcome = ?outcome, elapsed_ms = elapsed.as_millis(), "server_ended");
    assert!(
        matches!(outcome, Err(Error::ConnectionLost { .. })),
        "the running command should say that the connection is lost"
    );
}

/// - A command that takes longer than 30 seconds counts as a lost connection
///
/// # Example
/// - Input: `sleep 60`
/// - Output: `Error::ConnectionLost`, and the state `Lost`
#[tokio::test(flavor = "multi_thread")]
async fn slow_command_loses_connection() {
    let Some(bench) = Workbench::open("slow_command_loses_connection") else {
        return;
    };
    let connection = bench.connection("web", "");
    bench.log_in(&connection).await;
    let start = Instant::now();
    let outcome = connection
        .run_command(&ServerCommand::new("exec sleep 60"), MAX_OUTPUT)
        .await;
    tracing::info!(outcome = ?outcome, elapsed_ms = start.elapsed().as_millis(), "command_stopped");
    assert!(
        matches!(outcome, Err(Error::ConnectionLost { .. })),
        "the command should be given up"
    );
    assert_eq!(
        connection.state(),
        ConnectionState::Lost,
        "it should be lost"
    );
}

/// - The password is in no argument, variable, file, or log line, during and after the login
/// - The log is checked by `password_is_not_logged`, which reads the output of this test
///
/// # Example
/// - Input: a login that stops at the password question
/// - Output: the list of programs shows the SSH program, and nowhere the password
#[tokio::test(flavor = "multi_thread")]
async fn password_leaves_no_trace() {
    let Some(bench) = Workbench::open("password_leaves_no_trace") else {
        return;
    };
    let connection = bench.connection("web", "");
    let mut login = connection.log_in().await.expect("the login should start");
    let mut program_text = String::new();
    let mut is_connected = false;
    while !is_connected {
        match login.next_event().await.expect("the login should go on") {
            LoginEvent::Progress(_) => {}
            LoginEvent::HostKey(question) => question.trust(),
            LoginEvent::Secret(question) => {
                program_text.push_str(&list_programs());
                question.answer(
                    Secret::new(bench.password.clone()).expect("the password should be accepted"),
                );
                program_text.push_str(&list_programs());
            }
            LoginEvent::Connected => is_connected = true,
        }
    }
    program_text.push_str(&list_programs());
    let private_folder = program_text
        .split_whitespace()
        .filter_map(|word| word.strip_prefix("ControlPath="))
        .filter_map(|path| Path::new(path).parent())
        .find(|folder| {
            fs::read_to_string(folder.join("config"))
                .is_ok_and(|text| text.contains(&bench.path("config").display().to_string()))
        })
        .expect("the SSH program should run")
        .to_owned();
    let mut file_count = 0;
    for folder in [private_folder.as_path(), bench.folder.path()] {
        for entry in fs::read_dir(folder).expect("the folder should be readable") {
            let path = entry.expect("the entry should be readable").path();
            if path.is_file() {
                file_count += 1;
                let content = fs::read(&path).expect("the file should be readable");
                assert!(
                    !String::from_utf8_lossy(&content).contains(&bench.password),
                    "{} should not hold the password",
                    path.display()
                );
            }
        }
    }
    connection.close().await;
    tracing::info!(
        file_count,
        program_byte_count = program_text.len(),
        "searched"
    );
    assert!(
        program_text.contains(HELPER_PROGRAM) || program_text.contains("/usr/bin/ssh -v"),
        "the SSH program should be in the list"
    );
    assert!(
        !program_text.contains(&bench.password),
        "no argument or variable should hold the password"
    );
}

/// - Everything that a login writes to its log and its output is free of the password
///
/// # Example
/// - Input: the output of `password_leaves_no_trace` in a run of its own
/// - Output: the run logs `log_searched`
#[test]
fn password_is_not_logged() {
    let Some(bench) = Workbench::open("password_is_not_logged") else {
        return;
    };
    let output =
        run_tool(
            Command::new(std::env::current_exe().expect("the test program should be known"))
                .args(["--exact", "password_leaves_no_trace", "--nocapture"]),
        );
    let text = [output.stdout, output.stderr].concat();
    let text = String::from_utf8_lossy(&text);
    tracing::info!(byte_count = text.len(), "log_searched");
    assert!(text.contains("login_opened"), "the login should be logged");
    assert!(
        !text.contains(&bench.password),
        "the log should not hold the password"
    );
}

/// - A caller with a wrong code gets nothing, although it knows the socket
/// - The helper program itself does nothing when no SSH program asked
///
/// # Example
/// - Input: a helper that puts another code in front of its question
/// - Output: no question reaches the window, and the login ends
#[tokio::test(flavor = "multi_thread")]
async fn helper_needs_the_code() {
    let Some(bench) = Workbench::open("helper_needs_the_code") else {
        return;
    };
    let by_hand = Command::new(HELPER_PROGRAM)
        .arg("Password: ")
        .output()
        .expect("the helper should start");
    assert_eq!(by_hand.status.code(), Some(1), "nobody asked");
    assert!(by_hand.stdout.is_empty(), "there should be no answer");

    let helper = bench.path("helper.sh");
    fs::write(
        &helper,
        format!("#!/bin/sh\nFOLIO_HELPER_CODE=0123 exec '{HELPER_PROGRAM}' \"$@\"\n"),
    )
    .expect("the helper should be written");
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700))
        .expect("the helper should be made a program");
    let connection = SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program: helper,
            files: bench.files(""),
        },
    );
    let mut login = connection.log_in().await.expect("the login should start");
    let outcome = loop {
        match login.next_event().await {
            Ok(LoginEvent::Progress(_)) => {}
            other => break other,
        }
    };
    tracing::info!(outcome = ?outcome, "helper_refused");
    assert!(
        matches!(&outcome, Err(Error::LoginFailed { message, .. })
            if message == "Host key verification failed."),
        "no question should reach the window: {outcome:?}"
    );
}

/// - A question that the server wrote is shown as the server's words
/// - Starts a second SSH service in the container, which only the jump host can reach
///
/// # Example
/// - Input: a service that asks through its own dialog, with `Password: `
/// - Output: `Asker::Server` with that text
#[tokio::test(flavor = "multi_thread")]
async fn server_words_are_marked() {
    let Some(bench) = Workbench::open("server_words_are_marked") else {
        return;
    };
    let container = Command::new("docker")
        .args(["ps", "-q", "--filter"])
        .arg(format!("publish={}", bench.port))
        .output()
        .ok()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .filter(|container| !container.is_empty());
    let Some(container) = container else {
        tracing::warn!(
            test = "server_words_are_marked",
            reason = "no_docker",
            "test_skipped"
        );
        return;
    };
    let start = "/usr/sbin/sshd -p 2222 -o PidFile=/run/sshd_dialog.pid \
                 -o KbdInteractiveAuthentication=yes -o PasswordAuthentication=no";
    run_tool(Command::new("docker").args(["exec", &container, "sh", "-c", start]));
    let connection = bench.connection("inner:2222", "");
    let secret_list = [bench.password.as_str(), bench.password.as_str()];
    let outcome = lead_login(&connection, &secret_list).await;
    connection.close().await;
    let stop = "kill $(cat /run/sshd_dialog.pid)";
    run_tool(Command::new("docker").args(["exec", &container, "sh", "-c", stop]));
    let event_list = outcome.expect("the dialog should log in");
    assert!(
        event_list.iter().any(|event| {
            event.starts_with("Server { machine: \"inner\"")
                && event.contains("text: \"Password:\"")
        }),
        "the question should be marked: {event_list:?}"
    );
}

/// - A machine that cannot be reached, a name nobody knows, and broken settings are told apart
///
/// # Example
/// - Input: a closed port, `nowhere.invalid`, and a settings file with an unknown word
/// - Output: `NoSshServer`, `HostNotFound`, and `BadSettings`
#[tokio::test(flavor = "multi_thread")]
async fn failed_login_says_why() {
    let Some(bench) = Workbench::open("failed_login_says_why") else {
        return;
    };
    let closed_port = {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a free port should be found");
        listener.local_addr().expect("it should have a port").port()
    };
    let err = lead_login(&bench.connection(&format!("web:{closed_port}"), ""), &[])
        .await
        .expect_err("a closed port should fail");
    tracing::info!(error = %err, "login_failed");
    assert!(
        matches!(&err, Error::NoSshServer { machine, port }
            if machine == "web" && *port == closed_port),
        "the port should be named: {err:?}"
    );
    let err = lead_login(&bench.connection("nowhere.invalid", ""), &[])
        .await
        .expect_err("an unknown name should fail");
    assert!(
        matches!(&err, Error::HostNotFound { machine } if machine == "nowhere.invalid"),
        "the name should be named: {err:?}"
    );
    let err = lead_login(&bench.connection("web", "NoSuchSetting yes"), &[])
        .await
        .expect_err("broken settings should fail");
    tracing::info!(error = %err, "login_failed");
    assert!(
        matches!(&err, Error::BadSettings { message } if message.contains("line 1")),
        "the line should be named: {err:?}"
    );
}

/// - A login that a killed Folio left open is closed at the next start
/// - The test runs itself a second time as that Folio, and kills it
///
/// # Example
/// - Input: a run that is killed with an open connection
/// - Output: its SSH program ends, and its private folder is deleted
#[tokio::test(flavor = "multi_thread")]
async fn leftover_login_is_closed() {
    if let Some(folder) = std::env::var_os(LEFTOVER_FOLDER_VAR) {
        let bench = Workbench::open("leftover_login_is_closed").expect("the keys are set");
        let connection = bench.connection("web", "");
        bench.log_in(&connection).await;
        fs::write(Path::new(&folder).join("ready"), "").expect("the sign should be written");
        sleep(Duration::from_secs(60)).await;
        return;
    }
    let Some(bench) = Workbench::open("leftover_login_is_closed") else {
        return;
    };
    let mut folio = ProcessGuard(
        Command::new(std::env::current_exe().expect("the test program should be known"))
            .args(["--exact", "leftover_login_is_closed"])
            .env(LEFTOVER_FOLDER_VAR, bench.folder.path())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("the second run should start"),
    );
    for _ in 0..300 {
        if !bench.path("ready").exists() {
            sleep(Duration::from_millis(100)).await;
        }
    }
    let mark = format!("folio-ssh-{}-", folio.0.id());
    let is_open = list_programs().contains(&mark);
    folio.0.kill().expect("the second run should be killed");
    folio.0.wait().expect("the second run should end");
    let is_left_over = list_programs().contains(&mark);
    let deleted_count = close_leftover_logins().await;
    sleep(Duration::from_millis(300)).await;
    let is_closed = !list_programs().contains(&mark);
    tracing::info!(is_open, is_left_over, deleted_count, is_closed, "leftover");
    assert!(is_open, "the second run should have logged in");
    assert!(is_left_over, "a kill leaves the SSH program behind");
    assert!(deleted_count >= 1, "its folder should be deleted");
    assert!(is_closed, "its SSH program should have ended");
}

/// - A shell start holds the SSH program and the arguments of a session that cannot log in, with a
///   folder that travels as digits, and it needs the login it belongs to
///
/// # Example
/// - Input: a folder named `/tmp "x" $(id)`, before and after the login, and after the close
/// - Output: `Error::NotConnected`, then the arguments below, then `is_current` of `false`
#[tokio::test(flavor = "multi_thread")]
async fn shell_start_stays_inside_the_login() {
    let Some(bench) = Workbench::open("shell_start_stays_inside_the_login") else {
        return;
    };
    let connection = bench.connection("web", "");
    assert!(
        matches!(
            connection.prepare_shell(b"/tmp"),
            Err(Error::NotConnected { .. })
        ),
        "a shell needs a login"
    );
    bench.log_in(&connection).await;
    let start = connection
        .prepare_shell(b"/tmp \"x\" $(id)")
        .expect("a shell start should be made");
    let argument_list = start
        .argument_list
        .iter()
        .map(|argument| argument.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    tracing::info!(count = argument_list.len(), "shell_start_made");
    assert_eq!(
        start.program,
        Path::new("/usr/bin/ssh"),
        "the SSH program of the system"
    );
    for expected in [
        "-tt",
        "-F",
        "none",
        "ProxyCommand=/usr/bin/false",
        "ControlMaster=no",
    ] {
        assert!(
            argument_list.iter().any(|argument| argument == expected),
            "the arguments hold {expected}"
        );
    }
    let escape_at = argument_list
        .iter()
        .position(|argument| argument == "-e")
        .expect("the escape character is set");
    assert_eq!(
        argument_list[escape_at + 1],
        "none",
        "the escape character is off"
    );
    let command_line = argument_list.last().expect("the command line comes last");
    let (fixed, values) = command_line
        .rsplit_once("' folio ")
        .expect("the values follow the fixed text");
    assert!(
        fixed.starts_with("exec /bin/sh -c '"),
        "the fixed text starts the decoder"
    );
    assert!(
        values
            .chars()
            .all(|letter| letter.is_ascii_digit() || letter == ' '),
        "the folder travels as digits"
    );
    assert!(
        !values.starts_with(|letter: char| letter != '8'),
        "a quiet command carries no marker"
    );
    assert!(
        matches!(
            connection.prepare_shell(b"a\0b"),
            Err(Error::BadCommand { .. })
        ),
        "a zero byte in a folder is refused"
    );
    assert!(start.is_current(), "the shell belongs to the open login");
    for name in [
        "FOLIO_HELPER_SOCKET",
        "FOLIO_HELPER_CODE",
        "SSH_ASKPASS",
        "SSH_ASKPASS_REQUIRE",
        "SSH_ASKPASS_PROMPT",
    ] {
        assert!(
            HELPER_VARIABLE_LIST.contains(&name),
            "{name} is a variable of the helper"
        );
    }
    connection.close().await;
    assert!(!start.is_current(), "a closed login has no current shell");
    assert!(
        matches!(
            connection.prepare_shell(b"/tmp"),
            Err(Error::NotConnected { .. })
        ),
        "a closed connection gives no shell"
    );
}

/// - A long command hands out its output while it runs, and does not hold up a short one
/// - Closing its input ends it, on the server too
///
/// # Example
/// - Input: a script that prints a line, waits for its input to close, and prints another
/// - Output: the first line while it runs, the second one after, and the exit code `3`
#[tokio::test(flavor = "multi_thread")]
async fn command_stream_ends_with_its_input() {
    let Some(bench) = Workbench::open("command_stream_ends_with_its_input") else {
        return;
    };
    let connection = bench.connection("web", "");
    bench.log_in(&connection).await;
    let waits = ServerCommand::new("printf 'one %s\\n' \"$1\"; read -r x; echo two; exit 3")
        .argument("$(id)");
    let mut stream = connection
        .open_command(&waits)
        .await
        .expect("the command should start");
    let mut content = Vec::new();
    while !content.ends_with(b"\n") {
        let count = stream
            .read(&mut content)
            .await
            .expect("the output should be read");
        assert!(count > 0, "the command should still run");
    }
    let meanwhile = run_well(&connection, &ServerCommand::new("echo short")).await;
    let exit_code = stream.finish().await.expect("the command should end");
    tracing::info!(content = ?String::from_utf8_lossy(&content), meanwhile, exit_code, "stream_done");
    assert_eq!(
        content, b"one $(id)\n",
        "the first line, and the name as text"
    );
    assert_eq!(meanwhile, "short\n", "a short command runs beside it");
    assert_eq!(exit_code, Some(3), "the closed input ends the script");

    // a dropped stream closes the input as well, and gives its place to the next one
    let marked = ServerCommand::new("f=$(mktemp) && echo \"$f\" && read -r x; echo done >\"$f\"");
    let mut path_list = Vec::new();
    for _ in 0..3 {
        let mut stream = connection
            .open_command(&marked)
            .await
            .expect("each command should find a place");
        let mut content = Vec::new();
        while !content.ends_with(b"\n") {
            stream
                .read(&mut content)
                .await
                .expect("the path should be read");
        }
        path_list.push(String::from_utf8_lossy(&content).trim().to_owned());
    }
    let check = path_list.iter().fold(
        ServerCommand::new("sleep 1; for f; do cat -- \"$f\"; rm -f -- \"$f\"; done"),
        ServerCommand::argument,
    );
    let ended = run_well(&connection, &check).await;
    assert_eq!(
        ended, "done\ndone\ndone\n",
        "each script saw its input close"
    );
    connection.close().await;
    assert!(
        matches!(
            connection.open_command(&waits).await,
            Err(Error::NotConnected { .. })
        ),
        "a closed connection starts nothing"
    );
}

/// - A command that the caller writes to answers while it runs, and says at its end what it wrote
///   as errors
/// - Three run at once beside a search, and a fourth is refused instead of waiting
///
/// # Example
/// - Input: a script that gives each line back, and a word on its error output when the input ends
/// - Output: `back a` while it runs, then the exit code `4` with `no more`
#[tokio::test(flavor = "multi_thread")]
async fn input_command_answers_what_is_written() {
    let Some(bench) = Workbench::open("input_command_answers_what_is_written") else {
        return;
    };
    let connection = bench.connection("web", "");
    bench.log_in(&connection).await;
    let echoes = ServerCommand::new(
        "while read -r x; do echo \"back $x\"; done; echo 'no more' >&2; exit 4",
    );
    let mut stream = connection
        .open_input_command(&echoes)
        .await
        .expect("the command should start");
    let mut content = Vec::new();
    for line in ["a\n", "$(id)\n"] {
        stream
            .write(line.as_bytes())
            .await
            .expect("the line should be written");
        let line_count = content.iter().filter(|byte| **byte == b'\n').count();
        while content.iter().filter(|byte| **byte == b'\n').count() == line_count {
            let count = stream
                .read(&mut content)
                .await
                .expect("the answer should be read");
            assert!(count > 0, "the command should still run");
        }
    }
    let mut held_list = Vec::new();
    for _ in 0..2 {
        held_list.push(
            connection
                .open_input_command(&echoes)
                .await
                .expect("three should run at once"),
        );
    }
    let fourth = connection.open_input_command(&echoes).await;
    let search = connection
        .open_command(&ServerCommand::new("read -r x"))
        .await
        .expect("a search should find its own place");
    drop(search);
    let (exit_code, error_text) = stream
        .finish_with_error_text()
        .await
        .expect("the command should end");
    let error_text = String::from_utf8_lossy(&error_text).into_owned();
    tracing::info!(content = ?String::from_utf8_lossy(&content), exit_code, error_text, "input_done");
    assert_eq!(
        content, b"back a\nback $(id)\n",
        "each line should come back as text"
    );
    assert!(
        matches!(fourth, Err(Error::TooManySessions { limit: 3, .. })),
        "a fourth should be refused"
    );
    assert_eq!(exit_code, Some(4), "the closed input ends the script");
    assert!(
        error_text.contains("no more"),
        "the error text should come with the end"
    );
    connection.close().await;
    let mut held = held_list.remove(0);
    assert!(
        matches!(held.write(b"b\n").await, Err(Error::NotConnected { .. })),
        "a write after the login ended should say so"
    );
}
