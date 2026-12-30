//! write_contract.rs — writes the contract into the front end
//!
//! Usage: cargo run -p bridge --example write_contract
//!
//! Example: the command above, in `core/`, writes `web/src/bridge_client/contract.ts`

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{fs, io, path::Path};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The generated file, from the folder of this crate
const CONTRACT_FILE: &str = "../../web/src/bridge_client/contract.ts";

//////////////////////////////////////////////////////////////////////
// ENTRYPOINT
//////////////////////////////////////////////////////////////////////

/// - Writes the file, over the one that is there
///
/// # Errors
/// - the error of the operating system when the file cannot be written
///
/// # Example
/// - Input: a contract with a new request
/// - Output: `contract.ts` holds that request
fn main() -> io::Result<()> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(CONTRACT_FILE);
    fs::write(path, bridge::contract_typescript())
}
