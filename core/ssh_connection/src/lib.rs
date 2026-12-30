//! ssh_connection — logs in to a server and runs sessions on it

mod command_stream;
mod error;
mod host_address;
mod host_list;
mod login_question;
mod login_report;
mod password_helper;
mod route;
mod runtime_folder;
mod secret;
mod server_command;
mod session;
mod ssh_connection;
mod ssh_files;
mod ssh_process;

pub use command_stream::CommandStream;
pub use error::Error;
pub use host_address::HostAddress;
pub use host_list::list_hosts;
pub use login_question::{Asker, HostKeyQuestion, SecretQuestion};
pub use login_report::{
    HostKeyChange, LoginEnd, LoginProgress, LoginStep, RecordedKey, read_login_end,
};
pub use password_helper::{HELPER_VARIABLE_LIST, run_password_helper};
pub use runtime_folder::close_leftover_logins;
pub use secret::Secret;
pub use server_command::ServerCommand;
pub use session::{CommandOutput, FileTransfer, ShellStart, TransferSession, TransferStream};
pub use ssh_connection::{
    ConnectionState, ConnectionWatch, Login, LoginEvent, REQUEST_TIME_LIMIT, SshConnection,
    SshOptions,
};
pub use ssh_files::SshFiles;
