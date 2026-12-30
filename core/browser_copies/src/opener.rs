//! opener.rs — hands one file or address to the operating system, which opens it
//! - The program can be replaced, so a test opens nothing on the operator's screen

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::{OsStr, OsString},
    process::Stdio,
    time::Duration,
};

use tokio::process::Command;

use crate::error::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The opener each system ships
const SYSTEM_PROGRAM: &str = if cfg!(target_os = "macos") {
    "/usr/bin/open"
} else {
    "xdg-open"
};

/// Long enough for a failing opener to say so; some keep running as long as the browser does
const WAIT_TIME: Duration = Duration::from_secs(2);

//////////////////////////////////////////////////////////////////////
// OPENER MANAGER
//////////////////////////////////////////////////////////////////////

/// The program that opens a file or an address
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opener {
    program: OsString,
}

impl Opener {
    /// - Uses the opener of this operating system
    ///
    /// # Returns
    /// - the opener
    ///
    /// # Example
    /// - Input: `Opener::system()` on macOS
    /// - Output: an opener that runs `/usr/bin/open`
    pub fn system() -> Self {
        Self::new(SYSTEM_PROGRAM)
    }

    /// - Uses another program, which gets the target as its one argument
    ///
    /// # Arguments
    /// - `program`: a path, or a name found on the search path
    ///
    /// # Returns
    /// - the opener
    ///
    /// # Example
    /// - Input: `Opener::new("true")`
    /// - Output: an opener that opens nothing and reports success
    pub fn new(program: impl Into<OsString>) -> Self {
        Self {
            program: program.into(),
        }
    }

    /// - Starts the program on the target, in a process group of its own
    /// - The target is not checked: pass an absolute path, or an address whose kind is checked
    ///
    /// # Arguments
    /// - `target`: the file or the address
    ///
    /// # Returns
    /// - nothing, once the program ended well or is still running after 2 seconds
    ///
    /// # Errors
    /// - `Error::Start` when the program cannot run
    /// - `Error::Refused` when it ends with a failure within 2 seconds
    ///
    /// # Example
    /// - Input: `/tmp/page.html`
    /// - Output: the browser shows the page, and `Ok(())`
    pub async fn open(&self, target: impl AsRef<OsStr>) -> Result<(), Error> {
        let program = self.program.to_string_lossy().into_owned();
        let start_error = |source| Error::Start {
            program: program.clone(),
            source,
        };
        // A group of its own keeps the browser open when Folio is stopped from a terminal
        let mut child = Command::new(&self.program)
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(start_error)?;
        match tokio::time::timeout(WAIT_TIME, child.wait()).await {
            Ok(waited) => {
                let status = waited.map_err(start_error)?;
                if status.success() {
                    Ok(())
                } else {
                    Err(Error::Refused { program, status })
                }
            }
            // Still running: wait for its end in the background, so no dead process is left
            Err(_) => {
                tokio::spawn(async move { child.wait().await });
                Ok(())
            }
        }
    }
}
