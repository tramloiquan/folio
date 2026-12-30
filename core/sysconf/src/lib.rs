//! sysconf — component-wide config and logger
//! - Reads the credential file `sysconf/.env` into `CONF` on first use
//! - Installs the one tracing subscriber that every crate of the component logs through

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeMap,
    io::IsTerminal,
    path::{Path, PathBuf},
    sync::{LazyLock, Once},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Credential file, relative to this crate's folder; it holds only the values of the test servers
const ENV_FILE: &str = ".env";

/// Process variable naming another credential file, for a binary run away from its checkout
const ENV_FILE_VAR: &str = "SYSCONF_ENV_FILE";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A config key the code needs is missing or empty
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("config key {0} is missing or empty; fill it in sysconf/.env")]
    MissingKey(String),
}

//////////////////////////////////////////////////////////////////////
// GLOBAL CONF AND LOGGER
//////////////////////////////////////////////////////////////////////

/// Every key of the credential file, plus `glb_prj_root_path`, read once on first use
pub static CONF: LazyLock<BTreeMap<String, String>> = LazyLock::new(|| {
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let env_path =
        std::env::var_os(ENV_FILE_VAR).map_or_else(|| crate_dir.join(ENV_FILE), PathBuf::from);
    let mut conf = BTreeMap::from([(
        "glb_prj_root_path".to_owned(),
        crate_dir
            .parent()
            .unwrap_or(crate_dir)
            .display()
            .to_string(),
    )]);
    match dotenvy::from_path_iter(&env_path) {
        Ok(line_iter) => conf.extend(line_iter.filter_map(|line| {
            line.inspect_err(|err| tracing::error!(error = %err, "env_line_unreadable"))
                .ok()
        })),
        Err(err) => tracing::warn!(
            path = %env_path.display(),
            error = %err,
            hint = "copy sysconf/.env.example to sysconf/.env",
            "env_file_missing"
        ),
    }
    conf
});

/// - Gives the value of one config key, for code that cannot run without it
/// - An empty value counts as missing, since every key line of `.env.example` starts empty
///
/// # Arguments
/// - `key`: the key name, as written in `.env`
///
/// # Returns
/// - the value, borrowed from `CONF` for the whole run
///
/// # Errors
/// - `Error::MissingKey` when the key is absent or its value is empty
///
/// # Example
/// - Input: `conf("FOLIO_TEST_SSH_PORT")` with `FOLIO_TEST_SSH_PORT=2222` in `.env`
/// - Output: `Ok("2222")`
pub fn conf(key: &str) -> Result<&'static str, Error> {
    CONF.get(key)
        .map(String::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| Error::MissingKey(key.to_owned()))
}

/// - Installs the tracing subscriber: INFO and above, to standard error, with the source file and line
/// - Safe to call many times; only the first call installs it, so every test can call it
///
/// # Example
/// - Input: `init_logging()` at the top of `main`
/// - Output: later events print as `2026-01-05T10:00:00.000000Z  INFO documents/src/save.rs:41: file_saved byte_count=2048`
pub fn init_logging() {
    static LOGGER_INIT: Once = Once::new();
    LOGGER_INIT.call_once(|| {
        tracing_subscriber::fmt()
            .with_writer(std::io::stderr)
            .with_ansi(std::io::stderr().is_terminal())
            .with_max_level(tracing::Level::INFO)
            .with_file(true)
            .with_line_number(true)
            .with_target(false)
            .init();
    });
}
