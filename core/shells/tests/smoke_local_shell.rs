//! smoke_local_shell.rs — runs real shells under a real terminal, and tries to break their limits
//! - Every shell is a bash with no start-up files, a home folder made for the test, and no history
//! - The operator's own shell, files, and history are never touched

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use shells::{
    Error, MAX_KEY_BYTE_COUNT, MAX_WAITING_CHUNK_COUNT, ScreenSize, Shell, ShellEnd, ShellEvent,
    ShellMachine, ShellOutput, open_local_program, open_local_shell,
};
use tempfile::TempDir;
use tokio::time::{sleep, timeout};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The shell of every test, which both macOS and Linux have
const BASH: &str = "/bin/bash";

/// No start-up files of the operator
const BASH_ARGUMENT_LIST: [&str; 2] = ["--norc", "--noprofile"];

/// A test that waits longer than this has failed
const WAIT_LIMIT: Duration = Duration::from_secs(30);

/// The size of the screen of most tests
const SIZE: ScreenSize = ScreenSize {
    row_count: 24,
    column_count: 80,
};

/// The variable that makes a second run of the test program do the work of one test
const INNER_VAR: &str = "FOLIO_TEST_SHELLS_INNER";

/// Variables that start the password helper, with made-up values
const HELPER_VALUE_LIST: [(&str, &str); 5] = [
    ("FOLIO_HELPER_SOCKET", "/tmp/made-up-socket"),
    ("FOLIO_HELPER_CODE", "made-up-code"),
    ("SSH_ASKPASS", "/tmp/made-up-helper"),
    ("SSH_ASKPASS_REQUIRE", "force"),
    ("SSH_ASKPASS_PROMPT", "confirm"),
];

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// The folders of one test: a home folder for the shell, and the work folder it starts in
struct Bench {
    temp: TempDir,
}

impl Bench {
    /// - Makes the folders of one test
    ///
    /// # Returns
    /// - the bench, whose folders are deleted with it
    ///
    /// # Example
    /// - Input: nothing
    /// - Output: `/tmp/.tmpXa91/home` and `/tmp/.tmpXa91/work`
    fn new() -> Self {
        sysconf::init_logging();
        let temp = tempfile::tempdir().expect("a temporary folder should be made");
        for name in ["home", "work"] {
            fs::create_dir(temp.path().join(name)).expect("a folder of the bench should be made");
        }
        Self { temp }
    }

    /// - Gives the folder where the shell starts
    ///
    /// # Returns
    /// - the path of `work`
    ///
    /// # Example
    /// - Input: a bench
    /// - Output: `/tmp/.tmpXa91/work`
    fn work(&self) -> PathBuf {
        self.temp.path().join("work")
    }

