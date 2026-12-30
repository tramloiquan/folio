//! smoke_remote_shell.rs — runs real shells on the test server, inside one login
//! - Every SSH file, answer script, and folder is made for one test and deleted with it
//! - Needs the servers of `docker/docker-compose.yml`, and skips itself without their config keys

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::PermissionsExt,
    path::Path,
    time::{Duration, Instant},
};

use shells::{
    Error, ScreenSize, Shell, ShellEnd, ShellEvent, ShellMachine, ShellOutput, open_remote_shell,
};
use ssh_connection::{HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions};
use tempfile::TempDir;
use tokio::time::{sleep, timeout};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// A test that waits longer than this has failed
const WAIT_LIMIT: Duration = Duration::from_secs(30);

/// More than any command of these tests prints
const MAX_OUTPUT: usize = 64 * 1024;

/// The size of the screen of most tests
const SIZE: ScreenSize = ScreenSize {
    row_count: 24,
    column_count: 80,
};

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// A logged-in connection to the test server, and the files that made it
struct Bench {
    temp: TempDir,
    connection: SshConnection,
}

impl Bench {
    /// - Reads the config keys of the test server, and logs in once
    /// - The answer script counts every question it is asked, in `answer.sh.count`
    ///
    /// # Arguments
    /// - `test`: the name of the test, for the skip line
    ///
    /// # Returns
    /// - the bench, or `None` when the server is not configured
    ///
    /// # Example
    /// - Input: a machine with an empty `.env`
    /// - Output: `None`, and the line `test_skipped`
    async fn open(test: &str) -> Option<Self> {
        sysconf::init_logging();
        let (Ok(port), Ok(password)) = (
            sysconf::conf("FOLIO_TEST_SSH_PORT"),
            sysconf::conf("FOLIO_TEST_SSH_PASSWORD"),
        ) else {
            tracing::warn!(test, reason = "no_test_servers", "test_skipped");
            return None;
        };
        let temp = tempfile::tempdir().expect("a temporary folder should be made");
        let connection = make_connection(temp.path(), port, password);
        log_in(&connection).await;
        Some(Self { temp, connection })
    }

    /// - Counts the questions that the SSH program asked so far
    ///
    /// # Returns
    /// - the number of calls of the answer script
    ///
    /// # Example
    /// - Input: one login with an unknown host key and a password
    /// - Output: `2`
    fn question_count(&self) -> usize {
        fs::read_to_string(self.temp.path().join("answer.sh.count"))
            .map(|text| text.lines().count())
            .unwrap_or(0)
    }

    /// - Runs a command on the server, and gives its output
    ///
    /// # Arguments
    /// - `script`: the script, which finds its values in `"$1"` and `"$2"`
    /// - `value_list`: the values
    ///
    /// # Returns
    /// - the exit code and the text of the output
    ///
    /// # Example
    /// - Input: `printf %s "$1"` and `a b`
    /// - Output: `(0, "a b")`
    async fn run(&self, script: &'static str, value_list: &[&str]) -> (Option<i32>, String) {
        let mut command = ServerCommand::new(script);
        for value in value_list {
            command = command.argument(value);
        }
        let output = self
            .connection
            .run_command(&command, MAX_OUTPUT)
            .await
            .expect("the command should run");
        (
            output.exit_code,
            String::from_utf8_lossy(&output.stdout).into_owned(),
        )
    }

    /// - Starts a shell in a folder of the server
    ///
    /// # Arguments
    /// - `folder`: the folder on the server
    ///
    /// # Returns
    /// - the shell and its output
    ///
    /// # Example
    /// - Input: `/tmp`
    /// - Output: a shell on the test server in `/tmp`
    async fn start(&self, folder: &str) -> (Shell, ShellOutput) {
        open_remote_shell(&self.connection, folder, SIZE)
            .await
            .expect("a remote shell should start")
    }

    /// - Ends the login, and with it every session
    ///
    /// # Example
    /// - Input: a test that is done
    /// - Output: no SSH program of the test is left
    async fn close(self) {
        self.connection.close().await;
    }
}

