//! login_report.rs — the messages of the SSH program, read as steps and as the reason of a failure
//! - Nothing here decides whether a login is open or a key is right; a message only fills a screen
//! - A server can write lines of its own into these messages, so a file is read only when it is a
//!   known hosts file
//! - A machine out of reach is sorted by the operating system's words at the end of the SSH
//!   program's line, and by the address it connected to

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{fs, net::IpAddr, path::Path, process::Stdio, time::Duration};

use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

use crate::{Error, SshFiles, route::Machine, ssh_connection::LOGIN_TIME_LIMIT};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The program that turns a recorded key into its fingerprint
const SSH_KEYGEN_PROGRAM: &str = "/usr/bin/ssh-keygen";

/// It works on one line, so it answers at once
const FINGERPRINT_TIME_LIMIT: Duration = Duration::from_secs(5);

/// The known hosts files of the whole computer, beside the operator's own
const SYSTEM_KNOWN_HOSTS_LIST: [&str; 2] =
    ["/etc/ssh/ssh_known_hosts", "/etc/ssh/ssh_known_hosts2"];

/// The last messages hold the reason of a failure, and the ones before them are progress
const MAX_MESSAGE_COUNT: usize = 40;

/// Longer messages are banners
const MAX_MESSAGE_LENGTH: usize = 500;

/// The words of macOS and Linux for a machine that sends nothing back
const AWAY_REASON_LIST: [&str; 3] = [
    "Host is down",
    "Operation timed out",
    "Connection timed out",
];

/// A machine that is on, with nothing listening on the port
const REFUSED_REASON: &str = "Connection refused";

/// What macOS answers at once when its Local Network permission does not cover the app
const NO_ROUTE_REASON: &str = "No route to host";

/// A name with this end is found on the local network by multicast DNS
const LOCAL_NAME_END: &str = ".local";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// How far the login to one machine is
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginStep {
    ReachingServer,
    CheckingHostKey,
    LoggingIn,
    Done,
}

/// The step that one machine of the login has reached
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoginProgress {
    /// Place of the machine in `Login::machine_list`
    pub machine_index: usize,
    pub step: LoginStep,
}

/// The line of a known hosts file that no longer fits the server
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedKey {
    pub file: String,
    pub line_number: usize,
    /// Missing when the file could not be read
    pub fingerprint: Option<String>,
}

/// A host key that is not the recorded one
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostKeyChange {
    pub machine: String,
    pub sent_fingerprint: String,
    pub recorded_key: Option<RecordedKey>,
}

/// How a login ended before its connection was open
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginEnd {
    /// The SSH program ended by itself
    ProgramEnded,
    /// The login made no progress within `LOGIN_TIME_LIMIT`
    OutOfTime,
}

/// One machine of the login, with what an error says about it
#[derive(Debug, Clone, Default)]
struct ReportedMachine {
    name: String,
    port: u16,
    user: String,
}

/// What the messages of one login have told so far
#[derive(Debug)]
pub(crate) struct LoginReport {
    machine_list: Vec<ReportedMachine>,
    progress: LoginProgress,
    message_list: Vec<String>,
    /// The address in brackets of the last `debug1: Connecting to` line
    last_address: Option<String>,
    /// Whether the present machine took the connection, from `debug1: Connection established.`
    is_connected: bool,
}

impl LoginReport {
    /// - Starts a report at the first machine
    ///
    /// # Arguments
    /// - `route`: the machines of the login; at least one
    ///
    /// # Returns
    /// - a report whose first step is `ReachingServer`
    ///
    /// # Example
    /// - Input: the machines `jump` and `inner`
    /// - Output: a report at `jump`
    pub(crate) fn new(route: &[Machine]) -> Self {
        Self::with_machine_list(
            route
                .iter()
                .map(|machine| ReportedMachine {
                    name: machine.name.clone(),
                    port: machine.port,
                    user: machine.user.clone(),
                })
                .collect(),
        )
    }

    /// - Starts a report at the first of these machines
    ///
    /// # Arguments
    /// - `machine_list`: the machines in the order the login reaches them
    ///
    /// # Returns
    /// - a report whose first step is `ReachingServer`, with no message read
    ///
    /// # Example
    /// - Input: the machine `web-01`, port `22`, user `folio`
    /// - Output: a report at `web-01`
    fn with_machine_list(machine_list: Vec<ReportedMachine>) -> Self {
        Self {
            machine_list,
            progress: LoginProgress {
                machine_index: 0,
                step: LoginStep::ReachingServer,
            },
            message_list: Vec::new(),
            last_address: None,
            is_connected: false,
        }
    }