    /// - Starts a bash that reads none of the operator's files and writes no history
    ///
    /// # Returns
    /// - the shell and its output
    ///
    /// # Example
    /// - Input: a bench
    /// - Output: a bash whose first output is its prompt
    async fn start(&self) -> (Shell, ShellOutput) {
        let home = self.temp.path().join("home");
        open_local_program(
            Path::new(BASH),
            &BASH_ARGUMENT_LIST,
            &self.work(),
            SIZE,
            &[
                ("HOME", &home.display().to_string()),
                ("HISTFILE", "/dev/null"),
                ("PS1", "$ "),
            ],
        )
        .await
        .expect("a local shell should start")
    }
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
async fn read_until_text(output: &mut ShellOutput, text: &str) -> Vec<u8> {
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
    found.unwrap_or_else(|_| {
        panic!(
            "{text:?} should have shown up; got {:?}",
            String::from_utf8_lossy(&content)
        )
    });
    content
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
/// - Input: a shell that read `exit 3`
/// - Output: its last words, and `Exited { exit_code: Some(3) }`
async fn read_to_end(output: &mut ShellOutput) -> (Vec<u8>, ShellEnd) {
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
    (content, end)
}

/// - Lists the programs of this computer as `pid command` lines
///
/// # Returns
/// - the text of `ps`
///
/// # Example
/// - Input: nothing
/// - Output: `  812 /bin/bash --norc --noprofile`
fn list_processes() -> String {
    let output = Command::new("ps")
        .args(["-axo", "pid=,command="])
        .output()
        .expect("ps should run");
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// - Waits until no program of this computer has a text in its command
///
/// # Arguments
/// - `text`: the text, such as `sleep 3171`
///
/// # Example
/// - Input: `sleep 3171` after the shell was closed
/// - Output: returns once `ps` no longer lists it
async fn wait_until_gone(text: &str) {
    let start = Instant::now();
    while list_processes().contains(text) {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "{text:?} should be gone within 10 seconds"
        );
        sleep(Duration::from_millis(100)).await;
    }
}

/// - Waits until a program of this computer has a text in its command
///
/// # Arguments
/// - `text`: the text, such as `sleep 3171`
///
/// # Example
/// - Input: `sleep 3171` after the shell started it
/// - Output: returns once `ps` lists it
async fn wait_until_running(text: &str) {
    let start = Instant::now();
    while !list_processes().contains(text) {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "{text:?} should run within 10 seconds"
        );
        sleep(Duration::from_millis(50)).await;
    }
}

/// - Asks the shell whether a program runs, until it gives the wanted answer or 10 seconds pass
///
/// # Arguments
/// - `shell`: the shell
/// - `is_wanted`: the answer to wait for
///
/// # Returns
/// - the last answer, which is the wanted one unless the time ran out
///
/// # Example
/// - Input: a shell that just started `sleep 3174`, and `true`
/// - Output: `true` once the shell has handed the terminal to `sleep`
async fn wait_for_program(shell: &Shell, is_wanted: bool) -> bool {
    let start = Instant::now();
    let mut is_running = shell.is_program_running().await;
    while is_running != is_wanted && start.elapsed() < Duration::from_secs(10) {
        sleep(Duration::from_millis(50)).await;
        is_running = shell.is_program_running().await;
    }
    is_running
}

/// - Tells whether a process still exists
///
/// # Arguments
/// - `pid`: its number
///
/// # Returns
/// - `true` when the process exists
///
/// # Example
/// - Input: the number of a shell that was closed
/// - Output: `false`
fn is_alive(pid: &str) -> bool {
    Command::new("kill")
        .args(["-0", pid])
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

//////////////////////////////////////////////////////////////////////
// LOCAL SHELL TESTS
//////////////////////////////////////////////////////////////////////

/// - A command runs in the open folder, and its output and exit code come back
///
/// # Example
/// - Input: `pwd; echo n-$((6*7))` and `exit 3`
/// - Output: the run logs `shell_started` and `shell_ended`, and the output holds the folder and `n-42`
#[tokio::test(flavor = "multi_thread")]
async fn local_shell_runs_a_command_in_the_folder() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, mut output) = bench.start().await;
    assert_eq!(
        shell.machine(),
        &ShellMachine::ThisComputer,
        "a local shell names this computer"
    );
    type_line(&shell, "pwd; echo n-$((6*7))").await;
    type_line(&shell, "exit 3").await;
    let (content, end) = read_to_end(&mut output).await;
    let text = String::from_utf8_lossy(&content);
    tracing::info!(length = text.len(), "shell_transcript");
    assert!(text.contains("n-42"), "the command should print its result");
    assert!(
        text.contains("work\r\n"),
        "the shell should start in the work folder"
    );
    assert_eq!(
        end,
        ShellEnd::Exited { exit_code: Some(3) },
        "the exit code should come back"
    );
    assert!(
        output.next_event().await.is_none(),
        "nothing follows the end"
    );
    assert!(!shell.is_running(), "an ended shell is not running");
    assert!(
        matches!(shell.send_keys(b"ls\r").await, Err(Error::NotRunning)),
        "keys for an ended shell are refused"
    );
}

