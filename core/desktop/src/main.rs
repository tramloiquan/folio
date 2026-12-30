//! main.rs — starts Folio, runs it until its last window is closed, and ends it
//! - Usage: `folio`, with no option, since every choice is made in the window
//! - The SSH program starts the same file as its password helper, which answers one question
//! - Example: `cargo run -p desktop` in `core/` starts Folio from a checkout

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

mod app_window;
mod closing;
mod first_start;
mod menu_bar;
mod viewer_pages;
mod window_host;

use std::{
    path::PathBuf,
    process::ExitCode,
    time::{Duration, Instant},
};

use anyhow::Context;
use tauri::{App, Manager, RunEvent, WindowEvent, async_runtime, webview::PageLoadEvent};

use bridge::{Bridge, FirstView};

use crate::{
    app_window::{open_window, request_window},
    closing::Closer,
    first_start::claim_first_start,
    menu_bar::{build_menu, pass_menu_event},
    viewer_pages::{VIEWER_SCHEME, answer_viewer},
    window_host::ProgramHost,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The longest wait for a save when the program ends, so a dead disk cannot hold it forever
const SAVE_WAIT: Duration = Duration::from_secs(10);

/// - The longest wait for the Pythons and the SSH programs when the program ends
/// - A Python ends within 3 seconds of its stop, and an SSH program at once
const LOGOUT_WAIT: Duration = Duration::from_secs(5);

/// Process variable that moves Folio's cache folder, so a test never fills the operator's
const CACHE_FOLDER_VAR: &str = "FOLIO_CACHE_DIR";

/// Folder of Folio inside the operating system's cache folder
const CACHE_FOLDER_NAME: &str = "folio";

/// Where the notebook Pythons of this computer write their bytecode, inside Folio's cache folder
const BYTECODE_FOLDER_NAME: &str = "python_bytecode";

/// Process variable naming a program that opens copies and addresses in place of the system's
#[cfg(debug_assertions)]
const TEST_OPENER_VAR: &str = "FOLIO_TEST_OPENER";

/// Process variable naming a folder whose `config` and `known_hosts` take the place of the
/// operator's SSH files
#[cfg(debug_assertions)]
const TEST_SSH_FOLDER_VAR: &str = "FOLIO_TEST_SSH_FOLDER";

/// Process variable naming a system, `macos` or `ubuntu`, whose menu lines the program prints and ends
#[cfg(debug_assertions)]
const TEST_MENU_VAR: &str = "FOLIO_TEST_MENU";

/// Process variable naming a file that gets the menu bar as macOS holds it
#[cfg(all(debug_assertions, target_os = "macos"))]
const TEST_MENU_BAR_VAR: &str = "FOLIO_TEST_MENU_BAR";

//////////////////////////////////////////////////////////////////////
// RUN FOLIO FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Names the folder where the notebook Pythons of this computer write their bytecode
/// - It is a cache: Folio may lose it at any time, and Python fills it again
///
/// # Returns
/// - `folio/python_bytecode` in the cache folder of the system, or in the one of
///   `FOLIO_CACHE_DIR`
///
/// # Errors
/// - an operating system that names no cache folder
///
/// # Example
/// - Input: macOS with the variable unset
/// - Output: `~/Library/Caches/folio/python_bytecode`
fn rf_find_bytecode_folder() -> anyhow::Result<PathBuf> {
    let cache_folder = match std::env::var_os(CACHE_FOLDER_VAR).filter(|value| !value.is_empty()) {
        Some(value) => PathBuf::from(value),
        None => dirs::cache_dir()
            .context("the operating system names no cache folder")?
            .join(CACHE_FOLDER_NAME),
    };
    Ok(cache_folder.join(BYTECODE_FOLDER_NAME))
}

/// - Opens the stores of the operator, the system's opener, and the operator's SSH files
/// - Only a test in a debug build replaces the opener, and then names the copies folder too, so
///   no browser opens and no copy lands among the operator's
/// - Only a test in a debug build replaces the SSH files, so no test reads or writes `~/.ssh`
///
/// # Arguments
/// - `host`: what the bridge asks the program to do with a window
///
/// # Returns
/// - the bridge
///
/// # Errors
/// - a store that cannot open, a test opener without `FOLIO_BROWSER_COPIES_DIR`, or a test SSH
///   folder whose path the SSH program could misread
///
/// # Example
/// - Input: `FOLIO_TEST_OPENER=/tmp/t1/opener.sh` and `FOLIO_BROWSER_COPIES_DIR=/tmp/t1/copies`
/// - Output: a bridge whose Open in Browser runs `opener.sh` with the copy's path
fn rf_open_bridge(host: &ProgramHost) -> anyhow::Result<Bridge> {
    #[cfg_attr(
        not(debug_assertions),
        expect(unused_mut, reason = "only a test build changes them")
    )]
    let mut parts =
        bridge::BridgeParts::open_default(Box::new(host.clone()), rf_find_bytecode_folder()?)?;
    #[cfg(debug_assertions)]
    if let Some(program) = std::env::var_os(TEST_OPENER_VAR) {
        let copies_folder = std::env::var_os(browser_copies::COPIES_FOLDER_VAR)
            .filter(|value| !value.is_empty())
            .context("a test opener needs FOLIO_BROWSER_COPIES_DIR")?;
        let opener = browser_copies::Opener::new(program);
        parts.browser_copies = browser_copies::BrowserCopies::new(
            std::path::Path::new(&copies_folder),
            opener.clone(),
        );
        parts.opener = opener;
    }
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os(TEST_SSH_FOLDER_VAR) {
        let folder = std::path::Path::new(&folder);
        parts.ssh.files =
            ssh_connection::SshFiles::for_test(&folder.join("known_hosts"), &folder.join("config"))
                .context("the test SSH folder needs a plain path")?;
    }
    Ok(Bridge::new(parts))
}

