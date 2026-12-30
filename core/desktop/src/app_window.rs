//! app_window.rs — opens a window that shows the window page and can show nothing else

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Context;
use tauri::{
    AppHandle, Manager, Theme, Url, WebviewUrl, WebviewWindowBuilder,
    webview::{Color, NewWindowResponse},
};
use tokio::sync::oneshot;

#[cfg(target_os = "linux")]
use tauri::WebviewWindow;
#[cfg(target_os = "linux")]
use webkit2gtk::WebViewExt;

use bridge::{Bridge, FirstView, WindowSecret};

use crate::viewer_pages::is_viewer_address;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Counts the windows of this run, so no window gets the label of one that is closing
static WINDOW_COUNT: AtomicU32 = AtomicU32::new(0);

/// How far a new window sits from the one with the focus, so the title bar of that one shows
const WINDOW_STEP: f64 = 28.0;

/// The origin of the window page, on macOS and on Linux
const WINDOW_ORIGIN: &str = "tauri://localhost";

/// Width and height of a new window, in px that grow with the screen's scale
const WINDOW_SIZE: (f64, f64) = (1280.0, 800.0);

/// The smallest window of the UI design
const MIN_WINDOW_SIZE: (f64, f64) = (800.0, 560.0);

/// `ink-950` of the UI design; shows until the page has drawn, so no white flashes up, and matches
/// the frame of every screen
const WINDOW_COLOR: Color = Color(0x11, 0x12, 0x16, 0xFF);

/// Every connection of a page to another computer goes to this proxy, where nothing can listen
/// - A content policy alone does not stop a `preconnect` link, which reaches the network without it
const DEAD_PROXY: &str = "socks5://127.0.0.1:0";

/// Takes away the class that sends packets past the content policy and the proxy, before a page runs
const NO_CONNECTION_SCRIPT: &str = "for (const name of [\"RTCPeerConnection\", \
    \"webkitRTCPeerConnection\"]) { delete window[name]; }";

/// Process variable naming a script that a test runs in the window page and in every frame
#[cfg(debug_assertions)]
const TEST_SCRIPT_VAR: &str = "FOLIO_TEST_SCRIPT";

/// Process variable naming a proxy of a test, which sees what the pages would send
#[cfg(debug_assertions)]
const TEST_PROXY_VAR: &str = "FOLIO_TEST_PROXY";

/// Process variable giving the size of a new window to a look check, as `800x560`
#[cfg(debug_assertions)]
const TEST_SIZE_VAR: &str = "FOLIO_TEST_WINDOW_SIZE";

//////////////////////////////////////////////////////////////////////
// OPEN WINDOW FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether a page of this address may load in a window or in one of its frames
///
/// # Arguments
/// - `address`: where the window or a frame wants to go
///
/// # Returns
/// - whether the page ships with Folio
///
/// # Example
/// - Input: `https://example.com/`
/// - Output: `false`
fn ow_may_load(address: &Url) -> bool {
    address.as_str() == WINDOW_ORIGIN
        || address
            .as_str()
            .strip_prefix(WINDOW_ORIGIN)
            .is_some_and(|rest| rest.starts_with('/'))
        || is_viewer_address(address)
}

/// - Reads the script that a test runs in every page, which only a debug build does
///
/// # Returns
/// - the script, or `None` when no test asks for one
///
/// # Errors
/// - names the file that cannot be read
///
/// # Example
/// - Input: `FOLIO_TEST_SCRIPT=/tmp/check.js`
/// - Output: the text of `check.js`
#[cfg(debug_assertions)]
fn ow_read_test_script() -> anyhow::Result<Option<String>> {
    std::env::var_os(TEST_SCRIPT_VAR)
        .map(|path| {
            std::fs::read_to_string(&path)
                .with_context(|| format!("reading the test script {}", path.display()))
        })
        .transpose()
}

/// - Reads the size of a new window that a look check asks for, which only a debug build does
/// - A size under the smallest window of the design takes the smallest
///
/// # Returns
/// - the width and the height, or the size of a new window when no test asks
///
/// # Example
/// - Input: `FOLIO_TEST_WINDOW_SIZE=800x560`
/// - Output: `(800.0, 560.0)`
#[cfg(debug_assertions)]
fn ow_test_size() -> (f64, f64) {
    std::env::var(TEST_SIZE_VAR)
        .ok()
        .and_then(|text| {
            let (width, height) = text.split_once('x')?;
            Some((width.trim().parse().ok()?, height.trim().parse().ok()?))
        })
        .map_or(WINDOW_SIZE, |(width, height): (f64, f64)| {
            (width.max(MIN_WINDOW_SIZE.0), height.max(MIN_WINDOW_SIZE.1))
        })
}

/// - Names the proxy of a window, which only a test in a debug build can replace
///
/// # Returns
/// - the address of the proxy
///
/// # Errors
/// - says that the address from a test cannot be read
///
/// # Example
/// - Input: a release build
/// - Output: `socks5://127.0.0.1:0`
fn ow_find_proxy() -> anyhow::Result<Url> {
    #[cfg(debug_assertions)]
    let address = std::env::var(TEST_PROXY_VAR).unwrap_or_else(|_| DEAD_PROXY.to_owned());
    #[cfg(not(debug_assertions))]
    let address = DEAD_PROXY.to_owned();
    Url::parse(&address).context("reading the address of the proxy")
}

