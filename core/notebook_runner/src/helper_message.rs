//! helper_message.rs — the JSON lines between the core and the kernel helper
//! - `op` names a command of the core, and `ev` an event of the helper

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use serde::{Deserialize, Serialize};

use crate::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - A longer line ends the Python as a failed helper
/// - The helper splits printed text and replaces a picture that is too large, far below this
pub(crate) const MAX_MESSAGE_BYTE_COUNT: usize = 64 * 1024 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One line from the core to the helper
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum HelperCommand {
    Run { id: String, code: String },
    Interrupt,
    Restart,
    Stop,
    Ping,
}

/// How a run ended
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Ok,
    Error,
    /// The cell waited its turn and was taken off by Stop or by an error before it
    Aborted,
}

/// One line from the helper, which arrives from a program outside Folio
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "ev", rename_all = "snake_case")]
pub(crate) enum HelperEvent {
    Ready {
        python: String,
    },
    Started {
        id: String,
        count: u32,
    },
    Output {
        id: String,
        output: serde_json::Value,
    },
    Cleared {
        id: String,
    },
    Busy,
    Idle,
    Done {
        id: String,
        count: Option<u32>,
        status: RunStatus,
    },
    Restarted,
    Died,
    QuietStop,
}

//////////////////////////////////////////////////////////////////////
// ENCODE COMMAND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes one command as one line, with its line break
///
/// # Arguments
/// - `command`: the command
///
/// # Returns
/// - the line; line breaks inside the code are escaped, so it stays one line
///
/// # Example
/// - Input: `HelperCommand::Ping`
/// - Output: `{"op":"ping"}` and a line break
pub(crate) fn encode_command(command: &HelperCommand) -> Vec<u8> {
    let mut line = serde_json::to_vec(command).expect("a command of texts is always valid JSON");
    line.push(b'\n');
    line
}

//////////////////////////////////////////////////////////////////////
// DECODE EVENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads one line of the helper
///
/// # Arguments
/// - `line`: the line, with or without its line break
///
/// # Returns
/// - the event
///
/// # Errors
/// - `Error::BadMessage` for a line that is no event, or an output with no `output_type`
///
/// # Example
/// - Input: `{"ev":"started","id":"a1","count":3}`
/// - Output: `HelperEvent::Started` of the cell `a1` with run number 3
pub(crate) fn decode_event(line: &[u8]) -> Result<HelperEvent, Error> {
    let event: HelperEvent = serde_json::from_slice(line).map_err(|_| Error::BadMessage)?;
    match &event {
        HelperEvent::Output { output, .. }
            if !output
                .get("output_type")
                .is_some_and(serde_json::Value::is_string) =>
        {
            Err(Error::BadMessage)
        }
        _ => Ok(event),
    }
}