/// - Prepares a connection whose questions a small script answers, in place of Folio
///
/// # Arguments
/// - `temp`: the folder for the SSH files
/// - `port`: the port of the test server
/// - `password`: the password of the test account
///
/// # Returns
/// - a connection that is not logged in
///
/// # Example
/// - Input: the port and the password of the test server
/// - Output: a connection that needs no operator
fn make_connection(temp: &Path, port: &str, password: &str) -> SshConnection {
    let helper_program = temp.join("answer.sh");
    fs::write(
        &helper_program,
        "#!/bin/sh\necho x >> \"$0.count\"\n\
         case $1 in *fingerprint*) echo yes ;; *) cat \"$0.txt\" ;; esac\n",
    )
    .expect("the script should be written");
    fs::set_permissions(&helper_program, Permissions::from_mode(0o700))
        .expect("the script should be made runnable");
    fs::write(temp.join("answer.sh.txt"), format!("{password}\n"))
        .expect("the answer should be written");
    let settings = temp.join("config");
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
            files: SshFiles::for_test(&temp.join("known_hosts"), &settings)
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
/// - Input: a connection that was never logged in
/// - Output: the state `Connected`
async fn log_in(connection: &SshConnection) {
    let mut login = connection.log_in().await.expect("the login should start");
    while !matches!(
        login.next_event().await.expect("the login should go on"),
        LoginEvent::Connected
    ) {}
}

/// - Types a line as the Enter key would end it
///
/// # Arguments
/// - `shell`: the shell
/// - `line`: the text of the line
///
/// # Example
/// - Input: `pwd`
/// - Output: the shell runs `pwd`
async fn type_line(shell: &Shell, line: &str) {
    shell
        .send_keys(format!("{line}\r").as_bytes())
        .await
        .expect("the shell should take the keys");
}

/// - Reads output until a text shows up
///
/// # Arguments
/// - `output`: the output of the shell
/// - `text`: what to wait for
///
/// # Returns
/// - everything read so far, which holds the text
///
/// # Example
/// - Input: `24 80` after `stty size`
/// - Output: the bytes up to and including `24 80`
async fn read_until_text(output: &mut ShellOutput, text: &str) -> String {
    let mut content = Vec::new();
    let found = timeout(WAIT_LIMIT, async {
        while !String::from_utf8_lossy(&content).contains(text) {
            match output.next_event().await {
                Some(ShellEvent::Output(chunk)) => content.extend(chunk),
                other => panic!("the output ended before {text:?}: {other:?}"),
            }
        }
    })
    .await;
    let text_read = String::from_utf8_lossy(&content).into_owned();
    assert!(
        found.is_ok(),
        "{text:?} should have shown up; got {text_read:?}"
    );
    text_read
}

/// - Reads output to the end of the shell
///
/// # Arguments
/// - `output`: the output of the shell
///
/// # Returns
/// - everything the shell printed, and how it ended
///
/// # Example
/// - Input: a shell that read `exit 5`
/// - Output: its last words, and `Exited { exit_code: Some(5) }`
async fn read_to_end(output: &mut ShellOutput) -> (String, ShellEnd) {
    let mut content = Vec::new();
    let end = timeout(WAIT_LIMIT, async {
        loop {
            match output.next_event().await {
                Some(ShellEvent::Output(chunk)) => content.extend(chunk),
                Some(ShellEvent::Ended(end)) => break end,
                None => panic!("the output ended with no end event"),
            }
        }
    })
    .await
    .expect("the shell should end");
    (String::from_utf8_lossy(&content).into_owned(), end)
}

/// - Waits until the server has no program with a text in its command line
///
/// # Arguments
/// - `bench`: the logged-in connection
/// - `pattern`: a pattern for `grep`, written so that it does not match itself
///
/// # Example
/// - Input: `[s]leep 3181` after the shell was closed
/// - Output: returns once `ps` on the server lists none
async fn wait_until_gone(bench: &Bench, pattern: &str) {
    let start = Instant::now();
    loop {
        let (_, count) = bench
            .run("ps -eo args= | grep -c -- \"$1\"; true", &[pattern])
            .await;
        if count.trim() == "0" {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "{pattern:?} should be gone from the server within 10 seconds"
        );
        sleep(Duration::from_millis(200)).await;
    }
}

/// - Asks the shell whether a program runs, until it gives the wanted answer or 10 seconds pass
///
/// # Arguments
/// - `shell`: the shell on the server
/// - `is_wanted`: the answer to wait for
///
/// # Returns
/// - the last answer, which is the wanted one unless the time ran out
///
/// # Example
/// - Input: a shell that just started `sleep 3184`, and `true`
/// - Output: `true` once the shell on the server has handed its terminal to `sleep`
async fn wait_for_program(shell: &Shell, is_wanted: bool) -> bool {
    let start = Instant::now();
    let mut is_running = shell.is_program_running().await;
    while is_running != is_wanted && start.elapsed() < Duration::from_secs(10) {
        sleep(Duration::from_millis(200)).await;
        is_running = shell.is_program_running().await;
    }
    is_running
}

//////////////////////////////////////////////////////////////////////
// REMOTE SHELL TESTS
//////////////////////////////////////////////////////////////////////

/// - A shell opens in a folder whose name tries to run commands, with no further question, and
///   nothing but the shell's own words reaches the screen
///
/// # Example
/// - Input: a folder named `/tmp/folio shell $(touch pwned)'q"`, then `pwd` and `exit 5`
/// - Output: the shell prints that name, `~/pwned` does not exist, and the code `5` comes back
#[tokio::test(flavor = "multi_thread")]
async fn remote_shell_opens_in_a_hostile_folder_with_one_login() {
    sysconf::init_logging();
    let Some(bench) = Bench::open("remote_shell_opens_in_a_hostile_folder_with_one_login").await
    else {
        return;
    };
    let folder = format!("/tmp/folio shell $(touch pwned)'q\"{}", std::process::id());
    bench.run("mkdir -p -- \"$1\"", &[&folder]).await;
    let questions = bench.question_count();
    assert_eq!(
        questions, 2,
        "the login asked for the host key and the password once"
    );
    let (shell, mut output) = bench.start(&folder).await;
    assert_eq!(
        shell.machine(),
        &ShellMachine::Server {
            host: "web".to_owned()
        },
        "the machine is the server"
    );
    type_line(
        &shell,
        "pwd; echo n-$((6*7)); printenv | grep -c -E 'FOLIO_HELPER|SSH_ASKPASS'",
    )
    .await;
    type_line(&shell, "exit 5").await;
    let (text, end) = read_to_end(&mut output).await;
    tracing::info!(length = text.len(), "remote_transcript");
    bench.run("rm -rf -- \"$1\"", &[&folder]).await;
    let (_, pwned) = bench
        .run("test -e ~/pwned && echo yes || echo no", &[])
        .await;
    assert_eq!(pwned.trim(), "no", "the folder name ran no command");
    assert!(
        text.contains(&format!("{folder}\r\n")),
        "the shell should start in the folder"
    );
    assert!(text.contains("n-42"), "the command should print its result");
    assert!(
        text.contains("\r\n0\r\n"),
        "the shell holds none of the helper variables"
    );
    assert!(
        text.lines().all(|line| {
            let line = line.trim();
            line.len() < 10 || !line.chars().all(|letter| letter.is_ascii_digit())
        }),
        "no marker of the command encoding shows on the screen"
    );
    assert_eq!(
        end,
        ShellEnd::Exited { exit_code: Some(5) },
        "the exit code comes back"
    );
    assert_eq!(
        bench.question_count(),
        questions,
        "the shell never asks a question of its own"
    );
    bench.close().await;
}

/// - The size of the screen reaches the server's terminal at the start and after a resize
///
/// # Example
/// - Input: `stty size` at 24 by 80, then 40 by 120
/// - Output: `24 80`, then `40 120`
#[tokio::test(flavor = "multi_thread")]
async fn remote_shell_follows_the_size_of_the_screen() {
    sysconf::init_logging();
    let Some(bench) = Bench::open("remote_shell_follows_the_size_of_the_screen").await else {
        return;
    };
    let (shell, mut output) = bench.start("/tmp").await;
    type_line(&shell, "stty size").await;
    read_until_text(&mut output, "24 80").await;
    shell
        .resize(ScreenSize {
            row_count: 40,
            column_count: 120,
        })
        .await
        .expect("the shell should take the new size");
    // the SSH program passes the change on a moment after the terminal changed
    sleep(Duration::from_millis(300)).await;
    type_line(&shell, "stty size").await;
    read_until_text(&mut output, "40 120").await;
    shell.close().await;
    bench.close().await;
}

/// - A missing folder leaves the shell in the home folder, and a new shell starts after the old one
///   ended, in the same login
///
/// # Example
/// - Input: `/no/such/folder`, `exit`, and then a second shell
/// - Output: the first prints `/home/folio`, and the second prints its result
#[tokio::test(flavor = "multi_thread")]
async fn remote_shell_starts_again_after_it_ended() {
    sysconf::init_logging();
    let Some(bench) = Bench::open("remote_shell_starts_again_after_it_ended").await else {
        return;
    };
    let (shell, mut output) = bench.start("/no/such/folder").await;
    type_line(&shell, "pwd; exit").await;
    let (text, end) = read_to_end(&mut output).await;
    assert!(
        text.contains("/home/folio\r\n"),
        "the shell stays in the home folder"
    );
    assert_eq!(
        end,
        ShellEnd::Exited { exit_code: Some(0) },
        "the shell exited"
    );
    let (next_shell, mut next_output) = bench.start("/tmp").await;
    type_line(&next_shell, "echo again-$((6*7))").await;
    read_until_text(&mut next_output, "again-42").await;
    next_shell.close().await;
    assert_eq!(
        bench.question_count(),
        2,
        "the second shell asked nothing either"
    );
    bench.close().await;
}

/// - A lost connection ends the shell with a message of its own, and not as an exit
///
/// # Example
/// - Input: a shell that runs `sleep 3180`, and the connection given up as lost
/// - Output: the event `Ended(ConnectionLost)`
#[tokio::test(flavor = "multi_thread")]
async fn remote_shell_ends_when_the_connection_is_lost() {
    sysconf::init_logging();
    let Some(bench) = Bench::open("remote_shell_ends_when_the_connection_is_lost").await else {
        return;
    };
    let (shell, mut output) = bench.start("/tmp").await;
    type_line(&shell, "sleep 3180").await;
    sleep(Duration::from_millis(500)).await;
    bench.connection.report_lost();
    let (_, end) = read_to_end(&mut output).await;
    assert_eq!(
        end,
        ShellEnd::ConnectionLost,
        "the end names the lost connection"
    );
    assert!(!shell.is_running(), "an ended shell is not running");
    bench.close().await;
}

/// - Closing the shell leaves no shell and no program on the server
///
/// # Example
/// - Input: `sleep 3181 & sleep 3182`, and then `close`
/// - Output: `ps` on the server lists neither within 10 seconds
#[tokio::test(flavor = "multi_thread")]
async fn closing_a_remote_shell_leaves_no_process_on_the_server() {
    sysconf::init_logging();
    let Some(bench) = Bench::open("closing_a_remote_shell_leaves_no_process_on_the_server").await
    else {
        return;
    };
    let (shell, mut output) = bench.start("/tmp").await;
    type_line(&shell, "sleep 3181 & sleep 3182").await;
    sleep(Duration::from_millis(800)).await;
    let (_, count) = bench
        .run("ps -eo args= | grep -c -- \"$1\"", &["[s]leep 318[12]"])
        .await;
    assert_eq!(count.trim(), "2", "both programs run before the close");
    shell.close().await;
    assert!(
        timeout(Duration::from_secs(1), output.next_event())
            .await
            .is_ok(),
        "the output of a closed shell ends"
    );
    wait_until_gone(&bench, "[s]leep 318[12]").await;
    bench.close().await;
}

/// - Dropping the handle and the output ends the shell on the server, as a closed window does
///
/// # Example
/// - Input: `sleep 3183`, and both handles dropped
/// - Output: `ps` on the server lists no `sleep 3183` within 10 seconds
#[tokio::test(flavor = "multi_thread")]
async fn dropping_a_remote_shell_leaves_no_process_on_the_server() {
    sysconf::init_logging();
    let Some(bench) = Bench::open("dropping_a_remote_shell_leaves_no_process_on_the_server").await
    else {
        return;
    };
    let (shell, output) = bench.start("/tmp").await;
    type_line(&shell, "sleep 3183").await;
    sleep(Duration::from_millis(800)).await;
    drop(shell);
    drop(output);
    wait_until_gone(&bench, "[s]leep 3183").await;
    bench.close().await;
}

/// - The shell on the server tells a program in front of it from its own prompt, through the
///   open connection, and leaves no note of its number on the server once it ends
///
/// # Example
/// - Input: the prompt, then `sleep 3184`, then `Ctrl+C`, then a close
/// - Output: `false`, `true`, `false`, and no `folio-shell-` file with its number in `/tmp`
#[tokio::test(flavor = "multi_thread")]
async fn remote_shell_tells_a_running_program() {
    sysconf::init_logging();
    let Some(bench) = Bench::open("remote_shell_tells_a_running_program").await else {
        return;
    };
    let (shell, mut output) = bench.start("/tmp").await;
    type_line(&shell, "echo \"PID-$$-$((1+2))\"").await;
    let ready = read_until_text(&mut output, "-3\r\n").await;
    let shell_pid = ready
        .rsplit("PID-")
        .next()
        .and_then(|rest| rest.split('-').next())
        .expect("the shell should print its number")
        .to_owned();
    assert!(
        !shell.is_program_running().await,
        "a shell at its prompt runs no program"
    );
    type_line(&shell, "sleep 3184").await;
    let is_running = wait_for_program(&shell, true).await;
    tracing::info!(is_running, "program_in_front");
    assert!(is_running, "sleep 3184 runs in front of the shell");
    shell
        .send_keys(b"\x03")
        .await
        .expect("the shell should take Ctrl+C");
    assert!(
        !wait_for_program(&shell, false).await,
        "the shell is in front again after Ctrl+C"
    );
    let (_, note_count) = bench
        .run(
            "grep -lx -- \"$1\" /tmp/folio-shell-* | wc -l",
            &[&shell_pid],
        )
        .await;
    assert_eq!(
        note_count.trim(),
        "1",
        "the shell has its note while it runs"
    );
    shell.close().await;
    let (_, note_count) = bench
        .run(
            "grep -lx -- \"$1\" /tmp/folio-shell-* | wc -l",
            &[&shell_pid],
        )
        .await;
    tracing::info!(note_count = note_count.trim(), "notes_left");
    assert_eq!(
        note_count.trim(),
        "0",
        "no note of the shell stays on the server"
    );
    bench.close().await;
}

/// - A shell needs the login of the window, and never makes one
///
/// # Example
/// - Input: a connection that was never logged in
/// - Output: `Error::Ssh` with the name of the server
#[tokio::test(flavor = "multi_thread")]
async fn remote_shell_needs_a_login() {
    sysconf::init_logging();
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let connection = make_connection(temp.path(), "1", "unused");
    let result = open_remote_shell(&connection, "/tmp", SIZE).await;
    assert!(
        matches!(result, Err(Error::Ssh(_))),
        "a shell without a login is refused"
    );
    assert!(
        !temp.path().join("answer.sh.count").exists(),
        "no question was asked, so no login was tried"
    );
}