/// - Builds the program: its calls, its menu bar, its viewer pages, and what a close does
///
/// # Arguments
/// - `bridge`: answers the calls of the window pages
/// - `closer`: closes windows through their pages
/// - `start`: when the program started, for the log line of a ready window
///
/// # Returns
/// - the program, with no window yet
///
/// # Errors
/// - the error of Tauri, such as a missing display on Ubuntu
///
/// # Example
/// - Input: a new bridge and its closer
/// - Output: a program that serves `folio-viewer://markdown/`
fn rf_build(bridge: &Bridge, closer: &Closer, start: Instant) -> tauri::Result<App> {
    let menu_bridge = bridge.clone();
    let menu_closer = closer.clone();
    let event_bridge = bridge.clone();
    let event_closer = closer.clone();
    let builder = tauri::Builder::default()
        .invoke_handler(bridge.invoke_handler())
        .register_uri_scheme_protocol(VIEWER_SCHEME, |context, request| {
            answer_viewer(context.app_handle(), &request)
        })
        .menu(build_menu)
        .on_menu_event(move |app, event| {
            pass_menu_event(app, &menu_bridge, &menu_closer, &event);
        })
        .on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                tracing::info!(
                    window = webview.label(),
                    elapsed_ms = start.elapsed().as_millis(),
                    "window_ready"
                );
            }
        })
        .on_window_event(move |window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                // The window closes later, once its page has saved
                api.prevent_close();
                if let Some(window) = window.get_webview_window(window.label()) {
                    event_closer.request_close(&window);
                }
            }
            WindowEvent::Destroyed => {
                event_bridge.remove_window(window.label());
                tracing::info!(window = window.label(), "window_closed");
            }
            _ => {}
        });
    // A page whose process crashed comes back with the texts that the core still holds
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        tracing::error!(window = webview.label(), "page_crashed");
        if let Err(err) = webview.reload() {
            tracing::error!(error = %err, "page_not_reloaded");
        }
    });
    builder.build(tauri::generate_context!())
}

