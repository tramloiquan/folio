//! shells — runs the shell of the terminal, on this computer or on the server

mod error;
mod local_shell;
mod remote_shell;
mod screen_size;
mod shell;
mod shell_event;
mod shell_launch;

pub use error::Error;
pub use local_shell::{open_local_program, open_local_shell};
pub use remote_shell::open_remote_shell;
pub use screen_size::{MAX_COLUMN_COUNT, MAX_ROW_COUNT, ScreenSize};
pub use shell::{
    MAX_KEY_BYTE_COUNT, MAX_WAITING_CHUNK_COUNT, OUTPUT_CHUNK_BYTE_COUNT, Shell, ShellOutput,
};
pub use shell_event::{ShellEnd, ShellEvent, ShellMachine};
