//! bridge — checks every call from the window and passes it on

mod bridge;
mod call_error;
mod contract;
mod error;
mod file_requests;
mod login;
mod notebook;
mod packet;
mod pdf_load;
mod requests;
mod settings_requests;
mod streams;
mod terminal;
mod text_search;
mod typescript;
mod web_address;
mod window;

pub use bridge::{Bridge, BridgeParts, LocalShell, WindowHost};
pub use contract::{ConnectionState, MenuCommand, Notice, RecentFolder};
pub use error::Error;
pub use typescript::contract_typescript;
pub use window::{FirstView, WindowSecret};
