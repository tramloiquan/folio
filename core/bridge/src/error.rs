//! error.rs — why the bridge or a window of it cannot start
//! - A failed call of a window page is a `CallError` instead, which the contract holds

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Why the bridge or a window cannot start
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Settings(#[from] settings::Error),
    #[error(transparent)]
    Documents(#[from] documents::Error),
    #[error(transparent)]
    BrowserCopies(#[from] browser_copies::Error),
    /// The program cannot name itself as the password helper of its logins
    #[error("cannot find the path of the running program")]
    ProgramPath(#[source] std::io::Error),
    /// A window without a secret must not open
    #[error("the operating system gave no random bytes for the secret of a window")]
    NoRandomBytes(#[from] getrandom::Error),
}