/// - Runs Folio until its last window is closed
/// - A second start only opens a window in the first one, and ends
/// - The first start closes the logins that a killed Folio left open, and Folio ends only after
///   its saves and its SSH programs
///
/// # Arguments
/// - `start`: when the program started
///
/// # Returns
/// - nothing, once Folio has ended
///
/// # Errors
/// - says which part of the start failed, and why
///
/// # Example
/// - Input: a computer on which Folio runs already
/// - Output: that Folio opens a window, and this start ends
fn run_folio(start: Instant) -> anyhow::Result<()> {
    let data_folder = documents::data_folder()?;
    if let Some(first_start) = claim_first_start(&data_folder)? {
        let host = ProgramHost::default();
        let bridge = rf_open_bridge(&host).context("opening the stores")?;
        let closer = Closer::new(bridge.clone());
        // AppKit reads these while the program is built
        #[cfg(target_os = "macos")]
        menu_bar::keep_system_lines_out();
        let app = rf_build(&bridge, &closer, start).context("building the program")?;
        // The build gave AppKit the menu bar, on this thread
        #[cfg(target_os = "macos")]
        menu_bar::hide_key_menu();
        host.connect(app.handle(), &bridge);
        #[cfg(all(debug_assertions, target_os = "macos"))]
        if let Some(path) = std::env::var_os(TEST_MENU_BAR_VAR) {
            menu_bar::record_menu_bar(app.handle(), PathBuf::from(path));
        }
        open_window(app.handle(), &bridge, FirstView::Start)?;
        closer
            .close_on_signal(app.handle())
            .context("listening for signals")?;
        let (woken_app, woken_bridge) = (app.handle().clone(), bridge.clone());
        first_start.on_second_start(move || {
            request_window(&woken_app, &woken_bridge, FirstView::Start, None);
        });
        let copies_bridge = bridge.clone();
        async_runtime::spawn(async move { copies_bridge.delete_old_copies().await });
        async_runtime::spawn(async {
            let closed_count = ssh_connection::close_leftover_logins().await;
            tracing::info!(closed_count, "leftover_logins_closed");
        });
        app.run_return(move |_, event| {
            // Also reached when macOS ends the program from the Dock
            if let RunEvent::Exit = event {
                let wait = async { tokio::time::timeout(SAVE_WAIT, bridge.wait_for_saves()).await };
                if async_runtime::block_on(wait).is_err() {
                    tracing::error!("ended_during_a_save");
                }
                let logout =
                    async { tokio::time::timeout(LOGOUT_WAIT, bridge.close_connections()).await };
                if async_runtime::block_on(logout).is_err() {
                    tracing::error!("ended_before_logout");
                }
            }
        });
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////
// ENTRYPOINT
//////////////////////////////////////////////////////////////////////

/// - Answers the SSH program when it started this file as its password helper, and ends
/// - Otherwise starts the log, runs Folio, and turns the outcome into an exit code
///
/// # Returns
/// - the exit code of the helper, or success, or failure when Folio could not start
///
/// # Example
/// - Input: `folio`
/// - Output: a window, and exit code 0 once it is closed
fn main() -> ExitCode {
    let start = Instant::now();
    #[cfg(debug_assertions)]
    if let Ok(system) = std::env::var(TEST_MENU_VAR) {
        let text = menu_bar::menu_text(system == "macos");
        return if std::io::Write::write_all(&mut std::io::stdout(), text.as_bytes()).is_ok() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    // The helper writes no log line, since the SSH program reads its output as the answer
    ssh_connection::run_password_helper().unwrap_or_else(|| {
        sysconf::init_logging();
        match run_folio(start) {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                tracing::error!(error = format!("{err:#}"), "start_failed");
                ExitCode::FAILURE
            }
        }
    })
}
