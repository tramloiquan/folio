//! smoke_local_python.rs — runs cells in a throwaway uv project on this computer
//! - Each test makes its own project in a temporary folder whose name holds a space, and never
//!   touches a project of the operator
//! - The layer case takes `ipykernel` from uv's cache, and fetches it once when the cache lacks it

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

use notebook_runner::{
    Error, KernelEnd, KernelEvent, KernelOutput, KernelState, Machine, NotebookKernel,
    NotebookPlace, NotebookRunner, RunStatus, RunnerTestOptions, StartProblem,
};
use tempfile::TempDir;
use tokio::time::{sleep, timeout};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The notebook of every test, two folders under its project
const NOTEBOOK_PATH: &str = "notebooks/deep one/a.ipynb";

/// The longest a cell or a start of these tests takes
const STEP_LIMIT: Duration = Duration::from_secs(120);

/// A cell that ignores every interrupt
const STUBBORN_CODE: &str = "import time\nwhile True:\n    try:\n        time.sleep(60)\n    \
                             except BaseException:\n        pass";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// A throwaway uv project with an environment and no `ipykernel`
struct Project {
    temp: TempDir,
}

impl Project {
    /// - Makes the project, or says why the test skips itself
    ///
    /// # Arguments
    /// - `test`: the name of the test
    ///
    /// # Returns
    /// - the project, or `None` on a computer without uv
    ///
    /// # Example
    /// - Input: `local_quiet_stop`
    /// - Output: a folder with `pyproject.toml`, `uv.lock`, and `.venv`
    fn make(test: &str) -> Option<Self> {
        sysconf::init_logging();
        if Command::new("uv").arg("--version").output().is_err() {
            tracing::warn!(test, reason = "no_uv", "test_skipped");
            return None;
        }
        let temp = tempfile::Builder::new()
            .prefix(&format!("{test} {}-", std::process::id()))
            .tempdir()
            .expect("a temporary folder should be made");
        let project = Self { temp };
        fs::create_dir_all(project.root().join("notebooks/deep one"))
            .expect("the folders should be made");
        fs::write(
            project.root().join("pyproject.toml"),
            "[project]\nname = \"throwaway\"\nversion = \"0.1.0\"\nrequires-python = \">=3.10\"\n\
             dependencies = []\n",
        )
        .expect("the project file should be written");
        project.run_uv(&["lock", "--offline"]);
        project.run_uv(&["venv", "--offline"]);
        Some(project)
    }

    /// - Gives the folder of the project
    ///
    /// # Returns
    /// - the path without links
    ///
    /// # Example
    /// - Input: a project of macOS
    /// - Output: a path in `/private/var`
    fn root(&self) -> PathBuf {
        self.temp
            .path()
            .canonicalize()
            .expect("the project should be there")
    }

