//! build.rs — stops a build that has no web pages to carry, then prepares the build of Tauri

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::path::Path;

use anyhow::ensure;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The window page, which `pnpm run build` writes; the folder is the one `tauri.conf.json` names
const WINDOW_PAGE: &str = "../../web/dist/index.html";

//////////////////////////////////////////////////////////////////////
// ENTRYPOINT
//////////////////////////////////////////////////////////////////////

/// - Checks that the web pages are built, then lets Tauri read its settings file
///
/// # Returns
/// - nothing, once the build may go on
///
/// # Errors
/// - names the command to run when there is no window page
/// - the error of Tauri when `tauri.conf.json` is wrong
///
/// # Example
/// - Input: a fresh checkout with no `web/dist`
/// - Output: the build stops and names `pnpm run build`
fn main() -> anyhow::Result<()> {
    ensure!(
        Path::new(WINDOW_PAGE).is_file(),
        "web/dist holds no window page; run `pnpm install --frozen-lockfile && pnpm run build` in web/ first"
    );
    tauri_build::try_build(tauri_build::Attributes::new())
}
