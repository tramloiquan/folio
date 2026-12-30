//! requests.rs — one function per request and per stream of the contract
//! - Those about file actions, the settings, a PDF, and the terminal sit in files of their own, and
//!   pass through here
//! - Each one names its folder first, so none reaches a folder of another window
//! - Each one hands its job to the crate that owns it, and turns the answer into the contract's form

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use tokio::sync::oneshot;

use documents::{
    Document, Edit, MAX_TEXT_BYTE_COUNT, OutsideChange as DocumentChange,
    SaveOutcome as DocumentOutcome,
};
use folder_source::{EntryKind as SourceKind, EntryPath, FolderSource, SearchQuery};
use ssh_connection::{ConnectionState as SshState, SshConnection};

use crate::{
    bridge::Bridge,
    call_error::CallError,
    contract::{
        AddressArgs, DocumentHead, EditArgs, Entry, EntryArgs, EntryKind, FileQueryArgs,
        FirstScreen, FolderArgs, FolderListing, FoundFileList, FoundPath, ImageHead, LinkArgs,
        LoginArgs, LoginMessage, NewWindowArgs, Notice, OpenedFolder, OutsideChange, PageArgs,
        QuestionArgs, RecentFolder, RecentFolderArgs, RemoteFolderListing, RemotePathArgs,
        RestoredDocument, RestoredEdits, SaveOutcome, SearchArgs, SearchMessage, StreamArgs,
        TextStartHead, UnreadableCopy, WindowStart,
    },
    login::start_login,
    packet::SecretText,
    settings_requests::{font_notice, remember_folder},
    streams::StreamSink,
    text_search::{Search, to_text_range},
    web_address::check_address,
    window::{FirstView, LeftWork, OpenFolder, Window},
};

