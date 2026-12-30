//! smoke_typescript.rs — compares the front end's types with the contract

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{fs, path::Path};

use bridge::contract_typescript;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The generated file, from the folder of this crate
const CONTRACT_FILE: &str = "../../web/src/bridge_client/contract.ts";

//////////////////////////////////////////////////////////////////////
// BRIDGE TESTS
//////////////////////////////////////////////////////////////////////

/// - Fails when the contract changed and the front end's file was not made again
///
/// # Example
/// - Input: the committed `contract.ts`
/// - Output: logs `contract_compared is_current=true`
#[test]
fn front_end_types_are_up_to_date() {
    sysconf::init_logging();
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(CONTRACT_FILE);
    let written = fs::read_to_string(&path).expect("the generated file should be there");
    let is_current = written == contract_typescript();
    tracing::info!(is_current, "contract_compared");
    assert!(
        is_current,
        "contract.ts is out of date; run in core/: cargo run -p bridge --example write_contract"
    );
}