/// - A shell that a signal ended has no exit code, and a new shell starts after the old one ended
///
/// # Example
/// - Input: `kill -9 $$`, and then a new shell
/// - Output: `Exited { exit_code: None }`, and the new shell prints its result
#[tokio::test(flavor = "multi_thread")]
async fn local_shell_starts_again_after_a_signal() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, mut output) = bench.start().await;
    type_line(&shell, "kill -9 $$").await;
    let (_, end) = read_to_end(&mut output).await;
    assert_eq!(
        end,
        ShellEnd::Exited { exit_code: None },
        "a signal leaves no exit code"
    );
    let (next_shell, mut next_output) = bench.start().await;
    type_line(&next_shell, "echo again-$((6*7))").await;
    let content = read_until_text(&mut next_output, "again-42").await;
    tracing::info!(length = content.len(), "second_shell_answered");
    next_shell.close().await;
}

/// - The size of the screen reaches the shell at the start and after a resize, and bad sizes and
///   long inputs are refused
///
/// # Example
/// - Input: `stty size` at 24 by 80, then 40 by 120
/// - Output: `24 80`, then `40 120`
#[tokio::test(flavor = "multi_thread")]
async fn local_shell_follows_the_size_of_the_screen() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, mut output) = bench.start().await;
    type_line(&shell, "stty size").await;
    // Waits for the next prompt, since bash sets the size it knows again right before it shows one
    read_until_text(&mut output, "24 80\r\n$ ").await;
    shell
        .resize(ScreenSize {
            row_count: 40,
            column_count: 120,
        })
        .await
        .expect("the shell should take the new size");
    type_line(&shell, "stty size").await;
    read_until_text(&mut output, "40 120").await;
    for (row_count, column_count) in [(0, 80), (24, 0), (501, 80), (24, 1001)] {
        let result = shell
            .resize(ScreenSize {
                row_count,
                column_count,
            })
            .await;
        assert!(
            matches!(result, Err(Error::BadSize { .. })),
            "{row_count} by {column_count} is not a size"
        );
    }
    let too_long = vec![b'a'; MAX_KEY_BYTE_COUNT + 1];
    assert!(
        matches!(
            shell.send_keys(&too_long).await,
            Err(Error::TooMuchInput { .. })
        ),
        "an input over the limit is refused"
    );
    shell.close().await;
}

/// - A folder that is gone, or a file, is refused with its name
///
/// # Example
/// - Input: a folder that does not exist
/// - Output: `Error::NoFolder`
#[tokio::test(flavor = "multi_thread")]
async fn local_shell_refuses_a_missing_folder() {
    sysconf::init_logging();
    let bench = Bench::new();
    let missing = bench.work().join("missing");
    let result = open_local_shell(&missing, SIZE).await;
    assert!(
        matches!(result, Err(Error::NoFolder { .. })),
        "a missing folder is refused"
    );
    let file = bench.work().join("file");
    fs::write(&file, "x").expect("the file should be written");
    let result = open_local_program(Path::new(BASH), &[], &file, SIZE, &[]).await;
    assert!(
        matches!(result, Err(Error::NoFolder { .. })),
        "a file is no folder"
    );
}

/// - A shell that prints without end waits for the reader, never fills memory, and loses nothing
/// - Keys still reach a shell that waits for the reader
///
/// # Example
/// - Input: 3,000,000 bytes of output, and a reader that is silent for a second
/// - Output: `waiting_chunk_count` is `16`, and all 3,000,000 bytes arrive in order
#[tokio::test(flavor = "multi_thread")]
async fn local_shell_waits_for_the_reader_within_a_limit() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, mut output) = bench.start().await;
    type_line(
        &shell,
        "echo B$((1+1))EGIN; head -c 3000000 /dev/zero | tr '\\0' 'Q'; echo; echo F$((1+1))NISH",
    )
    .await;
    sleep(Duration::from_secs(1)).await;
    assert_eq!(
        output.waiting_chunk_count(),
        MAX_WAITING_CHUNK_COUNT,
        "the queue should be full, with the shell held back"
    );
    assert!(shell.is_running(), "a held-back shell is still running");
    shell
        .send_keys(b"echo K$((1+1))EY\r")
        .await
        .expect("keys should reach a shell that waits for the reader");
    let mut content = Vec::new();
    let mut max_waiting = 0;
    while !String::from_utf8_lossy(&content).contains("K2EY") {
        max_waiting = max_waiting.max(output.waiting_chunk_count());
        match timeout(WAIT_LIMIT, output.next_event())
            .await
            .expect("the shell should go on")
        {
            Some(ShellEvent::Output(chunk)) => content.extend(chunk),
            other => panic!("the shell ended early: {other:?}"),
        }
    }
    let text = String::from_utf8_lossy(&content);
    let start = text.find("B2EGIN").expect("the first marker should show");
    let stop = text.find("F2NISH").expect("the last marker should show");
    let q_count = text[start..stop].matches('Q').count();
    tracing::info!(q_count, max_waiting, "output_drained");
    assert_eq!(q_count, 3_000_000, "no byte is lost between the markers");
    assert!(
        max_waiting <= MAX_WAITING_CHUNK_COUNT,
        "the queue never grows past its limit"
    );
    shell.close().await;
}