    /// - Gives the step the login has reached
    ///
    /// # Returns
    /// - the machine and its step
    ///
    /// # Example
    /// - Input: a new report
    /// - Output: machine `0` at `ReachingServer`
    pub(crate) fn progress(&self) -> LoginProgress {
        self.progress
    }

    /// - Takes in one message
    /// - The machines log in one after another, so a step always belongs to the present machine
    ///
    /// # Arguments
    /// - `message`: one line of the SSH program
    ///
    /// # Returns
    /// - every step that this message brought
    ///
    /// # Example
    /// - Input: `Authenticated to 10.0.0.1 ([10.0.0.1]:22) using "publickey".`, from the jump host
    /// - Output: `jump` at `Done`, then `inner` at `ReachingServer`
    pub(crate) fn read_message(&mut self, message: &str) -> Vec<LoginProgress> {
        if let Some(rest) = message.strip_prefix("debug1: Connecting to ") {
            self.last_address = rest
                .split_once(" [")
                .and_then(|(_, rest)| rest.split_once(']'))
                .map(|(address, _)| address.to_owned());
        } else if message.starts_with("debug1: Connection established") {
            self.is_connected = true;
        }
        let step = if message.starts_with("debug1: Remote protocol version ") {
            Some(LoginStep::CheckingHostKey)
        } else if message.starts_with("debug1: SSH2_MSG_SERVICE_ACCEPT received") {
            Some(LoginStep::LoggingIn)
        } else if message.starts_with("Authenticated to ") {
            Some(LoginStep::Done)
        } else {
            None
        };
        // Ubuntu's SSH program names its version without the mark of a detail
        let is_detail = message.starts_with("debug")
            || message.starts_with("OpenSSH_")
            || message.trim().is_empty();
        if step.is_none() && !is_detail {
            if self.message_list.len() == MAX_MESSAGE_COUNT {
                self.message_list.remove(0);
            }
            self.message_list.push(
                message
                    .chars()
                    .filter(|letter| !letter.is_control())
                    .take(MAX_MESSAGE_LENGTH)
                    .collect(),
            );
        }
        let mut progress_list = Vec::new();
        if let Some(step) = step {
            self.progress.step = step;
            progress_list.push(self.progress);
            if step == LoginStep::Done && self.progress.machine_index + 1 < self.machine_list.len()
            {
                self.progress = LoginProgress {
                    machine_index: self.progress.machine_index + 1,
                    step: LoginStep::ReachingServer,
                };
                self.is_connected = false;
                progress_list.push(self.progress);
            }
        }
        progress_list
    }

    /// - Says why the login made no progress within `LOGIN_TIME_LIMIT`
    /// - A machine that never took the connection may be switched off; one that did is on
    ///
    /// # Returns
    /// - `Error::MachineAway` before the present machine took the connection, otherwise
    ///   `Error::NoAnswer` that names the time limit
    ///
    /// # Example
    /// - Input: a login at `ReachingServer` whose machine never answered
    /// - Output: `web-01 did not answer on port 22: it may be switched off or not on this network`
    pub(crate) fn time_limit_error(&self) -> Error {
        if self.progress.step == LoginStep::ReachingServer && !self.is_connected {
            let machine = self.present_machine();
            Error::MachineAway {
                machine: machine.name,
                port: machine.port,
            }
        } else {
            self.no_answer(&format!(
                "no answer within {} seconds",
                LOGIN_TIME_LIMIT.as_secs()
            ))
        }
    }

    /// - Says why the SSH program ended before the login was open
    /// - When a jump host fails, the program behind it only says that its line was cut, so the
    ///   first message that names a cause counts
    ///
    /// # Arguments
    /// - `files`: names the known hosts file, whose line a changed key is compared with
    ///
    /// # Returns
    /// - the error that the Connect screen shows
    ///
    /// # Example
    /// - Input: a login as `folio` that ended with `Permission denied (publickey,password).`
    /// - Output: `Error::LoginRefused { machine: "web-01", user: "folio" }`
    pub(crate) async fn end_error(&self, files: &SshFiles) -> Error {
        let ReportedMachine {
            name: machine,
            user,
            ..
        } = self.present_machine();
        let find = |sign: &str| {
            self.message_list
                .iter()
                .find(|message| message.contains(sign))
        };
        if find("has changed and you have requested strict checking").is_some() {
            Error::HostKeyChanged(Box::new(self.read_host_key_change(files).await))
        } else if find("ssh: Could not resolve hostname").is_some() {
            Error::HostNotFound { machine }
        } else if let Some(message) = find("ssh: connect to host ") {
            self.reach_error(message, true)
        } else if let Some(message) = find("open failed: connect failed: ") {
            self.reach_error(message, false)
        } else if find(": Permission denied (").is_some() {
            Error::LoginRefused { machine, user }
        } else {
            let message = self
                .message_list
                .iter()
                .find(|message| {
                    !message.starts_with("Warning: ") && !message.contains("UNKNOWN port 65535")
                })
                .cloned()
                .unwrap_or_else(|| "the SSH program gave no reason".to_owned());
            if self.progress.step == LoginStep::ReachingServer {
                self.no_answer(&message)
            } else {
                Error::LoginFailed { machine, message }
            }
        }
    }

