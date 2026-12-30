//! documents.rs — the async interface to the texts of one open folder
//! - Calls about the same file go in one after another, and other files do not wait
//! - A call that has started runs to its end, although the window that asked is gone

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU32, Ordering},
    },
};

use tokio::sync::Mutex as AsyncMutex;

use folder_source::{EntryPath, FolderSource};

use crate::{
    Document, Edit, Error, MAX_TEXT_BYTE_COUNT, OutsideChange, RecoveryStore, SaveOutcome,
    UnreadableCopy,
    open_file::{OpenFile, run_blocking},
    recovery_store::{FolderId, FoundCopies},
    text_format::{LineEnding, cut_start, decode_text, is_text},
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A waiting edit that came back, to be shown as an unsaved tab
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoredDocument {
    pub path: EntryPath,
    pub document: Document,
}

/// What the recovery copies of a folder gave
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Restored {
    pub document_list: Vec<RestoredDocument>,
    pub unreadable_list: Vec<UnreadableCopy>,
}

/// The first part of a text that is too large to open, for a view that never writes it
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextStart {
    pub text: String,
    /// The size of the whole file
    pub byte_count: u64,
}

/// The state of each file, behind the queue of its calls
type FileMap = BTreeMap<EntryPath, Arc<AsyncMutex<OpenFile>>>;

/// What the clones of one `Documents` share
#[derive(Debug)]
struct FolderTexts {
    source: FolderSource,
    store: RecoveryStore,
    file_map: Mutex<FileMap>,
    load_count: AtomicU32,
}

//////////////////////////////////////////////////////////////////////
// DOCUMENTS MANAGER
//////////////////////////////////////////////////////////////////////

/// The texts of one open folder; a clone is cheap and means the same texts
#[derive(Debug, Clone)]
pub struct Documents {
    shared: Arc<FolderTexts>,
}

impl Documents {
    /// - Serves the texts of a folder that is open in one window
    ///
    /// # Arguments
    /// - `source`: the open folder
    /// - `store`: the one store of the program, whose clones know which copies are in use
    ///
    /// # Returns
    /// - the texts, with no file open yet
    ///
    /// # Example
    /// - Input: the folder `/srv/site` and the store of the program
    /// - Output: a `Documents` that is ready for `restore`
    pub fn new(source: FolderSource, store: RecoveryStore) -> Self {
        Self {
            shared: Arc::new(FolderTexts {
                source,
                store,
                file_map: Mutex::default(),
                load_count: AtomicU32::new(0),
            }),
        }
    }

    /// - Brings back the edits that wait, since an earlier run or since the window page was loaded
    /// - Called each time a window page starts, before its first `open`
    /// - Closes every file, and gives an edit that this window still holds again
    ///
    /// # Returns
    /// - the texts to show as unsaved tabs, and the copies that cannot be read
    /// - when the copies cannot even be listed, their folder stands in that second list
    ///
    /// # Errors
    /// - `Error::Stopped` when the program is ending
    ///
    /// # Example
    /// - Input: a folder where Folio was killed while an edit of `a.md` waited
    /// - Output: one document for `a.md` with the typed text
    pub async fn restore(&self) -> Result<Restored, Error> {
        let this = self.clone();
        run_to_end(async move {
            let mut document_list = Vec::new();
            let open_map = this.lock_file_map().clone();
            for (path, file) in open_map {
                let load_number = this.next_load_number();
                if let Some(document) = file.lock().await.start_afresh(load_number).await? {
                    document_list.push(RestoredDocument { path, document });
                }
            }
            let store = this.shared.store.clone();
            let folder = FolderId {
                host: this.shared.source.host().map(str::to_owned),
                root: this.shared.source.root_path().to_owned(),
            };
            // The edits this window still holds must reach the page, whatever happens to the copies
            let found = run_blocking(move || store.take_waiting(&folder))
                .await
                .unwrap_or_else(|err| {
                    tracing::error!(error = ?err, "copies_not_listed");
                    FoundCopies::unlisted(&this.shared.store)
                });
            for (slot, edit) in found.waiting_list {
                let path = edit.path.clone();
                let file = this.open_file(&path);
                let document = file
                    .lock()
                    .await
                    .bring_back(slot, edit, this.next_load_number())
                    .await?;
                if let Some(document) = document {
                    tracing::info!(path = %path, "edit_restored");
                    document_list.push(RestoredDocument { path, document });
                }
            }
            Ok(Restored {
                document_list,
                unreadable_list: found.unreadable_list,
            })
        })
        .await
    }

    /// - Opens a text file, or loads it again after an outside change
    /// - Never writes the file, and refuses one whose edit waits
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the text, read-only when it is not UTF-8
    ///
    /// # Errors
    /// - `Error::Folder` when the file cannot be read, or is over the limit
    ///   of its kind, `MAX_TEXT_BYTE_COUNT` or `MAX_NOTEBOOK_BYTE_COUNT`
    /// - `Error::NotText` when it holds something else than text
    /// - `Error::EditWaiting` when an edit waits, which `load_other_version` gives up
    ///
    /// # Example
    /// - Input: `a.md` holding `hi`
    /// - Output: a document with the text `hi`
    pub async fn open(&self, path: &EntryPath) -> Result<Document, Error> {
        let (file, load_number) = (self.open_file(path), self.next_load_number());
        run_to_end(async move { file.lock().await.open(load_number).await }).await
    }

    /// - Reads the first `MAX_TEXT_BYTE_COUNT` bytes of a text, up to its last whole line
    /// - Keeps no state of the file, so nothing can ever save this part over the whole
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the text, with `\n` between its lines, and the size of the whole file
    ///
    /// # Errors
    /// - `Error::Folder` when the file cannot be read
    /// - `Error::NotText` when it holds something else than text
    ///
    /// # Example
    /// - Input: a `trace.jsonl` of 100 MB
    /// - Output: its first lines, at most 10 MiB, with `byte_count: 104857600`
    pub async fn read_start(&self, path: &EntryPath) -> Result<TextStart, Error> {
        let (source, path) = (self.shared.source.clone(), path.clone());
        run_to_end(async move {
            let mut stream = source.read_stream(&path, u64::MAX).await?;
            let byte_count = stream.byte_count();
            let max_byte_count = usize::try_from(MAX_TEXT_BYTE_COUNT).unwrap_or(usize::MAX);
            let mut content = Vec::new();
            // the rest of the file is never read, since the dropped stream stops
            while content.len() < max_byte_count
                && let Some(chunk) = stream.next_chunk().await?
            {
                content.extend_from_slice(&chunk);
            }
            if !is_text(&content) {
                Err(Error::NotText {
                    path: path.to_string(),
                })?;
            }
            // a file that was read whole keeps its last line, whatever ends it
            let kept = if byte_count > MAX_TEXT_BYTE_COUNT {
                cut_start(&content[..content.len().min(max_byte_count)])
            } else {
                content.as_slice()
            };
            Ok(TextStart {
                text: decode_text(kept, LineEnding::AsTyped).text,
                byte_count,
            })
        })
        .await
    }

    /// - Saves an edit, unless another program changed the file
    /// - An edit that does not reach its file waits, and gets a recovery copy when one can be written
    /// - A remote edit gets its copy before the save starts, and a save whose answer was lost is
    ///   recognized in the file after the next login
    ///
    /// # Arguments
    /// - `path`: a file that is open
    /// - `edit`: the whole text, with the number of its load and its own number
    ///
    /// # Returns
    /// - `Saved`, `Superseded` by a newer text, or `Conflict` with an outside change
    ///
    /// # Errors
    /// - `Error::NotOpen` or `Error::ReadOnly` when the file takes no edit
    /// - `Error::Folder` with `ConnectionLost` when a remote folder cannot be reached; the edit
    ///   waits, and is sent again after the next login
    /// - any other error when the save failed, and the same edit may be sent again
    ///
    /// # Example
    /// - Input: `a.md` and the text `new`
    /// - Output: `Ok(SaveOutcome::Saved)`, and the file holds `new`
    pub async fn save(&self, path: &EntryPath, edit: Edit) -> Result<SaveOutcome, Error> {
        let file = self.open_file(path);
        run_to_end(async move { file.lock().await.save(edit, false).await }).await
    }

    /// - Saves an edit over the outside change that was last reported, because the operator chose to
    /// - Brings back a file that was deleted
    ///
    /// # Arguments
    /// - `path`: a file that is open
    /// - `edit`: the whole text, with the number of its load and its own number
    ///
    /// # Returns
    /// - `Saved`, or `Conflict` when the file changed again since that report
    ///
    /// # Errors
    /// - the errors of `save`
    ///
    /// # Example
    /// - Input: the text `mine`, after a conflict
    /// - Output: `Ok(SaveOutcome::Saved)`, and the file holds `mine`
    pub async fn keep_my_version(
        &self,
        path: &EntryPath,
        edit: Edit,
    ) -> Result<SaveOutcome, Error> {
        let file = self.open_file(path);
        run_to_end(async move { file.lock().await.save(edit, true).await }).await
    }

    /// - Gives up the waiting edit and loads the file as it is, because the operator chose to
    ///
    /// # Arguments
    /// - `path`: a file that is open
    ///
    /// # Returns
    /// - the text of the file
    ///
    /// # Errors
    /// - `Error::Folder` or `Error::NotText` when the file cannot be loaded, with the edit still in its recovery copy
    ///
    /// # Example
    /// - Input: a file that another program changed to `other`
    /// - Output: a document with the text `other`
    pub async fn load_other_version(&self, path: &EntryPath) -> Result<Document, Error> {
        let (file, load_number) = (self.open_file(path), self.next_load_number());
        run_to_end(async move { file.lock().await.load_other_version(load_number).await }).await
    }

    /// - Tells whether another program changed an open file
    /// - Folio's own saves and a file that was only touched do not count
    ///
    /// # Arguments
    /// - `path`: a file that is open
    ///
    /// # Returns
    /// - the change, or `None`
    ///
    /// # Errors
    /// - `Error::NotOpen`, or `Error::Folder` when the file cannot be read
    ///
    /// # Example
    /// - Input: `a.md`, after another program wrote it
    /// - Output: `Some(OutsideChange::Changed)`
    pub async fn check(&self, path: &EntryPath) -> Result<Option<OutsideChange>, Error> {
        let file = self.open_file(path);
        run_to_end(async move { file.lock().await.check().await }).await
    }

    /// - Gives up the waiting edit and forgets the file, because the operator closes it
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Errors
    /// - `Error::Recovery` when the copy cannot be deleted
    /// - `Error::Folder` when a half-written file cannot get its old text back
    ///
    /// # Example
    /// - Input: a file whose save failed
    /// - Output: no recovery copy is left
    pub async fn discard(&self, path: &EntryPath) -> Result<(), Error> {
        let file = self.open_file(path);
        run_to_end(async move { file.lock().await.discard().await }).await
    }

    /// - Finds the state of one file, or adds it
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the state, behind the queue of its calls
    ///
    /// # Example
    /// - Input: `a.md`, twice
    /// - Output: the same state both times
    fn open_file(&self, path: &EntryPath) -> Arc<AsyncMutex<OpenFile>> {
        let shared = &self.shared;
        let mut file_map = self.lock_file_map();
        let file = file_map.entry(path.clone()).or_insert_with(|| {
            let file = OpenFile::new(shared.source.clone(), shared.store.clone(), path.clone());
            Arc::new(AsyncMutex::new(file))
        });
        Arc::clone(file)
    }

    /// - Locks the map of the open files
    ///
    /// # Returns
    /// - the map, until the guard is dropped
    ///
    /// # Example
    /// - Input: a folder with one open file
    /// - Output: a map with one entry
    fn lock_file_map(&self) -> MutexGuard<'_, FileMap> {
        // Each change of the map is one call, so a panic elsewhere leaves it whole
        self.shared
            .file_map
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// - Gives the number of the next load, which no other load of this folder has
    ///
    /// # Returns
    /// - a number from 1 upward
    ///
    /// # Example
    /// - Input: the first call
    /// - Output: `1`
    fn next_load_number(&self) -> u32 {
        self.shared.load_count.fetch_add(1, Ordering::Relaxed) + 1
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Runs a call to its end, although its caller may stop waiting
/// - So a window that closes cannot cut a save between two of its steps
///
/// # Arguments
/// - `work`: the whole call
///
/// # Returns
/// - what the call returned
///
/// # Errors
/// - the error of the call, or `Error::Stopped` when it panicked or the program is ending
///
/// # Example
/// - Input: a save whose window closes after the first step
/// - Output: the file holds the whole new text
async fn run_to_end<T: Send + 'static>(
    work: impl Future<Output = Result<T, Error>> + Send + 'static,
) -> Result<T, Error> {
    tokio::spawn(work).await?
}