pub(crate) use crate::{
    file_requests::{
        create_file, create_folder, delete_entry, measure_entry, move_entry, rename_entry,
    },
    notebook::{
        close_notebook_python, open_notebook, pick_notebook_environment, read_notebook_events,
        restart_notebook_python, run_notebook_cell, search_notebook_environments,
        stop_notebook_cell,
    },
    pdf_load::{load_pdf, open_pdf_in_browser, read_pdf_chunk},
    settings_requests::{
        clear_recent_folders, list_fonts, remove_recent_folder, set_contents_shown, set_font,
        set_font_size, set_page_light,
    },
    terminal::{
        confirm_terminal_output, is_terminal_busy, open_terminal, resize_terminal,
        send_terminal_keys,
    },
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// An answer and its payload, or a named error
pub(crate) type Reply<Answer, Payload = ()> = Result<(Answer, Payload), CallError>;

impl From<DocumentChange> for OutsideChange {
    /// - Puts an outside change into the form of the contract
    ///
    /// # Arguments
    /// - `change`: what the documents found
    ///
    /// # Returns
    /// - the same change
    ///
    /// # Example
    /// - Input: `Deleted`
    /// - Output: `Deleted`, which the page reads as `"deleted"`
    fn from(change: DocumentChange) -> Self {
        match change {
            DocumentChange::Changed => Self::Changed,
            DocumentChange::Deleted => Self::Deleted,
        }
    }
}

impl From<DocumentOutcome> for SaveOutcome {
    /// - Puts the end of a save into the form of the contract
    ///
    /// # Arguments
    /// - `outcome`: how the documents ended the save
    ///
    /// # Returns
    /// - the same outcome
    ///
    /// # Example
    /// - Input: `Saved`
    /// - Output: `Saved`, which the page reads as `{"kind":"saved"}`
    fn from(outcome: DocumentOutcome) -> Self {
        match outcome {
            DocumentOutcome::Saved => Self::Saved,
            DocumentOutcome::Superseded => Self::Superseded,
            DocumentOutcome::Conflict(change) => Self::Conflict {
                change: change.into(),
            },
        }
    }
}

impl From<SourceKind> for EntryKind {
    /// - Puts what an entry is into the form of the contract
    ///
    /// # Arguments
    /// - `kind`: what the folder found
    ///
    /// # Returns
    /// - the same kind
    ///
    /// # Example
    /// - Input: `Folder`
    /// - Output: `Folder`, which the page reads as `"folder"`
    fn from(kind: SourceKind) -> Self {
        match kind {
            SourceKind::Folder => Self::Folder,
            SourceKind::File => Self::File,
            SourceKind::Other => Self::Other,
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Finds the folder and the entry that a call names
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the folder number and the path
///
/// # Returns
/// - the open folder of this window, and the checked path
///
/// # Errors
/// - `CallError::FolderNotOpen` for any folder but this window's own
/// - `CallError::BadPath` for a path that could mean another place
///
/// # Example
/// - Input: the window's own folder and `/etc/passwd`
/// - Output: `CallError::BadPath`
pub(crate) fn find_entry(
    window: &Window,
    args: &EntryArgs,
) -> Result<(Arc<OpenFolder>, EntryPath), CallError> {
    let folder = window.folder(args.folder_number)?;
    Ok((folder, EntryPath::parse(&args.path)?))
}

/// - Finds the folder and the entry that a link in a file means
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the folder number, the file, and its link
///
/// # Returns
/// - the open folder of this window, and the path the link means
///
/// # Errors
/// - `CallError::FolderNotOpen`, `CallError::BadPath`, or `CallError::OutsideFolder`
///
/// # Example
/// - Input: the link `../img/a.png` in `docs/notes.md`
/// - Output: the path `img/a.png`
fn find_linked_entry(
    window: &Window,
    args: &LinkArgs,
) -> Result<(Arc<OpenFolder>, EntryPath), CallError> {
    let folder = window.folder(args.folder_number)?;
    let path = EntryPath::parse(&args.path)?.resolve_link(&args.link)?;
    Ok((folder, path))
}

/// - Serves an opened folder in a window, in place of the one it had, and puts it first in the
///   recent list
/// - A list that cannot be saved is logged, since the folder is open all the same
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that gets the folder
/// - `source`: the folder, on this computer or on the window's server
///
/// # Returns
/// - the folder for the page
///
/// # Errors
/// - `CallError::Failed` when the program is ending
///
/// # Example
/// - Input: the folder `/srv/site` of this computer
/// - Output: `folder_number: 1`, `path: "/srv/site"`, and `host: null`
async fn serve_folder(
    bridge: &Bridge,
    window: &Window,
    source: FolderSource,
) -> Result<OpenedFolder, CallError> {
    let recent_folder = settings::RecentFolder {
        path: source.root_path().to_owned(),
        host: source.host().map(str::to_owned),
    };
    if let Err(err) = remember_folder(bridge, recent_folder).await {
        tracing::warn!(error = ?err, "recent_folder_not_saved");
    }
    let folder = Arc::new(OpenFolder::new(
        bridge.next_folder_number(),
        source,
        bridge.parts().recovery.clone(),
        Arc::clone(&window.streams),
    ));
    let opened_folder = folder.describe();
    // The shell of the folder that goes has ended before the page hears of the new one
    let mut left_work = window.set_folder(folder);
    if let Some(terminal) = left_work.terminal.take() {
        terminal.close().await;
    }
    bridge.close_later(left_work, None);
    bridge.name_window(window);
    tracing::info!(
        window = %window.label,
        path = %opened_folder.path,
        host = ?opened_folder.host,
        "folder_opened"
    );
    Ok(opened_folder)
}

/// - Opens a folder of this computer in a window, and closes the window's connection to a server
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that gets the folder
/// - `path`: a path from the folder dialog or from the recent list, never from the page alone
///
/// # Returns
/// - the folder for the page
///
/// # Errors
/// - `CallError::NotFound`, `CallError::NotAFolder`, or `CallError::NoPermission`
///
/// # Example
/// - Input: `/srv/site`
/// - Output: `folder_number: 1` and `path: "/srv/site"`
async fn open_folder(
    bridge: &Bridge,
    window: &Window,
    path: &Path,
) -> Result<OpenedFolder, CallError> {
    let source = open_source(bridge, path).await?;
    let opened_folder = serve_folder(bridge, window, source).await?;
    if let Some(window_connection) = window.set_connection(None) {
        bridge.close_later(
            LeftWork::default(),
            Some(window_connection.connection.clone()),
        );
    }
    Ok(opened_folder)
}

/// - Opens a folder of this computer for a window, with the trash of a test when there is one
///
/// # Arguments
/// - `bridge`: the bridge
/// - `path`: a path from the folder dialog or from the recent list, never from the page alone
///
/// # Returns
/// - the folder, which no window has yet
///
/// # Errors
/// - `CallError::NotFound`, `CallError::NotAFolder`, or `CallError::NoPermission`
///
/// # Example
/// - Input: `/srv/site`
/// - Output: the folder `/srv/site`
async fn open_source(bridge: &Bridge, path: &Path) -> Result<FolderSource, CallError> {
    let source = FolderSource::open_local(path).await?;
    Ok(match &bridge.parts().trash_folder {
        Some(trash_folder) => source.with_trash_folder(trash_folder),
        None => source,
    })
}

/// - Lets the operator pick a folder in the dialog of the system
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that the dialog belongs to
///
/// # Returns
/// - the folder, or `None` when the operator cancels
///
/// # Example
/// - Input: the operator picks `/srv/site`
/// - Output: `Some("/srv/site")`
async fn ask_for_folder(bridge: &Bridge, window: &Window) -> Option<PathBuf> {
    let (answer_sender, answer) = oneshot::channel();
    bridge
        .parts()
        .host
        .pick_folder(&window.label, answer_sender);
    // A dialog that goes away without an answer counts as cancelled
    answer.await.ok().flatten()
}

/// - Has the program open a new window, and waits until it is there
///
/// # Arguments
/// - `bridge`: the bridge
/// - `first_view`: what the window shows first
///
/// # Errors
/// - `CallError::Failed` when the program could not open it, and has logged why
///
/// # Example
/// - Input: `FirstView::Connect`
/// - Output: a second window with the steps to a server
async fn request_window(bridge: &Bridge, first_view: FirstView) -> Result<(), CallError> {
    let (answer_sender, answer) = oneshot::channel();
    bridge.parts().host.open_window(first_view, answer_sender);
    answer.await.map_err(|_| CallError::Failed {
        reason: "no new window could be opened".to_owned(),
    })
}

/// - Gives the connection of the window, when it is logged in
///
/// # Arguments
/// - `window`: the window that called
///
/// # Returns
/// - the connection
///
/// # Errors
/// - `CallError::NotConnected` before a login, or while one runs
/// - `CallError::ConnectionLost` after a lost connection, until the next login
///
/// # Example
/// - Input: a window that never logged in
/// - Output: `CallError::NotConnected`
pub(crate) fn logged_in_connection(window: &Window) -> Result<SshConnection, CallError> {
    let connection = window
        .connection()
        .map(|window_connection| window_connection.connection.clone())
        .ok_or(CallError::NotConnected)?;
    match connection.state() {
        SshState::Connected => Ok(connection),
        SshState::Lost => Err(CallError::ConnectionLost),
        SshState::NotConnected | SshState::LoggingIn => Err(CallError::NotConnected),
    }
}

/// - Splits a text of the documents into the answer and its payload
///
/// # Arguments
/// - `document`: the text and its numbers
///
/// # Returns
/// - the head, and the text
///
/// # Example
/// - Input: the first load of a file holding `hi`
/// - Output: `load_number: 1`, and `hi`
fn split_document(document: Document) -> (DocumentHead, String) {
    let head = DocumentHead {
        load_number: document.load_number,
        is_read_only: document.is_read_only,
    };
    (head, document.text)
}

/// - Saves an edit, and keeps the program from ending before the save has
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the file and the numbers of the edit
/// - `text`: the whole text
/// - `is_forced`: whether the operator chose to overwrite an outside change
///
/// # Returns
/// - how the save ended
///
/// # Errors
/// - the errors of `find_entry`, and those of the save
///
/// # Example
/// - Input: the text `new` for `a.md`
/// - Output: `SaveOutcome::Saved`
async fn save_edit(
    bridge: &Bridge,
    window: &Window,
    args: EditArgs,
    text: String,
    is_forced: bool,
) -> Reply<SaveOutcome> {
    let _guard = bridge.hold_open().await;
    let entry_args = EntryArgs {
        folder_number: args.folder_number,
        path: args.path,
    };
    let (folder, path) = find_entry(window, &entry_args)?;
    let edit = Edit {
        text,
        load_number: args.load_number,
        edit_number: args.edit_number,
    };
    let outcome = if is_forced {
        folder.documents.keep_my_version(&path, edit).await?
    } else {
        folder.documents.save(&path, edit).await?
    };
    Ok((outcome.into(), ()))
}

//////////////////////////////////////////////////////////////////////
// WINDOW REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Starts a page: closes the streams of the page before it, and gives what it needs first
/// - Cancels the login, ends the shell, and stops the search, the PDF loads, and the notebooks with
///   their Pythons of the page before
/// - Opens the folder that the window was opened for, when this is its first page
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
///
/// # Returns
/// - the open folder, the connection, the first screen, the font, and the recent folders
///
/// # Errors
/// - `CallError::Failed` when the program is ending
///
/// # Example
/// - Input: a window that just opened
/// - Output: no folder, `JetBrains Mono`, `14`, and the recent folders
pub(crate) async fn load_window(
    bridge: &Bridge,
    window: &Window,
    (): (),
    (): (),
) -> Reply<WindowStart> {
    window.streams.close_all();
    window.end_login(None);
    window.end_search(None);
    window.end_pdf_loads(None);
    bridge.close_later(
        LeftWork {
            notebook_list: window.take_notebooks(None),
            ..LeftWork::default()
        },
        None,
    );
    {
        let _turn = window.terminal_lock.lock().await;
        if let Some(terminal) = window.take_terminal(None) {
            terminal.close().await;
        }
        if let Some(source) = window.take_first_folder() {
            serve_folder(bridge, window, source).await?;
        }
    }
    let settings = bridge.with_settings(settings::SettingsStore::load).await?;
    let window_start = WindowStart {
        folder: window.open_folder().map(|folder| folder.describe()),
        connection: window
            .connection()
            .map(|window_connection| window_connection.describe()),
        first_screen: window.first_screen,
        font: settings.font,
        font_size: settings.font_size,
        page_light: settings.page_light,
        contents_shown: settings.contents_shown,
        recent_folder_list: settings
            .recent_folder_list
            .into_iter()
            .map(|folder| RecentFolder {
                path: folder.path,
                host: folder.host,
            })
            .collect(),
    };
    Ok((window_start, ()))
}

/// - Closes the window, once its page has saved or given up every edit
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
///
/// # Returns
/// - nothing
///
/// # Errors
/// - none
///
/// # Example
/// - Input: the window `main`
/// - Output: the program closes `main`
pub(crate) async fn close_window(bridge: &Bridge, window: &Window, (): (), (): ()) -> Reply<()> {
    bridge.parts().host.close_window(&window.label);
    Ok(((), ()))
}

/// - Closes one stream of the window, and ends the work behind it: a login, a shell, a search, the
///   load of a PDF, or a notebook with its Python
/// - Looks only in this window, so the same number in another window means nothing here
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the number of the stream
///
/// # Returns
/// - nothing
///
/// # Errors
/// - none, since an unknown number is a stream that is closed already
///
/// # Example
/// - Input: the number of the open `notices` stream
/// - Output: no further notice arrives
pub(crate) async fn close_stream(
    _: &Bridge,
    window: &Window,
    args: StreamArgs,
    (): (),
) -> Reply<()> {
    window.streams.close(args.stream_number);
    window.end_login(Some(args.stream_number));
    window.end_search(Some(args.stream_number));
    window.end_pdf_loads(Some(args.stream_number));
    if let Some(terminal) = window.take_terminal(Some(args.stream_number)) {
        terminal.close().await;
    }
    for notebook in window.take_notebooks(Some(args.stream_number)) {
        notebook.close().await;
    }
    Ok(((), ()))
}

/// - Opens the stream of notices
/// - Tells at once which font is set, and when the open folder is not watched, since the page may
///   have missed either
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `sink`: the stream
///
/// # Errors
/// - `CallError::Failed` when the program is ending
///
/// # Example
/// - Input: a page that just started
/// - Output: `settings_changed` with the font of now, and then the next change of its folder
pub(crate) async fn notices(
    bridge: &Bridge,
    window: &Window,
    (): (),
    sink: StreamSink<Notice>,
) -> Result<(), CallError> {
    {
        // A change of the font waits, so the page never gets an older font after a newer one
        let _turn = bridge.settings_turn().await;
        let settings = bridge.with_settings(settings::SettingsStore::load).await?;
        window.streams.add(sink.clone());
        sink.send(&font_notice(&settings));
    }
    if let Some(folder) = window.open_folder().filter(|folder| folder.is_unwatched()) {
        let folder_number = folder.describe().folder_number;
        sink.send(&Notice::FolderNotWatched { folder_number });
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////
// FOLDER REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Lets the operator pick a folder in the dialog of the system, and opens it
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
///
/// # Returns
/// - the folder, or `None` when the operator cancels
///
/// # Errors
/// - the errors of `open_folder`
///
/// # Example
/// - Input: the operator picks `/srv/site`
/// - Output: the open folder `/srv/site`
pub(crate) async fn pick_folder(
    bridge: &Bridge,
    window: &Window,
    (): (),
    (): (),
) -> Reply<Option<OpenedFolder>> {
    let opened_folder = match ask_for_folder(bridge, window).await {
        Some(path) => Some(open_folder(bridge, window, &path).await?),
        None => None,
    };
    Ok((opened_folder, ()))
}

/// - Opens a new window with no folder, and leaves the window that asked as it is
///
/// # Arguments
/// - `bridge`: the bridge
/// - `args`: what the new window shows first
///
/// # Returns
/// - nothing, once the window is there
///
/// # Errors
/// - the error of `request_window`
///
/// # Example
/// - Input: `connect`
/// - Output: a second window with the steps to a server
pub(crate) async fn open_window(
    bridge: &Bridge,
    _: &Window,
    args: NewWindowArgs,
    (): (),
) -> Reply<()> {
    let first_view = match args.first_screen {
        FirstScreen::Start => FirstView::Start,
        FirstScreen::Connect => FirstView::Connect,
    };
    request_window(bridge, first_view).await?;
    Ok(((), ()))
}

/// - Lets the operator pick a folder over this window, and opens it in a new window
/// - The folder is opened first, so an error comes back here and no empty window appears
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called, which stays as it is
///
/// # Returns
/// - whether a window was opened, which it is not when the operator cancels
///
/// # Errors
/// - the errors of `open_source` and `request_window`
///
/// # Example
/// - Input: the operator picks `/srv/site`
/// - Output: `true`, and a second window with `/srv/site`
pub(crate) async fn pick_folder_in_new_window(
    bridge: &Bridge,
    window: &Window,
    (): (),
    (): (),
) -> Reply<bool> {
    let picked_path = ask_for_folder(bridge, window).await;
    let is_picked = picked_path.is_some();
    if let Some(path) = picked_path {
        let source = open_source(bridge, &path).await?;
        request_window(bridge, FirstView::Folder(source)).await?;
    }
    Ok((is_picked, ()))
}

/// - Opens a folder that is in the recent list, and refuses every other path
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the path, as the list gives it
///
/// # Returns
/// - the folder
///
/// # Errors
/// - `CallError::NotARecentFolder` when the list does not hold it for this computer
/// - the errors of `open_folder`, such as for a folder that was deleted
///
/// # Example
/// - Input: `/etc`, which was never opened
/// - Output: `CallError::NotARecentFolder`
pub(crate) async fn open_recent_folder(
    bridge: &Bridge,
    window: &Window,
    args: RecentFolderArgs,
    (): (),
) -> Reply<OpenedFolder> {
    let settings = bridge.with_settings(settings::SettingsStore::load).await?;
    let is_recent = settings
        .recent_folder_list
        .iter()
        .any(|folder| folder.path == args.path && folder.host.is_none());
    if is_recent {
        let opened_folder = open_folder(bridge, window, Path::new(&args.path)).await?;
        Ok((opened_folder, ()))
    } else {
        Err(CallError::NotARecentFolder)
    }
}

/// - Lists one folder inside the open folder
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the folder, where an empty path means the top
///
/// # Returns
/// - its entries
///
/// # Errors
/// - the errors of `find_entry`, `CallError::NotFound`, `CallError::NotAFolder`, or
///   `CallError::NoPermission`
///
/// # Example
/// - Input: the empty path, in a folder with `docs/` and `a.md`
/// - Output: the file `a.md`, then the folder `docs`
pub(crate) async fn list_folder(
    _: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<FolderListing> {
    let (folder, path) = find_entry(window, &args)?;
    let listing = folder.source.list(&path).await?;
    let folder_listing = FolderListing {
        entry_list: listing
            .entry_list
            .into_iter()
            .map(|entry| Entry {
                name: entry.name,
                kind: entry.kind.into(),
                is_link: entry.is_link,
            })
            .collect(),
        skipped_count: u32::try_from(listing.skipped_count).unwrap_or(u32::MAX),
        is_cut: listing.is_cut,
    };
    Ok((folder_listing, ()))
}

//////////////////////////////////////////////////////////////////////
// TEXT REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Brings back the edits that never reached their file
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the open folder
///
/// # Returns
/// - what each edit belongs to, the copies that cannot be read, and the texts in one piece
///
/// # Errors
/// - `CallError::FolderNotOpen`, or `CallError::Failed` when the program is ending
///
/// # Example
/// - Input: a folder where an edit of `a.md` waited when Folio was killed
/// - Output: one document for `a.md`, and its text
pub(crate) async fn restore_edits(
    _: &Bridge,
    window: &Window,
    args: FolderArgs,
    (): (),
) -> Reply<RestoredEdits, Vec<u8>> {
    let folder = window.folder(args.folder_number)?;
    let restored = folder.documents.restore().await?;
    let mut text_bytes = Vec::new();
    let mut document_list = Vec::new();
    for restored_document in restored.document_list {
        let (head, text) = split_document(restored_document.document);
        document_list.push(RestoredDocument {
            path: restored_document.path.as_str().to_owned(),
            load_number: head.load_number,
            is_read_only: head.is_read_only,
            byte_count: u64::try_from(text.len()).unwrap_or(u64::MAX),
        });
        text_bytes.extend_from_slice(text.as_bytes());
    }
    let restored_edits = RestoredEdits {
        document_list,
        unreadable_list: restored
            .unreadable_list
            .into_iter()
            .map(|copy| UnreadableCopy {
                path: copy.path,
                copy_path: copy.copy_path.display().to_string(),
            })
            .collect(),
    };
    Ok((restored_edits, text_bytes))
}

/// - Opens a text file, or loads it again after an outside change
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the file
///
/// # Returns
/// - the numbers of the text, and the text
///
/// # Errors
/// - the errors of `find_entry`, `CallError::NotText`, `CallError::TooLarge`,
///   `CallError::EditWaiting`, or an error of reading the file
///
/// # Example
/// - Input: `a.md` holding `hi`
/// - Output: `load_number: 1`, and `hi`
pub(crate) async fn open_file(
    _: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<DocumentHead, String> {
    let (folder, path) = find_entry(window, &args)?;
    Ok(split_document(folder.documents.open(&path).await?))
}

/// - Reads the start of a text that is too large to open, to be shown and never saved
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the file
///
/// # Returns
/// - the size of the file and the most the text holds, and the text
///
/// # Errors
/// - the errors of `find_entry`, `CallError::NotText`, or an error of reading the file
///
/// # Example
/// - Input: a `trace.jsonl` of 100 MB
/// - Output: `byte_count: 104857600`, and its first lines
pub(crate) async fn read_file_start(
    _: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<TextStartHead, String> {
    let (folder, path) = find_entry(window, &args)?;
    let start = folder.documents.read_start(&path).await?;
    let head = TextStartHead {
        byte_count: start.byte_count,
        max_byte_count: MAX_TEXT_BYTE_COUNT,
    };
    Ok((head, start.text))
}

/// - Saves an edit, unless another program changed the file
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the file and the numbers of the edit
/// - `text`: the whole text
///
/// # Returns
/// - how the save ended
///
/// # Errors
/// - the errors of `save_edit`
///
/// # Example
/// - Input: the text `new` for `a.md`
/// - Output: `SaveOutcome::Saved`, and the file holds `new`
pub(crate) async fn save_file(
    bridge: &Bridge,
    window: &Window,
    args: EditArgs,
    text: String,
) -> Reply<SaveOutcome> {
    save_edit(bridge, window, args, text, false).await
}

/// - Saves an edit over the outside change that was last reported
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the file and the numbers of the edit
/// - `text`: the whole text
///
/// # Returns
/// - how the save ended
///
/// # Errors
/// - the errors of `save_edit`
///
/// # Example
/// - Input: the text `mine`, after a conflict
/// - Output: `SaveOutcome::Saved`, and the file holds `mine`
pub(crate) async fn keep_my_version(
    bridge: &Bridge,
    window: &Window,
    args: EditArgs,
    text: String,
) -> Reply<SaveOutcome> {
    save_edit(bridge, window, args, text, true).await
}

/// - Gives the waiting edit up and loads the file as it is
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the file
///
/// # Returns
/// - the numbers of the text, and the text
///
/// # Errors
/// - the errors of `open_file`, but for `CallError::EditWaiting`
///
/// # Example
/// - Input: a file that another program changed to `other`
/// - Output: a new load with the text `other`
pub(crate) async fn load_other_version(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<DocumentHead, String> {
    let _guard = bridge.hold_open().await;
    let (folder, path) = find_entry(window, &args)?;
    Ok(split_document(
        folder.documents.load_other_version(&path).await?,
    ))
}

/// - Tells whether another program changed an open file
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the file
///
/// # Returns
/// - the change, or `None`
///
/// # Errors
/// - the errors of `find_entry`, `CallError::FileNotOpen`, or an error of reading the file
///
/// # Example
/// - Input: `a.md`, which only Folio has saved
/// - Output: `None`
pub(crate) async fn check_file(
    _: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<Option<OutsideChange>> {
    let (folder, path) = find_entry(window, &args)?;
    let change = folder.documents.check(&path).await?;
    Ok((change.map(OutsideChange::from), ()))
}

/// - Forgets a file whose tab closes, and gives up an edit that still waits
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the file
///
/// # Returns
/// - nothing
///
/// # Errors
/// - the errors of `find_entry`, or `CallError::Failed` when the recovery copy cannot be deleted
///
/// # Example
/// - Input: a file whose save failed
/// - Output: its edit does not come back
pub(crate) async fn discard_file(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<()> {
    let _guard = bridge.hold_open().await;
    let (folder, path) = find_entry(window, &args)?;
    folder.documents.discard(&path).await?;
    Ok(((), ()))
}

//////////////////////////////////////////////////////////////////////
// PICTURE, LINK, AND BROWSER REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Reads the picture that a file of the folder shows
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the file and the link to its picture
///
/// # Returns
/// - the kind of picture, and its bytes
///
/// # Errors
/// - the errors of `find_linked_entry`, `CallError::NotAnImage`, `CallError::TooLarge`, or an
///   error of reading the file
///
/// # Example
/// - Input: the link `img/a.png` in `notes.md`
/// - Output: `image/png` and the bytes of the picture
pub(crate) async fn read_image(
    _: &Bridge,
    window: &Window,
    args: LinkArgs,
    (): (),
) -> Reply<ImageHead, Vec<u8>> {
    let (folder, path) = find_linked_entry(window, &args)?;
    let image = folder.source.read_image(&path).await?;
    let head = ImageHead {
        media_type: image.image_type.media_type().to_owned(),
    };
    Ok((head, image.content))
}

/// - Finds the path in the folder that a link means
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the file and its link
///
/// # Returns
/// - the path, which may not exist
///
/// # Errors
/// - the errors of `find_linked_entry`
///
/// # Example
/// - Input: the link `../b.md` in `docs/a.md`
/// - Output: `b.md`
pub(crate) async fn resolve_link(
    _: &Bridge,
    window: &Window,
    args: LinkArgs,
    (): (),
) -> Reply<String> {
    let (_, path) = find_linked_entry(window, &args)?;
    Ok((path.as_str().to_owned(), ()))
}

/// - Opens the finished page of a file in the web browser
///
/// # Arguments
/// - `bridge`: the bridge
/// - `args`: the title of the page and its page mode
/// - `body`: the content of the page
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::TooLarge`, or `CallError::Failed` when the page cannot be written or opened
///
/// # Example
/// - Input: `notes.md` and `<h1>Notes</h1>`
/// - Output: the browser shows the page
pub(crate) async fn open_in_browser(
    bridge: &Bridge,
    _: &Window,
    args: PageArgs,
    body: String,
) -> Reply<()> {
    bridge
        .parts()
        .browser_copies
        .open_page(&args.title, body, args.page_light)
        .await?;
    Ok(((), ()))
}

/// - Opens a web or mail address in the program that the system has for it
///
/// # Arguments
/// - `bridge`: the bridge
/// - `args`: the address
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::AddressRefused` for any other address, and then no program starts
/// - `CallError::Failed` when the system cannot open it
///
/// # Example
/// - Input: `https://example.com`
/// - Output: the browser shows the site
pub(crate) async fn open_address(
    bridge: &Bridge,
    _: &Window,
    args: AddressArgs,
    (): (),
) -> Reply<()> {
    let url = check_address(&args.address)?;
    bridge.parts().opener.open(url.as_str()).await?;
    Ok(((), ()))
}

//////////////////////////////////////////////////////////////////////
// LOGIN AND REMOTE FOLDER REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Lists the hosts that the operator can pick without typing
///
/// # Arguments
/// - `bridge`: the bridge, whose SSH files name the settings
///
/// # Returns
/// - the hosts of the operator's SSH settings, in the order they stand there
///
/// # Errors
/// - `CallError::Failed` when the settings cannot be read
///
/// # Example
/// - Input: settings with `Host web-01` and `Host *.lan`
/// - Output: `["web-01"]`
pub(crate) async fn list_hosts(bridge: &Bridge, _: &Window, (): (), (): ()) -> Reply<Vec<String>> {
    let host_list = ssh_connection::list_hosts(&bridge.parts().ssh.files).await?;
    Ok((host_list, ()))
}

/// - Starts a login of the window to a server, also after a lost connection
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the address
/// - `sink`: the stream that gets each step and question
///
/// # Errors
/// - the errors of `start_login`
///
/// # Example
/// - Input: `web-01`
/// - Output: the stream gets `started`, and later `connected`
pub(crate) async fn log_in(
    bridge: &Bridge,
    window: &Window,
    args: LoginArgs,
    sink: StreamSink<LoginMessage>,
) -> Result<(), CallError> {
    start_login(bridge, window, &args.address, sink).await
}

/// - Trusts the host key that a question of the login showed
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the number of the question
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::QuestionGone` when no such question waits, or `CallError::BadCall` for a
///   question that asks for a password
///
/// # Example
/// - Input: the number of an open host key question
/// - Output: the login goes on, and the SSH program records the key
pub(crate) async fn trust_host_key(
    _: &Bridge,
    window: &Window,
    args: QuestionArgs,
    (): (),
) -> Reply<()> {
    window
        .question_desk()?
        .trust_host_key(args.question_number)?;
    Ok(((), ()))
}

/// - Answers a question of the login with a password or passphrase
/// - The text is overwritten in memory as soon as the password helper has it, or at once when
///   it cannot be used
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the number of the question
/// - `secret`: what the operator typed
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::BadSecret` for a text with a line break or one too long
/// - `CallError::QuestionGone` or `CallError::BadCall`, as for `trust_host_key`
///
/// # Example
/// - Input: the number of an open password question, and the password
/// - Output: the login goes on
pub(crate) async fn answer_secret(
    _: &Bridge,
    window: &Window,
    args: QuestionArgs,
    secret: SecretText,
) -> Reply<()> {
    let secret = secret.into_secret()?;
    window
        .question_desk()?
        .answer_secret(args.question_number, secret)?;
    Ok(((), ()))
}

/// - Lists the folders of one folder on the window's server, while the operator types its path
/// - The folder is opened anew for each listing, one listing of the window at a time
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the path, as the operator typed it
///
/// # Returns
/// - the full path of the folder, and the names of its folders
///
/// # Errors
/// - the errors of `logged_in_connection`
/// - `CallError::NotFound`, `CallError::NotAFolder`, `CallError::NoPermission`, or
///   `CallError::BadPath` for the typed path
///
/// # Example
/// - Input: `~`, on a server whose home folder holds `notes/` and `a.txt`
/// - Output: `path: "/home/folio"` and `folder_list: ["notes"]`
pub(crate) async fn list_remote_folders(
    _: &Bridge,
    window: &Window,
    args: RemotePathArgs,
    (): (),
) -> Reply<RemoteFolderListing> {
    let connection = logged_in_connection(window)?;
    let _place = window.browse_lock.lock().await;
    let source = FolderSource::open_remote(&connection, &args.path).await?;
    let listing = source.list(&EntryPath::parse("")?).await?;
    let remote_listing = RemoteFolderListing {
        path: source.root_path().to_owned(),
        folder_list: listing
            .entry_list
            .into_iter()
            .filter(|entry| entry.kind == SourceKind::Folder)
            .map(|entry| entry.name)
            .collect(),
        is_cut: listing.is_cut,
    };
    Ok((remote_listing, ()))
}

/// - Opens a folder of the window's server in the window, in place of the folder it had
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the path, as the operator typed it or the recent list gives it
///
/// # Returns
/// - the folder, with its full path and its server
///
/// # Errors
/// - the errors of `logged_in_connection`
/// - `CallError::NotFound`, `CallError::NotAFolder`, `CallError::NoPermission`, or
///   `CallError::BadPath` for the path
/// - `CallError::ServerRefused` when the server runs no commands or offers no SFTP
///
/// # Example
/// - Input: `~/notes`, on `web-01`
/// - Output: `path: "/home/folio/notes"` and `host: "web-01"`
pub(crate) async fn open_remote_folder(
    bridge: &Bridge,
    window: &Window,
    args: RemotePathArgs,
    (): (),
) -> Reply<OpenedFolder> {
    let connection = logged_in_connection(window)?;
    let source = FolderSource::open_remote(&connection, &args.path).await?;
    Ok((serve_folder(bridge, window, source).await?, ()))
}

//////////////////////////////////////////////////////////////////////
// SEARCH AND QUICK OPEN REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Starts a text search of the open folder, which stops the one before
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the folder, the pattern, and how to read it
/// - `sink`: where the matches go
///
/// # Errors
/// - `CallError::FolderNotOpen`
///
/// # Example
/// - Input: `cat`, not case sensitive
/// - Output: the page gets `started`, each `found`, and `done`
pub(crate) async fn search_text(
    _: &Bridge,
    window: &Window,
    args: SearchArgs,
    sink: StreamSink<SearchMessage>,
) -> Result<(), CallError> {
    let folder = window.folder(args.folder_number)?;
    let run = folder.searcher.start(SearchQuery {
        pattern: args.pattern,
        is_case_sensitive: args.is_case_sensitive,
        is_regex: args.is_regex,
    });
    window.set_search(args.folder_number, Search::new(run, sink))
}

/// - Lists the files of the folder for quick open, when the list in memory is out of date
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the folder
///
/// # Returns
/// - nothing
///
/// # Errors
/// - `CallError::FolderNotOpen`, or the error of a folder that cannot be listed
///
/// # Example
/// - Input: the open folder, as the quick open box opens
/// - Output: each later `find_files` reads the list in memory
pub(crate) async fn prepare_quick_open(
    _: &Bridge,
    window: &Window,
    args: FolderArgs,
    (): (),
) -> Reply<()> {
    window.folder(args.folder_number)?.file_index.load().await?;
    Ok(((), ()))
}

/// - Gives the best files for a typed text
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the folder and the text
///
/// # Returns
/// - the files, the best first
///
/// # Errors
/// - `CallError::FolderNotOpen`, or the error of a folder that cannot be listed
///
/// # Example
/// - Input: `not` in a folder with `docs/notes.md`
/// - Output: `docs/notes.md` with the range `5..8`
pub(crate) async fn find_files(
    _: &Bridge,
    window: &Window,
    args: FileQueryArgs,
    (): (),
) -> Reply<FoundFileList> {
    let folder = window.folder(args.folder_number)?;
    let found = folder.file_index.find(&args.text).await?;
    let found_list = FoundFileList {
        file_list: found
            .file_list
            .into_iter()
            .map(|file| FoundPath {
                range: to_text_range(file.path.as_str(), &file.range),
                path: file.path.as_str().to_owned(),
            })
            .collect(),
        is_list_cut: found.is_list_cut,
    };
    Ok((found_list, ()))
}