    /// - Names why the SSH program, or a jump host for it, could not reach the present machine
    /// - Only the SSH program's own line can show that macOS kept Folio off the local network,
    ///   since a jump host reaches the machine through a network of its own
    ///
    /// # Arguments
    /// - `message`: the line that ends with the operating system's words
    /// - `is_direct`: whether the SSH program on this computer wrote the line, and not a jump host
    ///
    /// # Returns
    /// - `Error::LocalNetworkBlocked`, `Error::MachineAway`, `Error::NoSshServer`, or
    ///   `Error::NoAnswer` with the words
    ///
    /// # Example
    /// - Input: `ssh: connect to host 192.168.1.20 port 22: No route to host`, on macOS
    /// - Output: `Error::LocalNetworkBlocked { machine: "192.168.1.20", port: 22 }`
    fn reach_error(&self, message: &str, is_direct: bool) -> Error {
        let ReportedMachine { name, port, .. } = self.present_machine();
        let reason = message.rsplit(": ").next().unwrap_or(message);
        let host = message
            .split_once("connect to host ")
            .and_then(|(_, rest)| rest.split_once(" port "))
            .map(|(host, _)| host);
        let is_local = [host, self.last_address.as_deref()]
            .into_iter()
            .flatten()
            .any(is_local_address);
        if is_direct && cfg!(target_os = "macos") && reason == NO_ROUTE_REASON && is_local {
            Error::LocalNetworkBlocked {
                machine: name,
                port,
            }
        } else if AWAY_REASON_LIST.contains(&reason) {
            Error::MachineAway {
                machine: name,
                port,
            }
        } else if reason == REFUSED_REASON {
            Error::NoSshServer {
                machine: name,
                port,
            }
        } else {
            self.no_answer(reason)
        }
    }

    /// - Says that the present machine did not answer, with the words that tell why
    ///
    /// # Arguments
    /// - `reason`: the words that follow "did not answer on port 22"
    ///
    /// # Returns
    /// - `Error::NoAnswer` for the present machine
    ///
    /// # Example
    /// - Input: `no answer within 30 seconds`
    /// - Output: `web-01 did not answer on port 22: no answer within 30 seconds`
    fn no_answer(&self, reason: &str) -> Error {
        let ReportedMachine { name, port, .. } = self.present_machine();
        Error::NoAnswer {
            machine: name,
            port,
            reason: reason.to_owned(),
        }
    }

    /// - Gives the machine whose login runs now
    ///
    /// # Returns
    /// - its name, its port, and its user
    ///
    /// # Example
    /// - Input: a login that has passed the jump host
    /// - Output: `inner`, `22`, and `folio`
    fn present_machine(&self) -> ReportedMachine {
        self.machine_list
            .get(self.progress.machine_index)
            .cloned()
            .unwrap_or_default()
    }