/// - A shell goes on while nobody reads its output, as it does while another tab shows
///
/// # Example
/// - Input: `sleep 1; echo hidden > marker`, and no reading for 2.5 seconds
/// - Output: the file `marker` holds `hidden`
#[tokio::test(flavor = "multi_thread")]
async fn local_shell_keeps_running_while_nobody_reads() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, mut output) = bench.start().await;
    type_line(&shell, "sleep 1; echo hidden > marker").await;
    sleep(Duration::from_millis(2500)).await;
    let written = fs::read_to_string(bench.work().join("marker"))
        .expect("the shell should have written the file meanwhile");
    assert_eq!(written.trim(), "hidden", "the command ran to its end");
    let content = read_until_text(&mut output, "marker").await;
    tracing::info!(length = content.len(), "output_after_hiding");
    shell.close().await;
}

/// - Closing the shell leaves no shell and no program that it started
///
/// # Example
/// - Input: `sleep 3171 & sleep 3172`, and then `close`
/// - Output: `ps` lists neither, and the shell's number is gone
#[tokio::test(flavor = "multi_thread")]
async fn closing_a_local_shell_leaves_no_process() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, _output) = bench.start().await;
    type_line(&shell, "echo $$ > shell.pid; sleep 3171 & sleep 3172").await;
    wait_until_running("sleep 3172").await;
    let pid = fs::read_to_string(bench.work().join("shell.pid"))
        .expect("the shell should have written its number")
        .trim()
        .to_owned();
    assert!(is_alive(&pid), "the shell runs before the close");
    let start = Instant::now();
    shell.close().await;
    tracing::info!(elapsed_ms = start.elapsed().as_millis(), "shell_closed");
    assert!(!shell.is_running(), "a closed shell is not running");
    wait_until_gone("sleep 3171").await;
    wait_until_gone("sleep 3172").await;
    assert!(!is_alive(&pid), "the shell itself is gone");
}

/// - The shell tells a program in front of it from its own prompt, as the terminal tab asks
///   before it closes, and a program in the background does not count
///
/// # Example
/// - Input: the prompt, then `sleep 3174`, then `Ctrl+C`, then `sleep 3175 &`
/// - Output: `false`, `true`, `false`, and `false`
#[tokio::test(flavor = "multi_thread")]
async fn local_shell_tells_a_running_program() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, mut output) = bench.start().await;
    read_until_text(&mut output, "$ ").await;
    assert!(
        !shell.is_program_running().await,
        "a shell at its prompt runs no program"
    );
    type_line(&shell, "sleep 3174").await;
    wait_until_running("sleep 3174").await;
    let is_running = wait_for_program(&shell, true).await;
    tracing::info!(is_running, "program_in_front");
    assert!(is_running, "sleep 3174 runs in front of the shell");
    shell
        .send_keys(b"\x03")
        .await
        .expect("the shell should take Ctrl+C");
    wait_until_gone("sleep 3174").await;
    assert!(
        !wait_for_program(&shell, false).await,
        "the shell is in front again after Ctrl+C"
    );
    type_line(&shell, "sleep 3175 &").await;
    wait_until_running("sleep 3175").await;
    read_until_text(&mut output, "$ ").await;
    assert!(
        !shell.is_program_running().await,
        "a program in the background leaves the shell in front"
    );
    shell.close().await;
    assert!(
        !shell.is_program_running().await,
        "a closed shell runs no program"
    );
}

