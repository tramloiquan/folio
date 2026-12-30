//! password_helper.rs — the talk between the core and the password helper
//! - The SSH program starts Folio a second time for each question, and reads the answer from it
//! - The helper finds the core through a socket that only the operator's account can open, and
//!   proves itself with a code that belongs to one login
//! - The question goes as text; the answer is its length in two bytes, then the bytes

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, File},
    io::{self, Read, Write},
    net::Shutdown,
    os::{fd::AsFd, unix::process::parent_id},
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};

use rustix::process::getuid;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    process::Command,
    time::timeout,
};
use zeroize::Zeroizing;

use crate::{Error, runtime_folder::random_hex};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Names the socket of the core; a run of Folio that finds it set is a password helper
const SOCKET_VAR: &str = "FOLIO_HELPER_SOCKET";

/// Holds the code of the login
const CODE_VAR: &str = "FOLIO_HELPER_CODE";

/// The program the SSH program starts for a question, and the order to use it without a terminal
pub(crate) const ASKPASS_VAR: &str = "SSH_ASKPASS";
pub(crate) const ASKPASS_REQUIRE_VAR: &str = "SSH_ASKPASS_REQUIRE";

/// Set by the SSH program when it wants no text: `confirm` for yes or no, `none` for a notice
const PROMPT_KIND_VAR: &str = "SSH_ASKPASS_PROMPT";

/// - Every variable that starts the helper or tells it what to do
/// - A program that is not the SSH program, such as the operator's shell, leaves all of them out
pub const HELPER_VARIABLE_LIST: [&str; 5] = [
    SOCKET_VAR,
    CODE_VAR,
    ASKPASS_VAR,
    ASKPASS_REQUIRE_VAR,
    PROMPT_KIND_VAR,
];

/// Name of the socket in the private folder of a login
const SOCKET_NAME: &str = "helper";

/// Bytes of the code, too many to guess
const CODE_BYTE_COUNT: usize = 32;

/// A question longer than this is no question of the SSH program
const MAX_CALL_BYTE_COUNT: u64 = 64 * 1024;

/// A helper sends its question at once, so a silent caller is not one
const CALL_TIME_LIMIT: Duration = Duration::from_secs(5);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The core's end of the talk, open for one login
#[derive(Debug)]
pub(crate) struct HelperDesk {
    listener: UnixListener,
    socket_path: PathBuf,
    code: String,
}

impl HelperDesk {
    /// - Opens the socket in the private folder of a login, and picks the code
    ///
    /// # Arguments
    /// - `folder`: the private folder
    ///
    /// # Returns
    /// - the open desk; dropping it closes the socket for good
    ///
    /// # Errors
    /// - `Error::Io` when the socket cannot be made or no random bytes can be read
    ///
    /// # Example
    /// - Input: `/tmp/folio-ssh-812-Xa91`
    /// - Output: a socket `helper` in that folder
    pub(crate) fn open(folder: &Path) -> Result<Self, Error> {
        let socket_path = folder.join(SOCKET_NAME);
        Ok(Self {
            listener: UnixListener::bind(&socket_path)
                .map_err(Error::io("open the socket of the password helper"))?,
            socket_path,
            code: random_hex(CODE_BYTE_COUNT)?,
        })
    }

    /// - Tells the SSH program to put its questions to the helper
    ///
    /// # Arguments
    /// - `command`: the login command, the only one that ever gets these variables
    /// - `helper_program`: the program that calls `run_password_helper`
    ///
    /// # Example
    /// - Input: the command `ssh`, and `/Applications/Folio.app/Contents/MacOS/folio`
    /// - Output: a command with four more variables
    pub(crate) fn add_variables(&self, command: &mut Command, helper_program: &Path) {
        command
            .env(ASKPASS_VAR, helper_program)
            .env(ASKPASS_REQUIRE_VAR, "force")
            .env(SOCKET_VAR, &self.socket_path)
            .env(CODE_VAR, &self.code);
    }

    /// - Waits for someone to open the socket; dropping the wait loses nobody
    ///
    /// # Returns
    /// - the open line, whose caller is not known yet
    ///
    /// # Errors
    /// - `Error::Io` when the socket failed
    ///
    /// # Example
    /// - Input: the SSH program asks for a password
    /// - Output: the line to its helper
    pub(crate) async fn accept(&self) -> Result<UnixStream, Error> {
        self.listener
            .accept()
            .await
            .map(|(stream, _)| stream)
            .map_err(Error::io("listen to the password helper"))
    }

