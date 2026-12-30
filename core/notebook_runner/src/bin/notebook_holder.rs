//! notebook_holder.rs — holds a running Python, so a test can kill its holder
//! - Stands in for a Folio that crashes; no package holds this program
//! - Writes the process number of the kernel, the one of its parent, and the private folder to the
//!   report file, and then waits to be killed
//!
//! Usage: `notebook_holder <opened folder> <notebook path> <bytecode folder> <report file>`
//! Example: `notebook_holder /tmp/project notebooks/a.ipynb /tmp/pycache /tmp/report.txt`

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{path::PathBuf, process::ExitCode};

use notebook_runner::{Error, KernelEvent, NotebookPlace, NotebookRunner};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Prints the two process numbers and the private folder, one per line
const REPORT_CODE: &str = "import os\nprint(os.getpid(), os.getppid(), \
                           os.path.dirname(os.environ['IPYTHONDIR']), sep='\\n')";

//////////////////////////////////////////////////////////////////////
// HOLD PYTHON FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts the nearest environment, writes the report, and then waits for ever
///
/// # Arguments
/// - `argument_list`: the four arguments of the program
///
/// # Returns
/// - only when the Python ended by itself, or could not start
///
/// # Errors
/// - the errors of a search and a start
///
/// # Example
/// - Input: a project with an environment
/// - Output: a report file with three lines, and a program that waits
async fn hold_python(argument_list: &[String]) -> Result<(), Error> {
    let [root_path, notebook_path, bytecode_folder, report_file] = argument_list else {
        return Err(Error::BadPath {
            notebook_path: String::new(),
        });
    };
    let place = NotebookPlace {
        root_path: root_path.clone(),
        notebook_path: notebook_path.clone(),
        connection: None,
    };
    let runner = NotebookRunner::new(PathBuf::from(bytecode_folder));
    let search = runner.search_environments(&place).await?;
    let folder = search
        .environment_list
        .first()
        .map_or("", |environment| environment.folder.as_str());
    let (kernel, mut output) = runner.start_kernel(place, &search, folder).await?;
    kernel.run("report", REPORT_CODE).await?;
    while let Some(event) = output.next_event().await {
        if let KernelEvent::Output { output, .. } = event {
            let text = output["text"].as_str().unwrap_or_default();
            tokio::fs::write(report_file, text)
                .await
                .map_err(|source| Error::Io {
                    action: "write the report",
                    source,
                })?;
        }
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////
// ENTRYPOINT
//////////////////////////////////////////////////////////////////////

/// - Reads the arguments and holds the Python on a runtime of this one thread
///
/// # Returns
/// - a failure when the Python did not start or ended, since a test kills a holder that works
///
/// # Example
/// - Input: the example of the file comment
/// - Output: a program that runs until it is killed
fn main() -> ExitCode {
    let argument_list: Vec<String> = std::env::args().skip(1).collect();
    let held = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map(|runtime| runtime.block_on(hold_python(&argument_list)));
    if let Ok(Err(err)) = held {
        tracing::error!(error = %err, "holder_failed");
    }
    ExitCode::FAILURE
}
