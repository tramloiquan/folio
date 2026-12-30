//! smoke_login_report.rs — reads recorded ends of the SSH program, as a running login reads them
//! - A test cannot make macOS refuse the local network or switch a machine off, so these lines
//!   come from the SSH program of macOS 27 on 24 December 2026, and need no test server

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use ssh_connection::{Error, LoginEnd, SshFiles, read_login_end};
use tempfile::TempDir;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The first lines of every login, before the SSH program reaches the network
const START_LINE_LIST: [&str; 2] = [
    "OpenSSH_10.2p1, LibreSSL 3.3.6",
    "debug1: Reading configuration data /tmp/folio-login/config",
];

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Names SSH files in a new temporary folder, so no test can read the operator's
///
/// # Returns
/// - the folder, which deletes itself when dropped, and the files inside it
///
/// # Example
/// - Input: nothing
/// - Output: files below `/tmp/.tmpXa91`, none of which exists
fn test_files() -> (TempDir, SshFiles) {
    let folder = tempfile::tempdir().expect("a temporary folder should be made");
    let files = SshFiles::for_test(
        &folder.path().join("known_hosts"),
        &folder.path().join("config"),
    )
    .expect("a plain temporary path should be accepted");
    (folder, files)
}

/// - Reads the recorded end of a login to one machine, behind the first lines of every login
///
/// # Arguments
/// - `machine`: the name the operator knows
/// - `port`: its SSH port
/// - `line_list`: the lines after the first ones
/// - `end`: how the login ended
///
/// # Returns
/// - the error of the login, which tried the user `ann`
///
/// # Example
/// - Input: `192.168.1.20`, `22`, a line with `Connection refused`, and `ProgramEnded`
/// - Output: `Error::NoSshServer { machine: "192.168.1.20", port: 22 }`
async fn read_end(machine: &str, port: u16, line_list: &[&str], end: LoginEnd) -> Error {
    let (_folder, files) = test_files();
    let message_list: Vec<&str> = START_LINE_LIST.iter().chain(line_list).copied().collect();
    read_login_end(machine, port, "ann", &message_list, end, &files).await
}

//////////////////////////////////////////////////////////////////////
// SSH CONNECTION TESTS
//////////////////////////////////////////////////////////////////////

/// - "No route to host" for a local address is the local network case on macOS alone, and the
///   same words for an address of the internet or from a jump host stay an ordinary no answer
///
/// # Example
/// - Input: `192.168.1.20`, the host `nas` with a local `HostName`, `nas.local` at `fe80::1%en0`,
///   `203.0.113.5`, and a jump host's line, each with "No route to host"
/// - Output: on macOS, `LocalNetworkBlocked` for the first three and `NoAnswer` for the others;
///   on Ubuntu, `NoAnswer` for all five
#[tokio::test]
async fn local_network_end_is_named_on_macos() {
    sysconf::init_logging();
    let local_list = [
        (
            "192.168.1.20",
            [
                "debug1: Connecting to 192.168.1.20 [192.168.1.20] port 22.",
                "debug1: connect to address 192.168.1.20 port 22: No route to host",
                "ssh: connect to host 192.168.1.20 port 22: No route to host",
            ],
        ),
        (
            "nas",
            [
                "debug1: Connecting to 10.0.0.20 [10.0.0.20] port 22.",
                "debug1: connect to address 10.0.0.20 port 22: No route to host",
                "ssh: connect to host 10.0.0.20 port 22: No route to host",
            ],
        ),
        (
            "nas.local",
            [
                "debug1: Connecting to nas.local [fe80::1%en0] port 22.",
                "debug1: connect to address fe80::1%en0 port 22: No route to host",
                "ssh: connect to host nas.local port 22: No route to host",
            ],
        ),
    ];
    for (machine, line_list) in local_list {
        let err = read_end(machine, 22, &line_list, LoginEnd::ProgramEnded).await;
        tracing::info!(machine, error = %err, "local_end_read");
        let is_named = if cfg!(target_os = "macos") {
            matches!(&err, Error::LocalNetworkBlocked { machine: name, port }
                if name == machine && *port == 22)
        } else {
            matches!(&err, Error::NoAnswer { reason, .. } if reason == "No route to host")
        };
        assert!(
            is_named,
            "{machine} should read as the local network case on macOS: {err:?}"
        );
    }
    let blocked_text = Error::LocalNetworkBlocked {
        machine: "192.168.1.20".to_owned(),
        port: 22,
    }
    .to_string();
    tracing::info!(blocked_text, "local_network_message");
    assert!(
        blocked_text.ends_with("System Settings, Privacy & Security, Local Network, Folio"),
        "the message should show the way to the switch"
    );
    let internet_line_list = [
        "debug1: Connecting to 203.0.113.5 [203.0.113.5] port 22.",
        "ssh: connect to host 203.0.113.5 port 22: No route to host",
    ];
    let err = read_end(
        "203.0.113.5",
        22,
        &internet_line_list,
        LoginEnd::ProgramEnded,
    )
    .await;
    tracing::info!(error = %err, "internet_end_read");
    assert!(
        matches!(&err, Error::NoAnswer { reason, .. } if reason == "No route to host"),
        "an address of the internet should keep the words of the SSH program: {err:?}"
    );
    let jump_line_list = [
        "debug1: Connecting to 192.168.1.5 [192.168.1.5] port 22.",
        "debug1: Connection established.",
        "channel 0: open failed: connect failed: No route to host",
        "stdio forwarding failed",
    ];
    let err = read_end("192.168.1.20", 22, &jump_line_list, LoginEnd::ProgramEnded).await;
    tracing::info!(error = %err, "jump_end_read");
    assert!(
        matches!(&err, Error::NoAnswer { reason, .. } if reason == "No route to host"),
        "a jump host's words should never read as the local network case: {err:?}"
    );
}