    /// - Reads the question of a caller, and turns away one that is not this login's helper
    ///
    /// # Arguments
    /// - `stream`: the line from `accept`
    ///
    /// # Returns
    /// - the question, or `None` for another account, a wrong code, or a caller that stays silent
    ///
    /// # Example
    /// - Input: a caller with the code of another login
    /// - Output: `None`, and the line is closed
    pub(crate) async fn read_call(&self, mut stream: UnixStream) -> Option<HelperCall> {
        let is_own_account = stream
            .peer_cred()
            .is_ok_and(|peer| peer.uid() == getuid().as_raw());
        let mut content = Vec::new();
        let is_read = is_own_account
            && matches!(
                timeout(
                    CALL_TIME_LIMIT,
                    (&mut stream)
                        .take(MAX_CALL_BYTE_COUNT)
                        .read_to_end(&mut content),
                )
                .await,
                Ok(Ok(_))
            );
        let text = String::from_utf8_lossy(&content);
        let mut part_iter = text.splitn(3, '\n');
        let code = part_iter.next().unwrap_or_default();
        let asking_process = part_iter.next().and_then(|number| number.parse().ok());
        let prompt = part_iter.next();
        match (is_read && code == self.code, asking_process, prompt) {
            (true, Some(asking_process), Some(prompt)) => Some(HelperCall {
                stream,
                asking_process,
                prompt: prompt.to_owned(),
            }),
            _ => {
                tracing::warn!(is_own_account, "helper_call_refused");
                None
            }
        }
    }
}

impl Drop for HelperDesk {
    /// - Takes the socket away with the desk, so no later question reaches Folio
    ///
    /// # Example
    /// - Input: the login is open
    /// - Output: the private folder holds no `helper`
    fn drop(&mut self) {
        // the folder may be deleted already
        let _ = fs::remove_file(&self.socket_path);
    }
}

/// One question that waits for its answer; dropping it leaves the SSH program without one
#[derive(Debug)]
pub(crate) struct HelperCall {
    stream: UnixStream,
    /// Tells the login of the server from the login of a jump host
    pub(crate) asking_process: u32,
    pub(crate) prompt: String,
}

impl HelperCall {
    /// - Sends the answer straight from the caller's memory, so no second copy is made
    ///
    /// # Arguments
    /// - `answer`: the bytes, at most `MAX_SECRET_BYTE_COUNT`
    ///
    /// # Errors
    /// - `Error::Io` when the helper is gone, which the end of the SSH program explains
    ///
    /// # Example
    /// - Input: the bytes `ab`
    /// - Output: the helper reads `0 2 a b`
    pub(crate) async fn answer(mut self, answer: &[u8]) -> Result<(), Error> {
        let action = "answer the password helper";
        let length =
            u16::try_from(answer.len()).map_err(|err| Error::io(action)(io::Error::other(err)))?;
        self.stream
            .write_all(&length.to_be_bytes())
            .await
            .map_err(Error::io(action))?;
        self.stream
            .write_all(answer)
            .await
            .map_err(Error::io(action))
    }
}

//////////////////////////////////////////////////////////////////////
// RUN PASSWORD HELPER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Puts one question to the core, and hands its answer to the SSH program
/// - The answer is held in one place only, which is overwritten at the end
///
/// # Arguments
/// - `socket_path`: the socket of the core
///
/// # Errors
/// - any error of the socket; an answer that did not arrive whole is never passed on
///
/// # Example
/// - Input: the argument `folio@web-01's password: `
/// - Output: the typed password and a line break on standard output
fn rph_ask(socket_path: &Path) -> io::Result<()> {
    let prompt = std::env::args_os().nth(1).unwrap_or_default();
    let code = std::env::var(CODE_VAR).map_err(io::Error::other)?;
    let mut stream = std::os::unix::net::UnixStream::connect(socket_path)?;
    stream
        .write_all(format!("{code}\n{}\n{}", parent_id(), prompt.to_string_lossy()).as_bytes())?;
    stream.shutdown(Shutdown::Write)?;
    let mut length = [0; 2];
    stream.read_exact(&mut length)?;
    let mut answer = Zeroizing::new(vec![0; usize::from(u16::from_be_bytes(length)) + 1]);
    if let Some((line_end, content)) = answer.split_last_mut() {
        stream.read_exact(content)?;
        *line_end = b'\n';
    }
    // the standard output of Rust would keep a copy in its buffer
    File::from(io::stdout().as_fd().try_clone_to_owned()?).write_all(&answer)
}

/// - Runs this program as the password helper, when the SSH program started it for that
/// - The first line of `main` calls it, before logging, windows, or anything else
///
/// # Returns
/// - `None` in a normal run, and otherwise the exit code with which `main` ends at once
///
/// # Example
/// - Input: a run that the SSH program started with a question
/// - Output: `Some(ExitCode::SUCCESS)`, with the answer on standard output
pub fn run_password_helper() -> Option<ExitCode> {
    std::env::var_os(SOCKET_VAR).map(|socket_path| {
        match std::env::var(PROMPT_KIND_VAR).as_deref() {
            // a notice needs no answer
            Ok("none") => ExitCode::SUCCESS,
            // yes or no is asked only for shared keys, which Folio leaves switched off
            Ok("confirm") => ExitCode::FAILURE,
            _ => match rph_ask(Path::new(&socket_path)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(_) => ExitCode::FAILURE,
            },
        }
    })
}