/// - Loads the page of a window again when its process crashes
/// - `main.rs` does the same on macOS, where Tauri itself reports a crash
///
/// # Arguments
/// - `window`: the window
///
/// # Returns
/// - nothing, once the window is watched
///
/// # Errors
/// - the error of Tauri when the window is gone
///
/// # Example
/// - Input: a page that ran out of memory
/// - Output: the page comes back with the texts that the core still holds
#[cfg(target_os = "linux")]
fn ow_reload_on_crash(window: &WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        webview
            .inner()
            .connect_web_process_terminated(|page, reason| {
                tracing::error!(?reason, "page_crashed");
                page.reload();
            });
    })
}

/// - Finds the place of a new window beside the one with the focus
///
/// # Arguments
/// - `app`: the program
///
/// # Returns
/// - the left and top edge in px that grow with the screen's scale, or `None` when no window of
///   Folio has the focus, or the system does not say where it is
///
/// # Example
/// - Input: a window with the focus at `100`, `80`
/// - Output: `Some((128.0, 108.0))`
fn ow_find_place(app: &AppHandle) -> Option<(f64, f64)> {
    let window = app
        .webview_windows()
        .into_values()
        .find(|window| window.is_focused().unwrap_or(false))?;
    let place = window
        .outer_position()
        .ok()?
        .to_logical::<f64>(window.scale_factor().ok()?);
    Some((place.x + WINDOW_STEP, place.y + WINDOW_STEP))
}

/// - Builds a window whose page gets the secret, and brings it to the front
///
/// # Arguments
/// - `app`: the program
/// - `label`: the name of the window
/// - `secret`: the secret of its page
///
/// # Returns
/// - nothing, once the window shows
///
/// # Errors
/// - says why there is no window
///
/// # Example
/// - Input: `window-2` and its secret
/// - Output: a dark window that loads `web/dist/index.html`, drawn over its title bar on macOS
fn ow_build(app: &AppHandle, label: &str, secret: &WindowSecret) -> anyhow::Result<()> {
    // The script runs on each page of the main frame, so it looks where it is first
    let secret_script = format!(
        "if (window.location.origin === \"{WINDOW_ORIGIN}\") {{ {} }}",
        secret.page_script()
    );
    #[cfg(debug_assertions)]
    let window_size = ow_test_size();
    #[cfg(not(debug_assertions))]
    let window_size = WINDOW_SIZE;
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("Folio")
        .inner_size(window_size.0, window_size.1)
        .min_inner_size(MIN_WINDOW_SIZE.0, MIN_WINDOW_SIZE.1)
        .theme(Some(Theme::Dark))
        .background_color(WINDOW_COLOR)
        .incognito(true)
        .proxy_url(ow_find_proxy()?)
        .on_navigation(ow_may_load)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .initialization_script_for_all_frames(NO_CONNECTION_SCRIPT)
        .initialization_script(secret_script);
    // On macOS the frame runs up to the top edge, and the page draws the title strip
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let builder = match ow_find_place(app) {
        Some((left, top)) => builder.position(left, top),
        None => builder.center(),
    };
    #[cfg(debug_assertions)]
    let builder = match ow_read_test_script()? {
        Some(script) => builder.initialization_script_for_all_frames(script),
        None => builder,
    };
    let window = builder.build().context("opening a window")?;
    #[cfg(target_os = "linux")]
    ow_reload_on_crash(&window).context("watching the page of a window")?;
    // A second start comes from another program, which had the focus until now
    if let Err(err) = window.set_focus() {
        tracing::warn!(error = %err, "window_not_in_front");
    }
    Ok(())
}

/// - Opens a window with a label of its own, whose page alone holds the secret for its calls
/// - Runs on the main thread, as every change of a window does on macOS
///
/// # Arguments
/// - `app`: the program
/// - `bridge`: makes the secret, and answers the page
/// - `first_view`: what the window shows first, which only the bridge reads
///
/// # Returns
/// - nothing, once the window shows
///
/// # Errors
/// - says why there is no secret or no window, and then the bridge knows no such window
///
/// # Example
/// - Input: `FirstView::Start`, at the start of the program
/// - Output: the window `window-1` with the first screen
pub(crate) fn open_window(
    app: &AppHandle,
    bridge: &Bridge,
    first_view: FirstView,
) -> anyhow::Result<()> {
    let number = WINDOW_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("window-{number}");
    let secret = bridge
        .add_window(&label, first_view)
        .context("making the secret of a window")?;
    ow_build(app, &label, &secret).inspect_err(|_| bridge.remove_window(&label))
}

//////////////////////////////////////////////////////////////////////
// REQUEST WINDOW FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Opens a window from any thread, and tells who asked once it is there
/// - The one place that handles the error of a later window, since the program goes on without it
///
/// # Arguments
/// - `app`: the program
/// - `bridge`: makes the secret, and answers the page
/// - `first_view`: what the window shows first
/// - `answer`: told once the window is there, and dropped when it is not; `None` when nobody waits
///
/// # Example
/// - Input: `FirstView::Start` from a second start of Folio
/// - Output: one more window, in front of the others
pub(crate) fn request_window(
    app: &AppHandle,
    bridge: &Bridge,
    first_view: FirstView,
    answer: Option<oneshot::Sender<()>>,
) {
    let (window_app, window_bridge) = (app.clone(), bridge.clone());
    let asked = app.run_on_main_thread(move || {
        match open_window(&window_app, &window_bridge, first_view) {
            Ok(()) => {
                // The page that asked may be gone by now
                let _ = answer.map(|answer| answer.send(()));
            }
            Err(err) => tracing::error!(error = format!("{err:#}"), "window_not_opened"),
        }
    });
    if let Err(err) = asked {
        tracing::error!(error = %err, "window_not_opened");
    }
}
