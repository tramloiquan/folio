//! window_host.rs — what the bridge asks the program to do with its windows

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock},
};

use rfd::AsyncFileDialog;
use tauri::{AppHandle, Manager, WebviewWindow, async_runtime};
use tokio::sync::oneshot;

use bridge::{Bridge, FirstView, WindowHost};

use crate::app_window::request_window;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The program as the bridge sees it; the bridge exists before the program is built
#[derive(Clone, Default)]
pub(crate) struct ProgramHost {
    program: Arc<OnceLock<(AppHandle, Bridge)>>,
}

impl ProgramHost {
    /// - Hands over the program and its bridge, once it is built and before its first window opens
    ///
    /// # Arguments
    /// - `app`: the program
    /// - `bridge`: the bridge that this host serves, which each new window needs
    ///
    /// # Example
    /// - Input: the built program
    /// - Output: the bridge can show a dialog and open a window
    pub(crate) fn connect(&self, app: &AppHandle, bridge: &Bridge) {
        self.program.get_or_init(|| (app.clone(), bridge.clone()));
    }

    /// - Finds a window by its label
    ///
    /// # Arguments
    /// - `window_label`: the label
    ///
    /// # Returns
    /// - the window, or `None` when it is closed
    ///
    /// # Example
    /// - Input: `window-1`
    /// - Output: the first window
    fn window(&self, window_label: &str) -> Option<WebviewWindow> {
        self.program.get()?.0.get_webview_window(window_label)
    }
}

impl WindowHost for ProgramHost {
    /// - Shows the folder dialog of the system over a window
    ///
    /// # Arguments
    /// - `window_label`: the window
    /// - `answer`: takes the picked folder; it is dropped when the window is gone, which cancels
    ///
    /// # Example
    /// - Input: `window-1`
    /// - Output: the dialog shows, and `answer` gets `/srv/site` later
    fn pick_folder(&self, window_label: &str, answer: oneshot::Sender<Option<PathBuf>>) {
        if let Some(window) = self.window(window_label) {
            let parent = window.clone();
            // macOS makes a dialog on the main thread only
            let shown = window.run_on_main_thread(move || {
                let choice = AsyncFileDialog::new().set_parent(&parent).pick_folder();
                async_runtime::spawn(async move {
                    let folder = choice.await.map(|folder| folder.path().to_owned());
                    // The page that asked may be gone by now
                    let _ = answer.send(folder);
                });
            });
            if let Err(err) = shown {
                tracing::error!(error = %err, "folder_dialog_not_shown");
            }
        }
    }

    /// - Opens a new window, and tells the bridge once it is there
    ///
    /// # Arguments
    /// - `first_view`: what the window shows first
    /// - `answer`: told once the window is there; it is dropped when none could be opened
    ///
    /// # Example
    /// - Input: `FirstView::Connect`
    /// - Output: a second window with the steps to a server
    fn open_window(&self, first_view: FirstView, answer: oneshot::Sender<()>) {
        if let Some((app, bridge)) = self.program.get() {
            request_window(app, bridge, first_view, Some(answer));
        }
    }

    /// - Shows a title on a window
    ///
    /// # Arguments
    /// - `window_label`: the window
    /// - `title`: plain text
    ///
    /// # Example
    /// - Input: `window-1` and `site — Folio`
    /// - Output: the window list of the system names the folder
    fn set_title(&self, window_label: &str, title: &str) {
        if let Some(window) = self.window(window_label)
            && let Err(err) = window.set_title(title)
        {
            tracing::warn!(error = %err, "title_not_shown");
        }
    }

    /// - Closes a window without asking its page again
    ///
    /// # Arguments
    /// - `window_label`: the window
    ///
    /// # Example
    /// - Input: `window-1`
    /// - Output: the window is gone, and Folio ends with its last window
    fn close_window(&self, window_label: &str) {
        if let Some(window) = self.window(window_label)
            && let Err(err) = window.destroy()
        {
            tracing::error!(error = %err, "window_not_closed");
        }
    }
}