/// - A machine that sends nothing back may be switched off, and one that refuses the connection
///   runs no SSH server, whether the SSH program ended or Folio's time limit did
///
/// # Example
/// - Input: "Host is down", "Operation timed out", "Connection refused", and a time limit before
///   and after `debug1: Connection established.`
/// - Output: `MachineAway`, `MachineAway`, `NoSshServer`, `MachineAway`, and `NoAnswer` that
///   names the 30 seconds
#[tokio::test]
async fn silent_machine_and_missing_server_read_apart() {
    sysconf::init_logging();
    for reason in ["Host is down", "Operation timed out"] {
        let line_list = [
            "debug1: Connecting to 192.168.1.250 [192.168.1.250] port 22.".to_owned(),
            format!("ssh: connect to host 192.168.1.250 port 22: {reason}"),
        ];
        let line_list: Vec<&str> = line_list.iter().map(String::as_str).collect();
        let err = read_end("192.168.1.250", 22, &line_list, LoginEnd::ProgramEnded).await;
        tracing::info!(reason, error = %err, "away_end_read");
        assert!(
            matches!(&err, Error::MachineAway { machine, port }
                if machine == "192.168.1.250" && *port == 22),
            "{reason} should read as a machine that may be switched off: {err:?}"
        );
    }
    let refused_line_list = [
        "debug1: Connecting to 192.168.1.20 [192.168.1.20] port 2222.",
        "ssh: connect to host 192.168.1.20 port 2222: Connection refused",
    ];
    let err = read_end(
        "192.168.1.20",
        2222,
        &refused_line_list,
        LoginEnd::ProgramEnded,
    )
    .await;
    tracing::info!(error = %err, "refused_end_read");
    assert!(
        matches!(&err, Error::NoSshServer { machine, port }
            if machine == "192.168.1.20" && *port == 2222),
        "a refused connection should read as no SSH server: {err:?}"
    );
    let waiting_line_list = ["debug1: Connecting to 192.168.1.250 [192.168.1.250] port 22."];
    let err = read_end("192.168.1.250", 22, &waiting_line_list, LoginEnd::OutOfTime).await;
    tracing::info!(error = %err, "time_limit_before_connection_read");
    assert!(
        matches!(&err, Error::MachineAway { machine, .. } if machine == "192.168.1.250"),
        "the time limit before any connection should read as switched off: {err:?}"
    );
    let connected_line_list = [
        "debug1: Connecting to 192.168.1.20 [192.168.1.20] port 22.",
        "debug1: Connection established.",
    ];
    let err = read_end(
        "192.168.1.20",
        22,
        &connected_line_list,
        LoginEnd::OutOfTime,
    )
    .await;
    tracing::info!(error = %err, "time_limit_after_connection_read");
    assert!(
        matches!(&err, Error::NoAnswer { reason, .. } if reason == "no answer within 30 seconds"),
        "a machine that took the connection is on: {err:?}"
    );
}

/// - A login that the server refused names the user that the SSH program tried
///
/// # Example
/// - Input: `Permission denied (publickey,password).` from `192.168.1.20`, for `ann`
/// - Output: `192.168.1.20 did not accept the login of ann`
#[tokio::test]
async fn refused_login_names_the_user() {
    sysconf::init_logging();
    let line_list = [
        "debug1: Connecting to 192.168.1.20 [192.168.1.20] port 22.",
        "debug1: Connection established.",
        "debug1: Remote protocol version 2.0, remote software version OpenSSH_9.6p1",
        "debug1: SSH2_MSG_SERVICE_ACCEPT received",
        "ann@192.168.1.20: Permission denied (publickey,password).",
    ];
    let err = read_end("192.168.1.20", 22, &line_list, LoginEnd::ProgramEnded).await;
    tracing::info!(error = %err, "refused_login_read");
    assert!(
        matches!(&err, Error::LoginRefused { machine, user }
            if machine == "192.168.1.20" && user == "ann"),
        "the refused login should name its user: {err:?}"
    );
    assert_eq!(
        err.to_string(),
        "192.168.1.20 did not accept the login of ann",
        "the message should name the user tried"
    );
}