    /// - Collects what the operator needs to compare the two keys
    ///
    /// # Arguments
    /// - `files`: names the known hosts file
    ///
    /// # Returns
    /// - the fingerprint the server sent, and the recorded line with its fingerprint
    ///
    /// # Example
    /// - Input: the message `Offending ED25519 key in /Users/ann/.ssh/known_hosts:12`
    /// - Output: line `12` of that file, with the fingerprint of the key in it
    async fn read_host_key_change(&self, files: &SshFiles) -> HostKeyChange {
        let sent_fingerprint = self
            .message_list
            .iter()
            .skip_while(|message| !message.contains("key sent by the remote host is"))
            .nth(1)
            .map_or("", String::as_str)
            .trim_end_matches('.')
            .to_owned();
        let place = self
            .message_list
            .iter()
            .filter(|message| message.starts_with("Offending "))
            .find_map(|message| message.split_once(" key in ")?.1.rsplit_once(':'))
            .and_then(|(file, number)| Some((file.to_owned(), number.trim().parse().ok()?)));
        let recorded_key = match place {
            Some((file, line_number)) => Some(RecordedKey {
                fingerprint: read_recorded_fingerprint(files, Path::new(&file), line_number).await,
                file,
                line_number,
            }),
            None => None,
        };
        HostKeyChange {
            machine: self.present_machine().name,
            sent_fingerprint,
            recorded_key,
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether an address or a name is on the local network, where macOS asks for its Local
///   Network permission
/// - The local network is `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`,
///   `fc00::/7`, `fe80::/10`, and the names that end in `.local`
///
/// # Arguments
/// - `address`: an IP address, with or without brackets and a zone, or a host name
///
/// # Returns
/// - whether it is on the local network
///
/// # Example
/// - Input: `192.168.1.20`, `fe80::1%en0`, or `nas.local`
/// - Output: `true`, where `8.8.8.8` and `web-01` give `false`
fn is_local_address(address: &str) -> bool {
    let host = address.trim_start_matches('[').trim_end_matches(']');
    let host = host.split_once('%').map_or(host, |(host, _)| host);
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => ip.is_unique_local() || ip.is_unicast_link_local(),
        Err(_) => host
            .trim_end_matches('.')
            .to_ascii_lowercase()
            .ends_with(LOCAL_NAME_END),
    }
}

//////////////////////////////////////////////////////////////////////
// READ LOGIN END FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads the recorded messages of a login to one machine, and says how it ended
/// - Reads them exactly as a running login does, so a test can check an end that only another
///   computer can bring about, such as macOS keeping Folio off the local network
///
/// # Arguments
/// - `machine`: the name the operator knows
/// - `port`: its SSH port
/// - `user`: the user the SSH program tried, as `ssh -G` gives it
/// - `message_list`: the lines of the SSH program, in order
/// - `end`: whether the program ended or the login ran out of time
/// - `files`: the known hosts file, read only when the messages tell of a changed host key
///
/// # Returns
/// - the error that the running login would give
///
/// # Example
/// - Input: `192.168.1.20`, `22`, `ann`, the lines `debug1: Connecting to 192.168.1.20
///   [192.168.1.20] port 22.` and `ssh: connect to host 192.168.1.20 port 22: No route to host`,
///   and `ProgramEnded`, on macOS
/// - Output: `Error::LocalNetworkBlocked { machine: "192.168.1.20", port: 22 }`
pub async fn read_login_end(
    machine: &str,
    port: u16,
    user: &str,
    message_list: &[&str],
    end: LoginEnd,
    files: &SshFiles,
) -> Error {
    let mut report = LoginReport::with_machine_list(vec![ReportedMachine {
        name: machine.to_owned(),
        port,
        user: user.to_owned(),
    }]);
    for message in message_list {
        report.read_message(message);
    }
    match end {
        LoginEnd::ProgramEnded => report.end_error(files).await,
        LoginEnd::OutOfTime => report.time_limit_error(),
    }
}

//////////////////////////////////////////////////////////////////////
// READ RECORDED FINGERPRINT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Works out the fingerprint of one line of a known hosts file
///
/// # Arguments
/// - `files`: names the known hosts file of the login
/// - `file`: the file that the message named
/// - `line_number`: the line, counted from 1
///
/// # Returns
/// - the fingerprint, or `None` when the file is no known hosts file or the line holds no key
///
/// # Example
/// - Input: line `12` of `/Users/ann/.ssh/known_hosts`
/// - Output: `SHA256:cijh…`
async fn read_recorded_fingerprint(
    files: &SshFiles,
    file: &Path,
    line_number: usize,
) -> Option<String> {
    let is_known_hosts = files.known_hosts_path().is_some_and(|path| path == file)
        || SYSTEM_KNOWN_HOSTS_LIST
            .iter()
            .any(|path| Path::new(path) == file);
    let content = is_known_hosts.then(|| fs::read(file).ok()).flatten()?;
    let line = content
        .split(|byte| *byte == b'\n')
        .nth(line_number.checked_sub(1)?)?;
    let mut child = Command::new(SSH_KEYGEN_PROGRAM)
        .args(["-l", "-E", "sha256", "-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    child.stdin.take()?.write_all(line).await.ok()?;
    let output = timeout(FINGERPRINT_TIME_LIMIT, child.wait_with_output())
        .await
        .ok()?
        .ok()?;
    String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .find(|word| word.starts_with("SHA256:"))
        .map(str::to_owned)
}
