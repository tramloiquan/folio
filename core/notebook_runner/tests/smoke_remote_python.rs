//! smoke_remote_python.rs — runs cells on the test server, inside one login
//! - Uses `~/notebook_project` of the image, which has an environment without `ipykernel`, and a
//!   cache of uv that holds it
//! - The tests share the server and look at all of its processes, so they run one after another

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::PermissionsExt,
    time::Duration,
};

use notebook_runner::{
    Error, KernelEnd, KernelEvent, KernelOutput, Machine, NotebookKernel, NotebookPlace,
    NotebookRunner, RunStatus, RunnerTestOptions,
};
use ssh_connection::{HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions};
use tempfile::TempDir;
use tokio::{
    sync::{Mutex, MutexGuard},
    time::{Instant, sleep, timeout},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// One test at a time uses the server
static SERVER_LOCK: Mutex<()> = Mutex::const_new(());

/// The longest a cell or a start of these tests takes
const STEP_LIMIT: Duration = Duration::from_secs(60);

/// Lists the programs of a Python with their numbers
const LIST_PYTHONS_SCRIPT: &str = "ps -eo pid=,args= | grep -E 'folio_helper|kernelapp' | \
                                   grep -v grep; ls -d /tmp/folio-k-* 2>/dev/null; true";

/// Lists every file of the account outside uv's cache with its size and change time, and `/tmp`
/// without the empty lock files of uv
const LIST_FILES_SCRIPT: &str = "find \"$HOME\" -path \"$HOME/.cache/uv\" -prune -o \
                                 -printf '%p %s %T@\\n' | sort; \
                                 find /tmp -mindepth 1 ! -name 'uv-*.lock' | sort";

/// Prints each listening address of the account, as the kernel of Linux writes it
const LIST_PORTS_SCRIPT: &str = "awk -v u=\"$(id -u)\" '$4 == \"0A\" && $8 == u { print $2 }' \
                                 /proc/net/tcp /proc/net/tcp6";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// A login to a test server, and the turn to use it
struct Bench {
    temp: TempDir,
    connection: SshConnection,
    _turn: MutexGuard<'static, ()>,
}

impl Bench {
    /// - Waits for its turn and logs in, or says why the test skips itself
    ///
    /// # Arguments
    /// - `test`: the name of the test
    /// - `port_key`: the config key of the server's port
    ///
    /// # Returns
    /// - the bench, whose answer script notes each question
    ///
    /// # Example
    /// - Input: `FOLIO_TEST_SSH_PORT`
    /// - Output: an open login to the test server
    async fn open(test: &str, port_key: &str) -> Option<Self> {
        sysconf::init_logging();
        let (Ok(port), Ok(password)) = (
            sysconf::conf(port_key),
            sysconf::conf("FOLIO_TEST_SSH_PASSWORD"),
        ) else {
            tracing::warn!(test, reason = "no_test_servers", "test_skipped");
            return None;
        };
        let turn = SERVER_LOCK.lock().await;
        let temp = tempfile::tempdir().expect("a temporary folder should be made");
        let path = |name: &str| temp.path().join(name);
        let helper_program = path("answer.sh");
        fs::write(
            &helper_program,
            "#!/bin/sh\necho asked >>\"$0.log\"\ncase $1 in *fingerprint*) echo yes ;; \
             *) cat \"$0.txt\" ;; esac\n",
        )
        .expect("the script should be written");
        fs::set_permissions(&helper_program, Permissions::from_mode(0o700))
            .expect("the script should be made runnable");
        fs::write(path("answer.sh.txt"), format!("{password}\n"))
            .expect("the answer should be written");
        fs::write(
            path("config"),
            format!(
                "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  \
                 IdentityFile none\n  IdentityAgent none\n"
            ),
        )
        .expect("the settings should be written");
        let connection = SshConnection::new(
            HostAddress::parse("web").expect("the host should be accepted"),
            SshOptions {
                helper_program,
                files: SshFiles::for_test(&path("known_hosts"), &path("config"))
                    .expect("a temporary path should be plain"),
            },
        );
        let bench = Self {
            temp,
            connection,
            _turn: turn,
        };
        bench.log_in().await;
        Some(bench)
    }

    /// - Logs in, which a test does again after it cut the connection
    ///
    /// # Example
    /// - Input: a closed connection
    /// - Output: an open one
    async fn log_in(&self) {
        let mut login = self
            .connection
            .log_in()
            .await
            .expect("the login should start");
        while !matches!(
            login.next_event().await.expect("the login should go on"),
            LoginEvent::Connected
        ) {}
    }

    /// - Counts the questions that the SSH program asked so far
    ///
    /// # Returns
    /// - the count
    ///
    /// # Example
    /// - Input: a first login
    /// - Output: `2`, for the host key and the password
    fn count_questions(&self) -> usize {
        fs::read_to_string(self.temp.path().join("answer.sh.log"))
            .unwrap_or_default()
            .lines()
            .count()
    }

    /// - Runs one of the scripts of this file on the server
    ///
    /// # Arguments
    /// - `script`: the script
    ///
    /// # Returns
    /// - what it printed
    ///
    /// # Example
    /// - Input: `LIST_PYTHONS_SCRIPT` with no Python running
    /// - Output: an empty text
    async fn ask(&self, script: &'static str) -> String {
        let output = self
            .connection
            .run_command(&ServerCommand::new(script), 4 * 1024 * 1024)
            .await
            .expect("the script should run");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    /// - Waits until no Python and no private folder is left on the server
    ///
    /// # Arguments
    /// - `limit`: the longest wait
    ///
    /// # Returns
    /// - what is still there at the end
    ///
    /// # Example
    /// - Input: a kernel that has just been stopped
    /// - Output: an empty text
    async fn wait_until_gone(&self, limit: Duration) -> String {
        let begin_time = Instant::now();
        loop {
            let left = self.ask(LIST_PYTHONS_SCRIPT).await;
            if left.is_empty() || begin_time.elapsed() > limit {
                break left;
            }
            sleep(Duration::from_millis(250)).await;
        }
    }

    /// - Starts the Python of the notebook in the project of the image
    ///
    /// # Arguments
    /// - `runner`: the runner
    ///
    /// # Returns
    /// - the handle and the output
    ///
    /// # Errors
    /// - the errors of a search and a start
    ///
    /// # Example
    /// - Input: a runner of the test
    /// - Output: a Python that starts on the server
    async fn start(
        &self,
        runner: &NotebookRunner,
    ) -> Result<(NotebookKernel, KernelOutput), Error> {
        let place = NotebookPlace {
            root_path: "/home/folio/notebook_project".to_owned(),
            notebook_path: "notebooks/deep/a.ipynb".to_owned(),
            connection: Some(self.connection.clone()),
        };
        let search = runner.search_environments(&place).await?;
        runner.start_kernel(place, &search, "").await
    }
}

/// - Prepares a runner as Folio makes it
///
/// # Returns
/// - the runner, whose bytecode folder no remote Python uses
///
/// # Example
/// - Input: a call at the start of a test
/// - Output: a runner with no Python
fn make_runner() -> NotebookRunner {
    NotebookRunner::new("/nowhere".into())
}

/// - Reads events until one that the test waits for
///
/// # Arguments
/// - `output`: the output
/// - `is_last`: tells the awaited event
///
/// # Returns
/// - every event up to that one
///
/// # Example
/// - Input: a run, and a check for `Done`
/// - Output: `Started`, its outputs, and `Done`
async fn read_until(
    output: &mut KernelOutput,
    is_last: impl Fn(&KernelEvent) -> bool,
) -> Vec<KernelEvent> {
    let mut event_list = Vec::new();
    timeout(STEP_LIMIT, async {
        while !event_list.last().is_some_and(&is_last) {
            let event = output
                .next_event()
                .await
                .unwrap_or_else(|| panic!("the output ended after {event_list:?}"));
            event_list.push(event);
        }
    })
    .await
    .expect("the awaited event should come in time");
    event_list
}

/// - Runs one cell to its end
///
/// # Arguments
/// - `kernel`: the Python
/// - `output`: its output
/// - `code`: the code of the cell
///
/// # Returns
/// - the text that it printed, its run number, and how it ended
///
/// # Example
/// - Input: `print("a")`
/// - Output: `("a\n", Some(1), RunStatus::Ok)`
async fn run_cell(
    kernel: &NotebookKernel,
    output: &mut KernelOutput,
    code: &str,
) -> (String, Option<u32>, RunStatus) {
    kernel.run("cell", code).await.expect("Python should run");
    let event_list = read_until(output, |event| matches!(event, KernelEvent::Done { .. })).await;
    let text = event_list
        .iter()
        .filter_map(|event| match event {
            KernelEvent::Output { output, .. } => output["text"].as_str(),
            _ => None,
        })
        .collect();
    match event_list.last() {
        Some(KernelEvent::Done {
            run_number, status, ..
        }) => (text, *run_number, *status),
        _ => (text, None, RunStatus::Aborted),
    }
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK RUNNER TESTS
//////////////////////////////////////////////////////////////////////

/// - Cells run on the server, inside the one login, and leave it as it was
///
/// # Example
/// - Input: a cell that uses the NumPy of the environment
/// - Output: the run logs `remote_run` with the host name of the server
#[tokio::test(flavor = "multi_thread")]
async fn remote_run_leaves_server_unchanged() {
    let Some(bench) = Bench::open("remote_run", "FOLIO_TEST_SSH_PORT").await else {
        return;
    };
    let host_name = bench.ask("hostname").await;
    let question_count = bench.count_questions();
    let before = bench.ask(LIST_FILES_SCRIPT).await;
    let (kernel, mut output) = bench
        .start(&make_runner())
        .await
        .expect("Python should start");
    let (text, run_number, status) = run_cell(
        &kernel,
        &mut output,
        "import os, socket\nimport numpy\nprint(socket.gethostname(), os.getcwd(), \
         numpy.arange(4).sum(), sep='\\n')",
    )
    .await;
    let (line_text, ..) = run_cell(
        &kernel,
        &mut output,
        "for i in range(100_000):\n    print(i, 'a line of text')",
    )
    .await;
    kernel.stop().await;
    let after = bench.ask(LIST_FILES_SCRIPT).await;
    let left = bench.ask(LIST_PYTHONS_SCRIPT).await;
    let asked_count = bench.count_questions() - question_count;
    bench.connection.close().await;
    tracing::info!(text, run_number, asked_count, "remote_run");
    assert_eq!(status, RunStatus::Ok, "the cell should run");
    assert_eq!(
        text,
        format!("{host_name}/home/folio/notebook_project/notebooks/deep\n6\n"),
        "the cell should run on the server, in the notebook's folder and environment"
    );
    assert_eq!(line_text.lines().count(), 100_000, "no line should be lost");
    assert_eq!(asked_count, 0, "no second login");
    assert_eq!(left, "", "no Python and no private folder should be left");
    let new_list: Vec<_> = after
        .lines()
        .filter(|line| !before.contains(*line))
        .collect();
    assert!(
        new_list.is_empty() && before.lines().count() == after.lines().count(),
        "nothing outside uv's cache should change: {new_list:?}"
    );
}

/// - Stop ends a sleeping cell on the server, and Restart one that ignores it
///
/// # Example
/// - Input: a cell that sleeps, and one that ignores the interrupt
/// - Output: the run logs `restarted` with the run number 1
#[tokio::test(flavor = "multi_thread")]
async fn remote_stop_and_restart() {
    let Some(bench) = Bench::open("remote_stop", "FOLIO_TEST_SSH_PORT").await else {
        return;
    };
    let (kernel, mut output) = bench
        .start(&make_runner())
        .await
        .expect("Python should start");
    kernel
        .run("sleeps", "import time\ntime.sleep(60)")
        .await
        .expect("Python should run");
    read_until(&mut output, |event| {
        matches!(event, KernelEvent::Started { .. })
    })
    .await;
    let begin_time = Instant::now();
    kernel.interrupt().await.expect("Python should take a stop");
    let event_list = read_until(&mut output, |event| {
        matches!(event, KernelEvent::Done { .. })
    })
    .await;
    assert!(
        matches!(
            event_list.last(),
            Some(KernelEvent::Done {
                status: RunStatus::Error,
                ..
            })
        ) && begin_time.elapsed() < Duration::from_secs(5),
        "the sleep should end early"
    );
    kernel
        .run(
            "stubborn",
            "import time\nwhile True:\n    try:\n        time.sleep(60)\n    \
             except BaseException:\n        pass",
        )
        .await
        .expect("Python should run");
    read_until(&mut output, |event| {
        matches!(event, KernelEvent::Started { .. })
    })
    .await;
    kernel.interrupt().await.expect("Python should take a stop");
    read_until(&mut output, |event| {
        matches!(event, KernelEvent::StopIgnored { .. })
    })
    .await;
    kernel.restart().await.expect("Python should restart");
    read_until(&mut output, |event| *event == KernelEvent::Restarted).await;
    let (_, run_number, _) = run_cell(&kernel, &mut output, "1").await;
    kernel.stop().await;
    bench.connection.close().await;
    tracing::info!(run_number, "restarted");
    assert_eq!(run_number, Some(1), "run numbers should start again");
}

/// - A closed connection ends the Python on the server while a cell runs
///
/// # Example
/// - Input: a cell that sleeps, and a connection that closes
/// - Output: the run logs `cut` with nothing left after a new login
#[tokio::test(flavor = "multi_thread")]
async fn remote_cut_connection_leaves_nothing() {
    let Some(bench) = Bench::open("remote_cut", "FOLIO_TEST_SSH_PORT").await else {
        return;
    };
    let (kernel, mut output) = bench
        .start(&make_runner())
        .await
        .expect("Python should start");
    kernel
        .run("sleeps", "import time\ntime.sleep(600)")
        .await
        .expect("Python should run");
    read_until(&mut output, |event| {
        matches!(event, KernelEvent::Started { .. })
    })
    .await;
    bench.connection.close().await;
    let event_list = read_until(&mut output, |event| matches!(event, KernelEvent::Ended(_))).await;
    bench.log_in().await;
    let left = bench.wait_until_gone(Duration::from_secs(5)).await;
    bench.connection.close().await;
    tracing::info!(event = ?event_list.last(), left, "cut");
    assert_eq!(
        event_list.last(),
        Some(&KernelEvent::Ended(KernelEnd::ConnectionLost)),
        "the end should name the connection"
    );
    assert_eq!(left, "", "no Python and no private folder should be left");
}

/// - A helper on the server that hears nothing ends the Python, which is what a silent network
///   leads to
///
/// # Example
/// - Input: no signs of life, with a limit of 3 seconds
/// - Output: the run logs `quiet_stop`
#[tokio::test(flavor = "multi_thread")]
async fn remote_quiet_stop() {
    let Some(bench) = Bench::open("remote_quiet", "FOLIO_TEST_SSH_PORT").await else {
        return;
    };
    let runner = NotebookRunner::for_test(
        "/nowhere".into(),
        RunnerTestOptions {
            variable_list: Vec::new(),
            uv_folder_list: None,
            quiet_limit: Duration::from_secs(3),
            is_pinging: false,
        },
    );
    let (kernel, mut output) = bench.start(&runner).await.expect("Python should start");
    kernel
        .run("floods", "while True:\n    print('x' * 1000)")
        .await
        .expect("Python should run");
    let event_list = read_until(&mut output, |event| matches!(event, KernelEvent::Ended(_))).await;
    let left = bench.wait_until_gone(Duration::from_secs(5)).await;
    bench.connection.close().await;
    tracing::info!(event = ?event_list.last(), left, "quiet_stop");
    assert_eq!(
        event_list.last(),
        Some(&KernelEvent::Ended(KernelEnd::QuietStop)),
        "the silence should be named, also while a cell prints without end"
    );
    assert_eq!(left, "", "no Python and no private folder should be left");
}

/// - No program of the account listens where another machine could reach it
///
/// # Example
/// - Input: a kernel that has run a cell
/// - Output: the run logs `listening` with addresses of `127.0.0.1` only
#[tokio::test(flavor = "multi_thread")]
async fn remote_listens_on_loopback_only() {
    let Some(bench) = Bench::open("remote_ports", "FOLIO_TEST_SSH_PORT").await else {
        return;
    };
    let (kernel, mut output) = bench
        .start(&make_runner())
        .await
        .expect("Python should start");
    run_cell(&kernel, &mut output, "1").await;
    let address_text = bench.ask(LIST_PORTS_SCRIPT).await;
    kernel.stop().await;
    bench.connection.close().await;
    tracing::info!(address_text, "listening");
    assert!(
        address_text
            .lines()
            .all(|address| address.starts_with("0100007F:")),
        "only the server itself may reach Python: {address_text}"
    );
}

/// - Without uv on the server, an environment without `ipykernel` is refused with its name
///
/// # Example
/// - Input: the jump host of the test servers
/// - Output: `Error::UvMissing` for that server
#[tokio::test(flavor = "multi_thread")]
async fn remote_uv_missing_refused() {
    let Some(bench) = Bench::open("remote_no_uv", "FOLIO_TEST_SSH_JUMP_PORT").await else {
        return;
    };
    let refusal = bench.start(&make_runner()).await.map(|_| ());
    bench.connection.close().await;
    tracing::info!(?refusal, "uv_missing");
    assert!(
        matches!(
            refusal,
            Err(Error::UvMissing { machine: Machine::Server { host } }) if host == "web"
        ),
        "the server without uv should be named"
    );
}
