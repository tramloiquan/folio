//! start_command.rs — how a Python starts: the case, the command, and the words of a failure
//! - Every case ends in the same loader, which reads the helper's text from standard input, so
//!   the helper is never written to a disk
//! - uv is always given the environment by name and never syncs, so the project stays as it is

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{ffi::OsString, path::Path, process::Stdio, time::Duration};

use ssh_connection::ServerCommand;
use tokio::process::Command;

use crate::{Environment, Error, Machine, StartProblem};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The kernel helper, which ships inside the program
pub(crate) const HELPER_TEXT: &str = include_str!("../helper/kernel_helper.py");

/// - Reads exactly the helper's length and runs it; the lines after it stay in the same reader
/// - `folio_helper` in the command line lets a test find the helper among the processes
const LOADER: &str = "import sys;n=int(sys.argv[1]);s=sys.stdin.buffer.read(n);\
                      exec(compile(s,'folio_helper','exec'),{'__name__':'__main__'})";

/// - Starts Python on the server from the notebook's folder, `$1`, with a private folder that goes
///   away with it
/// - `$2` is the loader, `$3` the helper's length, `$4` the quiet seconds, and the rest the words
///   of the program
/// - The bytecode stays in the private folder, so nothing is left on the server
const START_SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || exit 71
l=$2
n=$3
q=$4
shift 4
d=$(mktemp -d "${TMPDIR:-/tmp}/folio-k-XXXXXXXX") || exit 72
unset VIRTUAL_ENV
export PYTHONPYCACHEPREFIX="$d/pycache"
"$@" -I -X "pycache_prefix=$d/pycache" -c "$l" "$n" "$d" "$q"
c=$?
rm -rf -- "$d"
exit "$c"
"#;

/// The exit code of `START_SCRIPT` when the notebook's folder is gone
const FOLDER_GONE_CODE: i32 = 71;

/// The helper stops after this long without a message from the core
pub(crate) const QUIET_LIMIT: Duration = Duration::from_secs(60);

/// - How the private folder of a helper is named
/// - It is short, since the paths of the Unix sockets inside stay under the 104 bytes of macOS
pub(crate) const PRIVATE_FOLDER_PREFIX: &str = "folio-k-";

/// uv's words when the offline attempt needs a package that its cache lacks
const OFFLINE_MISS_MARKER: &str = "network was disabled";

/// uv's words when the package index cannot be reached
const FETCH_FAILED_MARKER: &str = "Failed to fetch";

/// The first words of a line that says why Python ended
const TRACEBACK_MARKER: &str = "Traceback (most recent call last)";

/// A longer line of uv or Python is cut, since a notice shows it
const MAX_REASON_CHAR_COUNT: usize = 500;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Which of the three commands starts the Python
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StartCase {
    /// The environment has `ipykernel`, so its own Python runs and uv is not needed
    OwnPython,
    /// uv adds `ipykernel` from its cache
    UvOffline,
    /// uv fetches `ipykernel` once from the internet
    UvOnline,
}

/// What an end before `ready` means for the next step
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StartFailure {
    /// The offline attempt lacked `ipykernel`, so the online one comes next
    NeedsFetch,
    /// The start is over, with this problem
    Final(StartProblem),
}

/// Where a local Python runs, and what it is told
#[derive(Debug)]
pub(crate) struct LocalStart<'a> {
    pub(crate) folder: &'a Path,
    pub(crate) bytecode_folder: &'a Path,
    pub(crate) private_folder: &'a Path,
    pub(crate) quiet_limit: Duration,
    pub(crate) variable_list: &'a [(OsString, OsString)],
}

//////////////////////////////////////////////////////////////////////
// CHOOSE START CASE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Picks how the Python of an environment starts
///
/// # Arguments
/// - `environment`: the environment that the notebook uses
/// - `uv_path`: uv on its machine, or `None`
/// - `machine`: the machine, which the error names
///
/// # Returns
/// - the first case that fits
///
/// # Errors
/// - `Error::UvMissing` for an environment without `ipykernel` on a machine without uv
///
/// # Example
/// - Input: an environment without `ipykernel`, and a uv
/// - Output: `StartCase::UvOffline`
pub(crate) fn choose_start_case(
    environment: &Environment,
    uv_path: Option<&str>,
    machine: &Machine,
) -> Result<StartCase, Error> {
    if environment.has_ipykernel {
        Ok(StartCase::OwnPython)
    } else if uv_path.is_some() {
        Ok(StartCase::UvOffline)
    } else {
        Err(Error::UvMissing {
            machine: machine.clone(),
        })
    }
}

//////////////////////////////////////////////////////////////////////
// LIST PROGRAM WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the program and its words up to Python itself
///
/// # Arguments
/// - `case`: how the Python starts
/// - `python_path`: the full path of `.venv/bin/python`
/// - `uv_path`: the full path of uv, which the two uv cases need
///
/// # Returns
/// - the words, the program first
///
/// # Example
/// - Input: `StartCase::OwnPython` and `/srv/research/.venv/bin/python`
/// - Output: `["/srv/research/.venv/bin/python"]`
pub(crate) fn list_program_words(
    case: StartCase,
    python_path: &str,
    uv_path: Option<&str>,
) -> Vec<String> {
    let word_list = match case {
        StartCase::OwnPython => vec![python_path],
        StartCase::UvOffline | StartCase::UvOnline => {
            let mut word_list = vec![
                uv_path.unwrap_or("uv"),
                "run",
                "--no-project",
                "--no-config",
            ];
            if case == StartCase::UvOffline {
                word_list.push("--offline");
            }
            word_list.extend(["--python", python_path, "--with", "ipykernel", "python"]);
            word_list
        }
    };
    word_list.into_iter().map(str::to_owned).collect()
}

