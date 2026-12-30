//! error.rs — the one error type of the folder_source crate
//! - Each variant is a case a caller treats differently, and names the path it failed on

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{fmt::Display, io::ErrorKind};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why the open folder could not do what was asked
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The text is no path inside a folder, or the name is not UTF-8
    #[error("{path:?} is not a usable path")]
    BadPath { path: String },
    /// A link in a file or on the disk leads out of the folder
    #[error("{path} leads outside the open folder")]
    OutsideFolder { path: String },
    #[error("{path} does not exist")]
    NotFound { path: String },
    /// The operating system refused, or the disk is read-only
    #[error("no permission to {action} {path}")]
    NoPermission { action: &'static str, path: String },
    #[error("{path} is not a folder")]
    NotAFolder { path: String },
    /// A folder, a pipe, or a device where a file is needed
    #[error("{path} is not a file")]
    NotAFile { path: String },
    #[error("{path} is not an image Folio can show")]
    NotAnImage { path: String },
    #[error("{path} is larger than the limit of {max_byte_count} bytes")]
    TooLarge {
        path: String,
        byte_count: u64,
        max_byte_count: u64,
    },
    /// The file no longer has the stamp the write expected, so nothing was written
    #[error("{path} was changed by another program")]
    Changed { path: String },
    /// A new name, a rename, or a move would land on something that is already there
    #[error("{path} already exists")]
    AlreadyExists { path: String },
    /// A folder moved into itself or into a folder below it
    #[error("{path} cannot be moved into itself")]
    IntoItself { path: String },
    /// The system trash cannot take the item, which then stays where it was
    #[error("cannot move {path} to the system trash")]
    Trash {
        path: String,
        #[source]
        source: trash::Error,
    },
    #[error("cannot watch the folder {path} for changes")]
    Watch {
        path: String,
        #[source]
        source: notify::Error,
    },
    /// Any other failure, such as a full disk
    #[error("cannot {action} {path}")]
    Io {
        action: &'static str,
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("the file work was stopped before it ended")]
    Stopped(#[from] tokio::task::JoinError),
    /// No login is open; whether the last request was carried out is unknown
    #[error("the connection to {host} is lost")]
    ConnectionLost { host: String },
    /// The connection stands, but the server does not do what a remote folder needs
    #[error("{host} did not {action}")]
    ServerRefused { host: String, action: &'static str },
    /// A search pattern that cannot be used, such as an unfinished one
    #[error("the search pattern cannot be used: {reason}")]
    BadPattern { reason: String },
}

impl Error {
    /// - Sorts an operating system error into the variant a caller can act on
    ///
    /// # Arguments
    /// - `action`: the verb of the message, such as `read`
    /// - `path`: the path as the message shows it
    /// - `source`: what the operating system reported
    ///
    /// # Returns
    /// - the matching variant, or `Error::Io` with the cause inside
    ///
    /// # Example
    /// - Input: `read`, `a.txt`, and "No such file or directory"
    /// - Output: `Error::NotFound { path: "a.txt" }`
    pub(crate) fn from_io(
        action: &'static str,
        path: impl Display,
        source: std::io::Error,
    ) -> Self {
        let path = path.to_string();
        match source.kind() {
            ErrorKind::NotFound => Self::NotFound { path },
            ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => {
                Self::NoPermission { action, path }
            }
            ErrorKind::AlreadyExists => Self::AlreadyExists { path },
            ErrorKind::NotADirectory => Self::NotAFolder { path },
            ErrorKind::IsADirectory => Self::NotAFile { path },
            _ => Self::Io {
                action,
                path,
                source,
            },
        }
    }

    /// - Sorts an error of the SSH connection into the variant a caller can act on
    /// - Leaves out the words of the server, since it could repeat a password in them
    ///
    /// # Arguments
    /// - `refused_action`: what the server did not do, if it refused a session
    /// - `source`: the error of the connection
    ///
    /// # Returns
    /// - `Error::ConnectionLost` without a login, `Error::ServerRefused` when the server refused,
    ///   and otherwise `Error::Io`
    ///
    /// # Example
    /// - Input: `ssh_connection::Error::SessionRefused` with a message of the server
    /// - Output: `Error::ServerRefused` with the host alone
    pub(crate) fn from_connection(
        refused_action: &'static str,
        source: ssh_connection::Error,
    ) -> Self {
        let failed = |source| Self::Io {
            action: "ask the server for",
            path: "the open folder".to_owned(),
            source,
        };
        match source {
            ssh_connection::Error::ConnectionLost { host }
            | ssh_connection::Error::NotConnected { host } => Self::ConnectionLost { host },
            ssh_connection::Error::SessionRefused { host, .. }
            | ssh_connection::Error::CommandRefused { host, .. } => Self::ServerRefused {
                host,
                action: refused_action,
            },
            ssh_connection::Error::Io { source, .. } => failed(source),
            // a path that no server could hold
            ssh_connection::Error::BadCommand { reason } => failed(std::io::Error::other(reason)),
            _ => failed(std::io::Error::other("the connection failed")),
        }
    }
}
