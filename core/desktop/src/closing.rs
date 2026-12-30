//! closing.rs — holds a closing window open until its edits are saved or given up
//! - The page saves and closes the window itself, so nothing closes over an edit
//! - Only the operator closes a window whose page hangs

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeSet,
    io,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

#[cfg(target_os = "macos")]
use rfd::AsyncMessageDialog as QuestionDialog;
#[cfg(target_os = "linux")]
use rfd::MessageDialog as QuestionDialog;
use rfd::{MessageButtons, MessageDialogResult, MessageLevel};
use tauri::{AppHandle, Manager, WebviewWindow, async_runtime};
use tokio::{
    signal::unix::{SignalKind, signal},
    sync::oneshot,
};

use bridge::{Bridge, Notice};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// A page that runs answers in milliseconds, and one that draws a long file within this time
const PAGE_ANSWER_WAIT: Duration = Duration::from_secs(5);

/// Leaves the window open, and is the answer of the `Return` key
const WAIT_LABEL: &str = "Keep waiting";

/// The words of the UI design for the same choice
const CLOSE_LABEL: &str = "Close and lose the edits";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Closes windows through their pages; a clone is cheap and means the same closer
#[derive(Clone)]
pub(crate) struct Closer {
    bridge: Bridge,
    /// The windows whose page is being checked, so a second click asks nothing twice
    checked_set: Arc<Mutex<BTreeSet<String>>>,
}

impl Closer {
    /// - Makes the closer of the program
    ///
    /// # Arguments
    /// - `bridge`: passes the wish to close on to a page
    ///
    /// # Returns
    /// - the closer
    ///
    /// # Example
    /// - Input: the bridge of the program
    /// - Output: a closer that checks no window yet
    pub(crate) fn new(bridge: Bridge) -> Self {
        Self {
            bridge,
            checked_set: Arc::default(),
        }
    }

    /// - Asks the page of a window to save its edits and close the window
    /// - Closes the window at once when no page listens, since such a page holds no edit
    ///
    /// # Arguments
    /// - `window`: the window
    ///
    /// # Example
    /// - Input: a window with an edit that is not saved yet
    /// - Output: the page saves it, and the window is gone a moment later
    pub(crate) fn request_close(&self, window: &WebviewWindow) {
        let label = window.label().to_owned();
        if !self.bridge.send_notice(&label, &Notice::CloseRequested) {
            if let Err(err) = window.destroy() {
                tracing::error!(error = %err, "window_not_closed");
            }
        } else if self.lock_checked().insert(label.clone()) {
            let closer = self.clone();
            let window = window.clone();
            async_runtime::spawn(async move {
                check_page(&window).await;
                closer.lock_checked().remove(&label);
            });
        }
    }

    /// - Asks every window to close, after which the program ends by itself
    ///
    /// # Arguments
    /// - `app`: the program
    ///
    /// # Example
    /// - Input: Quit in the menu
    /// - Output: each page saves its edits, and Folio ends
    pub(crate) fn request_close_all(&self, app: &AppHandle) {
        app.webview_windows()
            .values()
            .for_each(|window| self.request_close(window));
    }

    /// - Treats the signals that end a program as a wish to close every window
    /// - Ubuntu sends one at the end of a session, and a terminal when it closes
    ///
    /// # Arguments
    /// - `app`: the program
    ///
    /// # Returns
    /// - nothing, once Folio listens
    ///
    /// # Errors
    /// - the error of the operating system when it takes no listener
    ///
    /// # Example
    /// - Input: `kill` with the number of the process
    /// - Output: the edits are saved before Folio ends
    pub(crate) fn close_on_signal(&self, app: &AppHandle) -> io::Result<()> {
        for kind in [
            SignalKind::terminate(),
            SignalKind::interrupt(),
            SignalKind::hangup(),
        ] {
            let mut signal_stream = async_runtime::block_on(async { signal(kind) })?;
            let closer = self.clone();
            let app = app.clone();
            async_runtime::spawn(async move {
                while signal_stream.recv().await.is_some() {
                    closer.request_close_all(&app);
                }
            });
        }
        Ok(())
    }

