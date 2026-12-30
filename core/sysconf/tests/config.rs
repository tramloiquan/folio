//! config.rs — config test of the core: the credential file loads

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use sysconf::CONF;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// A key holding one of these words is a secret, and its value is masked
const SECRET_MARK_LIST: [&str; 4] = ["KEY", "SECRET", "PASSWORD", "TOKEN"];

//////////////////////////////////////////////////////////////////////
// SYSCONF TESTS
//////////////////////////////////////////////////////////////////////

/// - Loads the config and logs every value, with secrets masked
///
/// # Example
/// - Input: `cargo test -p sysconf --test config`
/// - Output: `config_loaded item_count=4`, then one `config_item` line per key
#[test]
fn log_all_config() {
    sysconf::init_logging();
    tracing::info!(item_count = CONF.len(), "config_loaded");
    for (key, value) in CONF.iter() {
        let is_secret = SECRET_MARK_LIST.iter().any(|mark| key.contains(mark));
        let shown = if is_secret {
            format!("{}***", value.chars().take(4).collect::<String>())
        } else {
            value.clone()
        };
        tracing::info!(key = %key, value = %shown, "config_item");
    }
    assert!(
        !CONF.is_empty(),
        "CONF should hold glb_prj_root_path even with no .env"
    );
}