//////////////////////////////////////////////////////////////////////
// BUILD LOCAL COMMAND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes the command that starts a Python on this computer, in a process group of its own
/// - An environment that was active where Folio started is left out, so it cannot turn uv away
///   from the found one
///
/// # Arguments
/// - `word_list`: the program and its words, from `list_program_words`
/// - `start`: the folders, the quiet limit, and more variables
///
/// # Returns
/// - the command, ready to spawn
///
/// # Example
/// - Input: the words of `uv run`, in the folder `/Users/me/research/notebooks`
/// - Output: a command that runs there and writes its bytecode elsewhere
pub(crate) fn build_local_command(word_list: &[String], start: &LocalStart<'_>) -> Command {
    let mut prefix = OsString::from("pycache_prefix=");
    prefix.push(start.bytecode_folder);
    let mut command = Command::new(word_list.first().map_or("", String::as_str));
    command
        .args(word_list.iter().skip(1))
        .args(["-I", "-X"])
        .arg(prefix)
        .args(["-c", LOADER])
        .arg(HELPER_TEXT.len().to_string())
        .arg(start.private_folder)
        .arg(start.quiet_limit.as_secs().to_string())
        .current_dir(start.folder)
        .env_remove("VIRTUAL_ENV")
        .env("PYTHONPYCACHEPREFIX", start.bytecode_folder)
        .envs(start.variable_list.iter().cloned())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true);
    command
}

//////////////////////////////////////////////////////////////////////
// BUILD REMOTE COMMAND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes the command that starts a Python on the server
///
/// # Arguments
/// - `word_list`: the program and its words, from `list_program_words`
/// - `folder`: the full path of the notebook's folder
/// - `quiet_limit`: how long the helper waits for a sign of life
///
/// # Returns
/// - the fixed script, with every path as a value
///
/// # Example
/// - Input: the words of `uv run`, and `/srv/research/notebooks`
/// - Output: a command that leaves nothing on the server but what uv keeps in its cache
pub(crate) fn build_remote_command(
    word_list: &[String],
    folder: &str,
    quiet_limit: Duration,
) -> ServerCommand {
    let command = ServerCommand::new(START_SCRIPT)
        .argument(folder)
        .argument(LOADER)
        .argument(HELPER_TEXT.len().to_string())
        .argument(quiet_limit.as_secs().to_string());
    word_list.iter().fold(command, ServerCommand::argument)
}

//////////////////////////////////////////////////////////////////////
// READ START FAILURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Says why a Python ended before it was ready
///
/// # Arguments
/// - `case`: how it was started
/// - `exit_code`: its exit code, when it had one
/// - `error_text`: what uv, Python, or the helper wrote as errors
///
/// # Returns
/// - the problem, or that uv has to fetch `ipykernel` first
///
/// # Example
/// - Input: `StartCase::UvOffline`, and uv's line that the network was disabled
/// - Output: `StartFailure::NeedsFetch`
pub(crate) fn read_start_failure(
    case: StartCase,
    exit_code: Option<i32>,
    error_text: &[u8],
) -> StartFailure {
    let text = String::from_utf8_lossy(error_text);
    if exit_code == Some(FOLDER_GONE_CODE) {
        StartFailure::Final(StartProblem::FolderMissing)
    } else if case == StartCase::UvOffline && text.contains(OFFLINE_MISS_MARKER) {
        StartFailure::NeedsFetch
    } else if case == StartCase::UvOnline && text.contains(FETCH_FAILED_MARKER) {
        StartFailure::Final(StartProblem::NoInternet)
    } else if case == StartCase::OwnPython || text.contains(TRACEBACK_MARKER) {
        StartFailure::Final(StartProblem::PythonFailed {
            message: pick_last_line(error_text),
        })
    } else {
        StartFailure::Final(StartProblem::UvFailed {
            message: pick_uv_reason(&text).unwrap_or_else(|| pick_last_line(error_text)),
        })
    }
}

/// - Picks the line in which uv says what went wrong, since its last line is often only a hint
///
/// # Arguments
/// - `text`: what uv wrote as errors
///
/// # Returns
/// - the first line of its error without its sign, or `None` when uv named no error
///
/// # Example
/// - Input: `error: No interpreter found`, and a hint after it
/// - Output: `Some("No interpreter found")`
fn pick_uv_reason(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find_map(|line| {
            line.strip_prefix("error:")
                .or_else(|| line.strip_prefix('×'))
        })
        .map(|line| clean_line(line.trim()))
        .filter(|line| !line.is_empty())
}

/// - Picks the last line of an error text, where Python writes its reason
///
/// # Arguments
/// - `error_text`: the bytes of the error text
///
/// # Returns
/// - the line, short and without control characters; empty when there is none
///
/// # Example
/// - Input: a traceback that ends with `ImportError: no module named zmq`
/// - Output: `ImportError: no module named zmq`
pub(crate) fn pick_last_line(error_text: &[u8]) -> String {
    String::from_utf8_lossy(error_text)
        .lines()
        .rev()
        .map(clean_line)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
}

/// - Makes a line of a program fit for a notice
///
/// # Arguments
/// - `line`: the line
///
/// # Returns
/// - its first part without control characters
///
/// # Example
/// - Input: a line with a tab at its end
/// - Output: the line without the tab
fn clean_line(line: &str) -> String {
    line.chars()
        .filter(|letter| !letter.is_control())
        .take(MAX_REASON_CHAR_COUNT)
        .collect::<String>()
        .trim()
        .to_owned()
}