    /// - Locks the set of the windows whose page is being checked
    ///
    /// # Returns
    /// - the set, until the guard is dropped
    ///
    /// # Example
    /// - Input: a program that closes no window
    /// - Output: an empty set
    fn lock_checked(&self) -> MutexGuard<'_, BTreeSet<String>> {
        // Each change of the set is one call, so a panic elsewhere leaves it whole
        self.checked_set
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

//////////////////////////////////////////////////////////////////////
// CHECK PAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether the page of a window still runs, by a question that any page answers
///
/// # Arguments
/// - `window`: the window
///
/// # Returns
/// - whether the page answered in time, or is gone because the window has closed
///
/// # Example
/// - Input: a page that is caught in an endless loop
/// - Output: `false`, after 5 seconds
async fn cp_is_alive(window: &WebviewWindow) -> bool {
    let (sender, receiver) = oneshot::channel();
    let sender = Mutex::new(Some(sender));
    let asked = window.eval_with_callback("true", move |answer| {
        let sender = sender.lock().ok().and_then(|mut sender| sender.take());
        if let Some(sender) = sender {
            // The wait may be over by now
            let _ = sender.send(answer);
        }
    });
    let answer = tokio::time::timeout(PAGE_ANSWER_WAIT, receiver).await;
    // A crashed page answers with an empty text, and a window that closes drops the question
    let is_answered = matches!(answer, Ok(Ok(ref text)) if text == "true");
    let is_open = window
        .app_handle()
        .get_webview_window(window.label())
        .is_some();
    is_answered || asked.is_err() || !is_open
}

/// - Shows the question about a page that does not answer
/// - On Ubuntu only the dialog that blocks its thread tells its second button from the `Escape` key
///
/// # Arguments
/// - `window`: the window, on its main thread, where macOS makes every dialog
/// - `sender`: takes the answer
///
/// # Example
/// - Input: a click on **Keep waiting**
/// - Output: `sender` gets `Custom("Keep waiting")`
fn cp_show_question(window: &WebviewWindow, sender: oneshot::Sender<MessageDialogResult>) {
    let dialog = QuestionDialog::new()
        .set_parent(window)
        .set_level(MessageLevel::Warning)
        .set_title("This window does not answer")
        .set_description(
            "Folio cannot save what was typed in the last seconds. \
             You can keep waiting, or close the window and lose it.",
        )
        .set_buttons(MessageButtons::OkCancelCustom(
            WAIT_LABEL.to_owned(),
            CLOSE_LABEL.to_owned(),
        ));
    // In both cases nobody waits for the answer any more when the program is ending
    #[cfg(target_os = "macos")]
    {
        let answer = dialog.show();
        async_runtime::spawn(async move { sender.send(answer.await) });
    }
    #[cfg(target_os = "linux")]
    async_runtime::spawn_blocking(move || sender.send(dialog.show()));
}

/// - Asks the operator whether to close a window whose page does not answer
///
/// # Arguments
/// - `window`: the window
///
/// # Returns
/// - whether the operator gives the unsaved edits up
///
/// # Example
/// - Input: a click on **Close and lose the edits**
/// - Output: `true`
async fn cp_ask_operator(window: &WebviewWindow) -> bool {
    let (sender, receiver) = oneshot::channel();
    let parent = window.clone();
    if let Err(err) = window.run_on_main_thread(move || cp_show_question(&parent, sender)) {
        tracing::error!(error = %err, "question_not_shown");
    }
    receiver
        .await
        .is_ok_and(|answer| answer == MessageDialogResult::Custom(CLOSE_LABEL.to_owned()))
}

/// - Closes a window whose page hangs, once the operator agrees
/// - Does nothing when the page runs, since it closes the window itself
///
/// # Arguments
/// - `window`: the window
///
/// # Example
/// - Input: a page that is caught in an endless loop, and an operator who gives up
/// - Output: the window is gone
async fn check_page(window: &WebviewWindow) {
    if !cp_is_alive(window).await {
        tracing::warn!(window = window.label(), "page_does_not_answer");
        if cp_ask_operator(window).await
            && let Err(err) = window.destroy()
        {
            tracing::error!(error = %err, "window_not_closed");
        }
    }
}