/// - Dropping the handle and the output ends the shell and its program, as a closed window does
///
/// # Example
/// - Input: `sleep 3173`, and both handles dropped
/// - Output: `ps` lists no `sleep 3173` within 10 seconds
#[tokio::test(flavor = "multi_thread")]
async fn dropping_a_local_shell_leaves_no_process() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, output) = bench.start().await;
    type_line(&shell, "sleep 3173").await;
    wait_until_running("sleep 3173").await;
    drop(shell);
    drop(output);
    wait_until_gone("sleep 3173").await;
}

/// - Dropping only the reader of the output ends the shell, since nothing reads it any more
///
/// # Example
/// - Input: `sleep 3174`, and the output dropped
/// - Output: the shell stops running and `ps` lists no `sleep 3174`
#[tokio::test(flavor = "multi_thread")]
async fn dropping_the_output_ends_the_shell() {
    sysconf::init_logging();
    let bench = Bench::new();
    let (shell, output) = bench.start().await;
    type_line(&shell, "sleep 3174").await;
    wait_until_running("sleep 3174").await;
    drop(output);
    wait_until_gone("sleep 3174").await;
    let start = Instant::now();
    while shell.is_running() {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "the shell should stop running within 10 seconds"
        );
        sleep(Duration::from_millis(50)).await;
    }
}

/// - The variables that start the password helper never reach the shell, though the run of Folio
///   that starts the shell holds them, and other variables do reach it
/// - The test starts a second run of this program with those variables, and that run opens the
///   shell of the operator the way Folio does, through `SHELL`
///
/// # Example
/// - Input: `FOLIO_HELPER_SOCKET`, `FOLIO_HELPER_CODE`, `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE`, and
///   `SSH_ASKPASS_PROMPT` set, and `env` typed in the shell
/// - Output: the list holds `FOLIO_TEST_KEPT=yes` and none of the five names
#[tokio::test(flavor = "multi_thread")]
async fn helper_variables_stay_out_of_the_shell() {
    sysconf::init_logging();
    let bench = Bench::new();
    if std::env::var_os(INNER_VAR).is_some() {
        let (shell, mut output) = open_local_shell(&bench.work(), SIZE)
            .await
            .expect("the shell of the operator should start");
        type_line(&shell, "env; echo D$((1+1))ONE").await;
        let content = read_until_text(&mut output, "D2ONE").await;
        shell.close().await;
        let text = String::from_utf8_lossy(&content);
        assert!(
            text.contains("FOLIO_TEST_KEPT=yes"),
            "a variable of the run should reach the shell"
        );
        for (name, _) in HELPER_VALUE_LIST {
            assert!(
                !text.contains(&format!("{name}=")),
                "{name} should not reach the shell"
            );
        }
    } else {
        let mut command = Command::new(std::env::current_exe().expect("the test program path"));
        command
            .args([
                "--exact",
                "helper_variables_stay_out_of_the_shell",
                "--nocapture",
            ])
            .env(INNER_VAR, "1")
            .env("SHELL", BASH)
            .env("HOME", bench.temp.path().join("home"))
            .env("HISTFILE", "/dev/null")
            .env("FOLIO_TEST_KEPT", "yes");
        for (name, value) in HELPER_VALUE_LIST {
            command.env(name, value);
        }
        let output = command.output().expect("the inner run should start");
        tracing::info!(
            code = ?output.status.code(),
            error_text = %String::from_utf8_lossy(&output.stderr).chars().take(300).collect::<String>(),
            "inner_run_done"
        );
        assert!(
            output.status.success(),
            "the inner run should pass: {}",
            String::from_utf8_lossy(&output.stdout)
        );
    }
}
