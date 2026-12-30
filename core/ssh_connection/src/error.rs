//! error.rs — the one error type of the ssh_connection crate
//! - Each variant is a case a caller treats differently, and names the machine it failed on
//! - No message ever holds a password or a passphrase

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use crate::HostKeyChange;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why a login or a session could not do what was asked
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The text is no address, or could pass as an option of the SSH program
    #[error("{address:?} is not the address of a server")]
    BadAddress { address: String },
    /// The SSH program cannot use the operator's settings
    #[error("the SSH settings cannot be used: {message}")]
    BadSettings { message: String },
    #[error("no address was found for {machine}")]
    HostNotFound { machine: String },
    /// - On macOS, a machine of the local network was out of reach at once
    /// - macOS answers so when its Local Network permission does not cover Folio
    #[error(
        "{machine} could not be reached on port {port}: macOS may have kept Folio off the local \
         network; allow it in System Settings, Privacy & Security, Local Network, Folio"
    )]
    LocalNetworkBlocked { machine: String, port: u16 },
    /// The machine sent nothing back, so it may be switched off or not on this network
    #[error(
        "{machine} did not answer on port {port}: it may be switched off or not on this network"
    )]
    MachineAway { machine: String, port: u16 },
    /// The machine is on, but nothing takes a connection on that port
    #[error("{machine} is on, but runs no SSH server on port {port}")]
    NoSshServer { machine: String, port: u16 },
    /// Any other way a machine was out of reach, in the words of the SSH program or a jump host
    #[error("{machine} did not answer on port {port}: {reason}")]
    NoAnswer {
        machine: String,
        port: u16,
        reason: String,
    },
    /// The host key is not the recorded one; no call goes on from here
    #[error("the host key of {} is not the recorded one", .0.machine)]
    HostKeyChanged(Box<HostKeyChange>),
    /// The machine accepted no way to log in as `user`, the user that the SSH program tried
    #[error("{machine} did not accept the login of {user}")]
    LoginRefused { machine: String, user: String },
    /// - Any other end of a login, in the words of the SSH program
    /// - A server can write into them, so they are shown as plain text and never logged
    #[error("the login to {machine} failed: {message}")]
    LoginFailed { machine: String, message: String },
    /// The caller dropped the login or closed the connection
    #[error("the login was cancelled")]
    LoginCancelled,
    /// The SSH program reads one line of limited length, so this text would arrive cut
    #[error("a password cannot hold a line break or be longer than {max_byte_count} bytes")]
    BadSecret { max_byte_count: usize },
    #[error("a login to {host} is already open or under way")]
    AlreadyConnected { host: String },
    /// No login was made yet, or the connection was closed on purpose
    #[error("there is no connection to {host}")]
    NotConnected { host: String },
    #[error("the connection to {host} is lost")]
    ConnectionLost { host: String },
    /// The connection stands, but the server allows no further session
    #[error("{host} refused a session: {message}")]
    SessionRefused { host: String, message: String },
    /// The window already runs `limit` commands of `open_input_command` on this server
    #[error("{host} already runs {limit} sessions of this kind")]
    TooManySessions { host: String, limit: usize },
    /// The account cannot run commands, so nothing was read
    #[error("{host} did not run the command: {message}")]
    CommandRefused { host: String, message: String },
    /// An argument holds a zero byte, or the command is longer than a Linux server takes
    #[error("the command cannot be sent: {reason}")]
    BadCommand { reason: &'static str },
    #[error("cannot {action}")]
    Io {
        action: &'static str,
        #[source]
        source: std::io::Error,
    },
}

impl Error {
    /// - Gives a function that wraps an operating system error, for `map_err`
    ///
    /// # Arguments
    /// - `action`: what failed, as the message says it
    ///
    /// # Returns
    /// - a function that turns the cause into `Error::Io`
    ///
    /// # Example
    /// - Input: `Error::io("start the SSH program")` on "No such file or directory"
    /// - Output: an error that prints `cannot start the SSH program`
    pub(crate) fn io(action: &'static str) -> impl FnOnce(std::io::Error) -> Self {
        move |source| Self::Io { action, source }
    }
}