    /// - Runs uv in the project, as the operator would
    ///
    /// # Arguments
    /// - `word_list`: its words
    ///
    /// # Example
    /// - Input: `["venv"]`
    /// - Output: a `.venv` in the project
    fn run_uv(&self, word_list: &[&str]) {
        let output = Command::new("uv")
            .args(word_list)
            .current_dir(self.root())
            .env_remove("VIRTUAL_ENV")
            .output()
            .expect("uv should run");
        assert!(
            output.status.success(),
            "uv should succeed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// - Lists every file and folder of `.venv` with its size and change time, and the bytes of the
    ///   two project files
    ///
    /// # Returns
    /// - what must be the same before and after a run
    ///
    /// # Example
    /// - Input: a new project
    /// - Output: a map from each path to its facts
    fn snapshot(&self) -> BTreeMap<PathBuf, String> {
        let mut entry_map = BTreeMap::new();
        let mut folder_list = vec![self.root().join(".venv")];
        while let Some(folder) = folder_list.pop() {
            for entry in fs::read_dir(&folder).expect("the folder should list") {
                let path = entry.expect("the entry should be read").path();
                let facts = path.symlink_metadata().expect("the entry should be there");
                if facts.is_dir() {
                    folder_list.push(path.clone());
                }
                let modified = facts.modified().expect("a change time");
                entry_map.insert(path, format!("{} {modified:?}", facts.len()));
            }
        }
        for name in ["pyproject.toml", "uv.lock"] {
            let path = self.root().join(name);
            let content = fs::read_to_string(&path).expect("the project file should be read");
            entry_map.insert(path, content);
        }
        entry_map
    }

    /// - Gives the place of the notebook of the tests
    ///
    /// # Returns
    /// - the place, with the project as the opened folder
    ///
    /// # Example
    /// - Input: a project
    /// - Output: `notebooks/deep one/a.ipynb` in it
    fn place(&self) -> NotebookPlace {
        NotebookPlace {
            root_path: self.root().display().to_string(),
            notebook_path: NOTEBOOK_PATH.to_owned(),
            connection: None,
        }
    }

    /// - Prepares a runner whose bytecode goes beside the project
    ///
    /// # Arguments
    /// - `options`: the changes of the test, or `None` for a runner as Folio makes it
    ///
    /// # Returns
    /// - the runner
    ///
    /// # Example
    /// - Input: `None`
    /// - Output: a runner that finds the operator's uv
    fn runner(&self, options: Option<RunnerTestOptions>) -> NotebookRunner {
        let bytecode_folder = self.root().join("bytecode");
        match options {
            Some(options) => NotebookRunner::for_test(bytecode_folder, options),
            None => NotebookRunner::new(bytecode_folder),
        }
    }

    /// - Starts the Python of the notebook in the nearest environment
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
    /// - Input: a runner of the project
    /// - Output: a Python that starts
    async fn start(
        &self,
        runner: &NotebookRunner,
    ) -> Result<(NotebookKernel, KernelOutput), Error> {
        let search = runner.search_environments(&self.place()).await?;
        runner.start_kernel(self.place(), &search, "").await
    }
}

/// - Gives the changes that leave a runner as Folio makes it, for a test to alter one of them
///
/// # Returns
/// - no variable, the operator's own uv, 60 seconds, and signs of life
///
/// # Example
/// - Input: `RunnerTestOptions { is_pinging: false, ..usual_options() }`
/// - Output: a runner that sends no sign of life
fn usual_options() -> RunnerTestOptions {
    RunnerTestOptions {
        variable_list: Vec::new(),
        uv_folder_list: None,
        quiet_limit: Duration::from_secs(60),
        is_pinging: true,
    }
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
/// - Input: a run of `print(1)`, and `is_done`
/// - Output: `Started`, an output, and `Done`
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

/// - Tells whether an event ends a run
///
/// # Arguments
/// - `event`: the event
///
/// # Returns
/// - whether it is `Done`
///
/// # Example
/// - Input: `KernelEvent::Restarted`
/// - Output: `false`
fn is_done(event: &KernelEvent) -> bool {
    matches!(event, KernelEvent::Done { .. })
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
    let event_list = read_until(output, is_done).await;
    let mut text = String::new();
    for event in &event_list {
        if let KernelEvent::Output { output, .. } = event {
            text.push_str(output["text"].as_str().unwrap_or_default());
        }
    }
    match event_list.last() {
        Some(KernelEvent::Done {
            run_number, status, ..
        }) => (text, *run_number, *status),
        _ => (text, None, RunStatus::Aborted),
    }
}

/// - Tells whether a process still runs
///
/// # Arguments
/// - `id`: its number
///
/// # Returns
/// - whether the operating system knows it
///
/// # Example
/// - Input: the number of a kernel after a stop
/// - Output: `false`
fn is_process_there(id: &str) -> bool {
    Command::new("/bin/kill")
        .args(["-0", id])
        .output()
        .is_ok_and(|output| output.status.success())
}

/// - Waits until none of the processes runs
///
/// # Arguments
/// - `id_list`: their numbers
/// - `limit`: the longest wait
///
/// # Returns
/// - whether all of them are gone in time
///
/// # Example
/// - Input: a kernel and its helper, whose holder was killed
/// - Output: `true`
async fn wait_until_gone(id_list: &[&str], limit: Duration) -> bool {
    let begin_time = Instant::now();
    while id_list.iter().any(|id| is_process_there(id)) && begin_time.elapsed() < limit {
        sleep(Duration::from_millis(100)).await;
    }
    !id_list.iter().any(|id| is_process_there(id))
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK RUNNER TESTS
//////////////////////////////////////////////////////////////////////

/// - Cells run in an environment without `ipykernel`, and the project is the same afterwards
/// - Nothing that a cell started is left after a stop
///
/// # Example
/// - Input: four cells, one of which starts a program that sleeps
/// - Output: the run logs `layer_run` with the run number 4
#[tokio::test(flavor = "multi_thread")]
async fn local_layer_run_leaves_project_unchanged() {
    let Some(project) = Project::make("local_layer") else {
        return;
    };
    let before = project.snapshot();
    let runner = project.runner(None);
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    kernel
        .run(
            "one",
            "import sys\nprint('hello')\nprint('oops', file=sys.stderr)\n1 + 2",
        )
        .await
        .expect("a run before the start should wait");
    let event_list = read_until(&mut output, is_done).await;
    assert!(
        matches!(event_list.first(), Some(KernelEvent::Ready { python_version }) if python_version.starts_with('3')),
        "the version should come first: {event_list:?}"
    );
    assert!(
        matches!(event_list.get(1), Some(KernelEvent::Started { cell_id, run_number: 1 }) if cell_id == "one"),
        "the held run should start after it: {event_list:?}"
    );
    let output_list: Vec<_> = event_list
        .iter()
        .filter_map(|event| match event {
            KernelEvent::Output { output, .. } => Some(output),
            _ => None,
        })
        .collect();
    for (name, text) in [("stdout", "hello\n"), ("stderr", "oops\n")] {
        assert!(
            output_list
                .iter()
                .any(|output| output["name"] == name && output["text"] == text),
            "{name} should arrive: {output_list:?}"
        );
    }
    assert!(
        output_list
            .iter()
            .any(|output| output["data"]["text/plain"] == "3"),
        "the value should arrive: {output_list:?}"
    );

    kernel.run("two", "1 / 0").await.expect("Python should run");
    let event_list = read_until(&mut output, is_done).await;
    assert!(
        event_list.iter().any(
            |event| matches!(event, KernelEvent::Output { output, .. } if output["ename"] == "ZeroDivisionError")
        ),
        "the error should arrive: {event_list:?}"
    );
    kernel
        .run("two", "input('name')")
        .await
        .expect("Python should run");
    let event_list = read_until(&mut output, is_done).await;
    assert!(
        event_list.iter().any(
            |event| matches!(event, KernelEvent::Output { output, .. } if output["evalue"].as_str().is_some_and(|text| text.contains("typed input")))
        ),
        "a cell that asks for input should end and say why: {event_list:?}"
    );
    let (text, run_number, _) = run_cell(
        &kernel,
        &mut output,
        "import os, subprocess\nprint(os.getcwd(), os.environ['IPYTHONDIR'], os.getpid(), \
         subprocess.Popen(['sleep', '600']).pid, sep='\\n')",
    )
    .await;
    let line_list: Vec<&str> = text.lines().collect();
    assert_eq!(
        line_list.first().map(Path::new),
        Some(project.root().join("notebooks/deep one").as_path()),
        "the working folder should be the notebook's"
    );
    let private_folder = Path::new(line_list[1])
        .parent()
        .expect("IPython's folder should be in the private one")
        .to_owned();
    assert!(
        private_folder
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with("folio-k-")),
        "IPython should write into the private folder"
    );

    kernel.stop().await;
    let end = read_until(&mut output, |event| matches!(event, KernelEvent::Ended(_))).await;
    tracing::info!(run_number, "layer_run");
    assert_eq!(run_number, Some(4), "run numbers should count up");
    assert_eq!(kernel.state(), KernelState::Stopped, "the state should end");
    assert_eq!(
        end.last(),
        Some(&KernelEvent::Ended(KernelEnd::Stopped)),
        "the end should be the stop"
    );
    assert!(
        !private_folder.exists(),
        "the private folder should be gone"
    );
    assert!(
        wait_until_gone(&line_list[2..], Duration::from_secs(1)).await,
        "neither the kernel nor the program of a cell should be left"
    );
    assert!(
        before == project.snapshot(),
        "pyproject.toml, uv.lock, and .venv should be as they were"
    );
}

/// - An environment with `ipykernel` runs its own Python, and needs no uv
/// - A program that a cell names is the one of the environment
///
/// # Example
/// - Input: an environment after `uv pip install ipykernel`, and a runner that finds no uv
/// - Output: the run logs `own_python` with the folder of the environment
#[tokio::test(flavor = "multi_thread")]
async fn local_own_python_needs_no_uv() {
    let Some(project) = Project::make("local_own") else {
        return;
    };
    project.run_uv(&["pip", "install", "ipykernel"]);
    let before = project.snapshot();
    let runner = project.runner(Some(RunnerTestOptions {
        uv_folder_list: Some(Vec::new()),
        ..usual_options()
    }));
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    let (text, _, status) = run_cell(
        &kernel,
        &mut output,
        "import subprocess, sys\nprint(sys.prefix)\n\
         print(subprocess.check_output(['python', '-c', 'import sys; print(sys.prefix)'], \
         text=True))",
    )
    .await;
    kernel.stop().await;
    tracing::info!(text, "own_python");
    assert_eq!(status, RunStatus::Ok, "the cell should run");
    let venv = project.root().join(".venv").display().to_string();
    assert_eq!(
        text.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .matches(&venv)
            .count(),
        2,
        "the cell and the program it names should both use {venv}"
    );
    assert!(
        before == project.snapshot(),
        "the project should be as it was"
    );
}

/// - Lines show while a cell runs, a cell can take its outputs back, and a large print arrives whole
///
/// # Example
/// - Input: three lines, one a second, and then 100,000 lines
/// - Output: the run logs `large_output` with its line count and time
#[tokio::test(flavor = "multi_thread")]
async fn local_live_and_large_output() {
    let Some(project) = Project::make("local_live") else {
        return;
    };
    let runner = project.runner(None);
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    kernel
        .run(
            "slow",
            "import time\nfor i in range(3):\n    print(i)\n    time.sleep(1)",
        )
        .await
        .expect("Python should run");
    let event_list = read_until(&mut output, is_done).await;
    let live_count = event_list
        .iter()
        .filter(|event| matches!(event, KernelEvent::Output { .. }))
        .count();
    assert!(live_count >= 2, "the lines should arrive one by one");

    kernel
        .run(
            "clear",
            "from IPython.display import clear_output\nprint('old')\nclear_output(wait=True)\n\
             print('new')",
        )
        .await
        .expect("Python should run");
    let event_list = read_until(&mut output, is_done).await;
    let clear_place = event_list
        .iter()
        .position(|event| matches!(event, KernelEvent::Cleared { .. }));
    let new_place = event_list.iter().position(
        |event| matches!(event, KernelEvent::Output { output, .. } if output["text"] == "new\n"),
    );
    assert!(
        clear_place.is_some() && clear_place < new_place,
        "the old line should go before the new one comes: {event_list:?}"
    );

    let begin_time = Instant::now();
    let (text, _, status) = run_cell(
        &kernel,
        &mut output,
        "for i in range(100_000):\n    print(i, 'a line of text')",
    )
    .await;
    kernel.stop().await;
    let line_count = text.lines().count();
    tracing::info!(
        line_count,
        elapsed_ms = begin_time.elapsed().as_millis(),
        "large_output"
    );
    assert_eq!(status, RunStatus::Ok, "the cell should finish");
    assert_eq!(line_count, 100_000, "no line should be lost");
}

/// - A cell that prints without end is kept to its room, with its last lines, and stays easy to stop
///
/// # Example
/// - Input: 30 MB of printed text, and then a picture that is too large
/// - Output: the run logs `long_output_cut` with less than 13 MB
#[tokio::test(flavor = "multi_thread")]
async fn local_endless_output_is_cut() {
    let Some(project) = Project::make("local_endless") else {
        return;
    };
    let runner = project.runner(None);
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    let (text, _, status) = run_cell(
        &kernel,
        &mut output,
        "for i in range(300_000):\n    print(i, 'x' * 92)\nprint('the last line')\n1 / 0",
    )
    .await;
    tracing::info!(byte_count = text.len(), "long_output_cut");
    assert_eq!(status, RunStatus::Error, "the cell should finish");
    assert!(
        (12_000_000..13_000_000).contains(&text.len()),
        "the text should be kept to its room: {}",
        text.len()
    );
    assert!(text.starts_with("0 x"), "the start should be kept");
    assert!(
        text.contains("[This cell has printed 12 MB"),
        "a line should say so"
    );
    assert!(
        text.ends_with("the last line\n"),
        "the end should be kept too"
    );
    kernel
        .run(
            "large",
            "from IPython.display import HTML\nHTML('x' * 13_000_000)",
        )
        .await
        .expect("Python should run");
    let event_list = read_until(&mut output, is_done).await;
    kernel.stop().await;
    assert!(
        event_list.iter().any(|event| matches!(
            event,
            KernelEvent::Output { output, .. } if output["ename"] == "OutputTooLarge"
        )),
        "a large output should be named by its size"
    );
}

/// - Stop ends a sleeping cell and takes the waiting one off, and Restart ends one that ignores it
/// - A stop holds also when the kernel has not taken the cell yet
///
/// # Example
/// - Input: a cell that sleeps, and one that ignores the interrupt
/// - Output: the run logs `restarted` with the run number 1
#[tokio::test(flavor = "multi_thread")]
async fn local_stop_and_restart() {
    let Some(project) = Project::make("local_stop") else {
        return;
    };
    let runner = project.runner(None);
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    run_cell(&kernel, &mut output, "kept = 1").await;
    let begin_time = Instant::now();
    for cell_id in ["sleeps", "waits"] {
        kernel
            .run(cell_id, "import time\ntime.sleep(60)")
            .await
            .expect("Python should run");
    }
    kernel.interrupt().await.expect("Python should take a stop");
    let mut status_map = BTreeMap::new();
    for _ in 0..2 {
        if let Some(KernelEvent::Done {
            cell_id, status, ..
        }) = read_until(&mut output, is_done).await.pop()
        {
            status_map.insert(cell_id, status);
        }
    }
    assert!(
        begin_time.elapsed() < Duration::from_secs(10),
        "the sleep should end early"
    );
    assert_eq!(
        status_map,
        BTreeMap::from([
            ("sleeps".to_owned(), RunStatus::Error),
            ("waits".to_owned(), RunStatus::Aborted)
        ]),
        "the running cell ends with an error, and the waiting one is taken off"
    );

    kernel
        .run("stubborn", STUBBORN_CODE)
        .await
        .expect("Python should run");
    read_until(&mut output, |event| {
        matches!(event, KernelEvent::Started { .. })
    })
    .await;
    kernel.interrupt().await.expect("Python should take a stop");
    let event_list = read_until(&mut output, |event| {
        matches!(event, KernelEvent::StopIgnored { .. })
    })
    .await;
    assert!(
        matches!(event_list.last(), Some(KernelEvent::StopIgnored { cell_id }) if cell_id == "stubborn"),
        "the cell that goes on should be named"
    );
    kernel.restart().await.expect("Python should restart");
    read_until(&mut output, |event| *event == KernelEvent::Restarted).await;
    let (text, run_number, _) = run_cell(&kernel, &mut output, "print('kept' in globals())").await;
    kernel.stop().await;
    tracing::info!(text, run_number, "restarted");
    assert_eq!(run_number, Some(1), "run numbers should start again");
    assert_eq!(text, "False\n", "the old variables should be gone");
}

/// - A kernel that ends by itself is named with its cell, and gives its place back
///
/// # Example
/// - Input: a cell that ends its own process
/// - Output: the run logs `python_died`
#[tokio::test(flavor = "multi_thread")]
async fn local_python_that_dies_is_named() {
    let Some(project) = Project::make("local_dies") else {
        return;
    };
    let runner = project.runner(None);
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    kernel
        .run("fatal", "import os\nos._exit(1)")
        .await
        .expect("Python should run");
    let event_list = read_until(&mut output, |event| matches!(event, KernelEvent::Ended(_))).await;
    tracing::info!(event = ?event_list.last(), "python_died");
    assert_eq!(
        event_list.last(),
        Some(&KernelEvent::Ended(KernelEnd::Died {
            cell_id: Some("fatal".to_owned())
        })),
        "the end should name the cell"
    );
    assert_eq!(runner.running_count(), 0, "the place should be free again");
    assert!(
        matches!(kernel.run("next", "1").await, Err(Error::KernelEnded)),
        "a run after the end should be refused"
    );
}

/// - A Folio that is killed leaves neither the kernel nor the helper nor the private folder
///
/// # Example
/// - Input: `notebook_holder` with a running Python, killed
/// - Output: the run logs `holder_killed` with the time until all is gone
#[tokio::test(flavor = "multi_thread")]
async fn local_killed_holder_leaves_nothing() {
    let Some(project) = Project::make("local_killed") else {
        return;
    };
    let report_file = project.root().join("report.txt");
    let mut holder = Command::new(env!("CARGO_BIN_EXE_notebook_holder"))
        .arg(project.root())
        .arg(NOTEBOOK_PATH)
        .arg(project.root().join("bytecode"))
        .arg(&report_file)
        .spawn()
        .expect("the holder should start");
    let begin_time = Instant::now();
    let report = loop {
        let report = fs::read_to_string(&report_file).unwrap_or_default();
        if report.lines().count() == 3 || begin_time.elapsed() > STEP_LIMIT {
            break report;
        }
        sleep(Duration::from_millis(100)).await;
    };
    holder.kill().expect("the holder should be killed");
    holder.wait().expect("the holder should end");
    let line_list: Vec<&str> = report.lines().collect();
    assert_eq!(line_list.len(), 3, "the report should come: {report:?}");
    let begin_time = Instant::now();
    let is_gone = wait_until_gone(&line_list[..2], Duration::from_secs(5)).await;
    tracing::info!(
        elapsed_ms = begin_time.elapsed().as_millis(),
        "holder_killed"
    );
    assert!(is_gone, "the kernel and the helper should be gone");
    assert!(
        !Path::new(line_list[2]).exists(),
        "the private folder should be gone"
    );
}

/// - A helper that hears nothing from the core ends the Python, and so its folder
///
/// # Example
/// - Input: a runner that sends no sign of life, with a limit of 3 seconds
/// - Output: the run logs `quiet_stop`
#[tokio::test(flavor = "multi_thread")]
async fn local_quiet_stop() {
    let Some(project) = Project::make("local_quiet") else {
        return;
    };
    let runner = project.runner(Some(RunnerTestOptions {
        quiet_limit: Duration::from_secs(3),
        is_pinging: false,
        ..usual_options()
    }));
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    let (folder, ..) = run_cell(
        &kernel,
        &mut output,
        "import os\nprint(os.path.dirname(os.environ['IPYTHONDIR']))",
    )
    .await;
    let event_list = read_until(&mut output, |event| matches!(event, KernelEvent::Ended(_))).await;
    tracing::info!(event = ?event_list.last(), "quiet_stop");
    assert_eq!(
        event_list.last(),
        Some(&KernelEvent::Ended(KernelEnd::QuietStop)),
        "the silence should be named"
    );
    assert!(
        !Path::new(folder.trim()).exists(),
        "the private folder should be gone"
    );
}

/// - Only the operator's account can enter the private folder, where IPython keeps the history of the cells
///
/// # Example
/// - Input: a cell that prints the rights of other accounts on the folder above `IPYTHONDIR`
/// - Output: `0o0`
#[tokio::test(flavor = "multi_thread")]
async fn local_private_folder_is_closed_to_others() {
    let Some(project) = Project::make("local_private_folder") else {
        return;
    };
    let runner = project.runner(None);
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    let (text, ..) = run_cell(
        &kernel,
        &mut output,
        "import os, stat\nfolder = os.path.dirname(os.environ['IPYTHONDIR'])\n\
         print(oct(os.stat(folder).st_mode & (stat.S_IRWXG | stat.S_IRWXO)))",
    )
    .await;
    kernel.stop().await;
    tracing::info!(rights = text.trim(), "private_folder_rights");
    assert_eq!(
        text.trim(),
        "0o0",
        "no other account may enter the private folder"
    );
}

/// - No program of a running Python listens where another machine could reach it
///
/// # Example
/// - Input: a cell that prints the numbers of the kernel and the helper
/// - Output: the run logs `listening` with addresses of `127.0.0.1` only
#[tokio::test(flavor = "multi_thread")]
async fn local_listens_on_loopback_only() {
    let Some(project) = Project::make("local_ports") else {
        return;
    };
    let runner = project.runner(None);
    let (kernel, mut output) = project.start(&runner).await.expect("Python should start");
    let (text, ..) = run_cell(
        &kernel,
        &mut output,
        "import os\nprint(os.getpid(), os.getppid())",
    )
    .await;
    let id_list = text.split_whitespace().collect::<Vec<_>>().join(",");
    let listing = Command::new("lsof")
        .args(["-nP", "-a", "-p", &id_list, "-iTCP", "-sTCP:LISTEN"])
        .output();
    kernel.stop().await;
    let Ok(listing) = listing else {
        tracing::warn!(
            test = "local_listens_on_loopback_only",
            reason = "no_lsof",
            "test_skipped"
        );
        return;
    };
    let listing = String::from_utf8_lossy(&listing.stdout).into_owned();
    let address_list: Vec<&str> = listing
        .lines()
        .skip(1)
        .filter_map(|line| line.split_whitespace().rev().nth(1))
        .collect();
    tracing::info!(?address_list, "listening");
    assert!(
        address_list
            .iter()
            .all(|address| address.starts_with("127.0.0.1:")),
        "only this computer may reach Python: {address_list:?}"
    );
}

/// - Without uv, an environment without `ipykernel` is refused before anything starts
///
/// # Example
/// - Input: an empty list of folders for uv
/// - Output: `Error::UvMissing` for this computer
#[tokio::test(flavor = "multi_thread")]
async fn local_uv_missing_named() {
    let Some(project) = Project::make("local_no_uv") else {
        return;
    };
    let runner = project.runner(Some(RunnerTestOptions {
        uv_folder_list: Some(Vec::new()),
        ..usual_options()
    }));
    let refusal = project.start(&runner).await.map(|_| ());
    tracing::info!(?refusal, "uv_missing");
    assert!(
        matches!(
            refusal,
            Err(Error::UvMissing {
                machine: Machine::ThisComputer
            })
        ),
        "the missing uv should be named"
    );
    assert_eq!(runner.running_count(), 0, "no place should be taken");
}

/// - With an empty cache of uv and no internet, the end says that `ipykernel` must be fetched
///
/// # Example
/// - Input: an empty `UV_CACHE_DIR`, and a package index on a closed port
/// - Output: the run logs `no_internet`, after the state `FetchingIpykernel`
#[tokio::test(flavor = "multi_thread")]
async fn local_first_fetch_needs_internet() {
    let Some(project) = Project::make("local_fetch") else {
        return;
    };
    let cache_folder = project.root().join("empty cache").display().to_string();
    let runner = project.runner(Some(RunnerTestOptions {
        variable_list: vec![
            ("UV_CACHE_DIR".to_owned(), cache_folder),
            (
                "UV_DEFAULT_INDEX".to_owned(),
                "http://127.0.0.1:9/simple".to_owned(),
            ),
            ("UV_HTTP_RETRIES".to_owned(), "0".to_owned()),
        ],
        ..usual_options()
    }));
    let (kernel, mut output) = project.start(&runner).await.expect("uv should start");
    let mut watch = kernel.watch();
    let watching = tokio::spawn(async move {
        let mut state_list = Vec::new();
        while let Some(state) = watch.next_change().await {
            state_list.push(state);
        }
        state_list
    });
    let event_list = read_until(&mut output, |event| matches!(event, KernelEvent::Ended(_))).await;
    let state_list = watching.await.expect("the watch should end");
    tracing::info!(?event_list, ?state_list, "no_internet");
    assert_eq!(
        event_list,
        [KernelEvent::Ended(KernelEnd::StartFailed(
            StartProblem::NoInternet
        ))],
        "the missing internet should be named"
    );
    assert_eq!(
        state_list,
        [KernelState::FetchingIpykernel, KernelState::Stopped],
        "the state should say that uv fetches"
    );
}

/// - A window runs three Pythons at most, and its end stops all of them, one still starting
///
/// # Example
/// - Input: four starts, and then `stop_all`
/// - Output: the run logs `limit_checked` with the count 0
#[tokio::test(flavor = "multi_thread")]
async fn local_limit_and_stop_all() {
    let Some(project) = Project::make("local_limit") else {
        return;
    };
    let runner = project.runner(None);
    let mut held_list = Vec::new();
    for _ in 0..3 {
        held_list.push(project.start(&runner).await.expect("three should start"));
    }
    let fourth = project.start(&runner).await.map(|_| ());
    if let Some((_, output)) = held_list.first_mut() {
        read_until(output, |event| matches!(event, KernelEvent::Ready { .. })).await;
    }
    runner.stop_all().await;
    let running_count = runner.running_count();
    tracing::info!(running_count, "limit_checked");
    assert!(
        matches!(fourth, Err(Error::TooManyRunning { limit: 3 })),
        "a fourth should be refused"
    );
    assert_eq!(running_count, 0, "all should have ended");
    assert!(
        held_list.iter().all(|(kernel, _)| !kernel.is_running()),
        "every handle should know it"
    );
}
