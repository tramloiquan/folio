//! open_file.rs — the state and the save order of one open file
//! - Every save looks at the file first, so a conflict goes away when its cause does
//! - An edit that did not reach its file stays here, and in a recovery copy when one can be written
//! - A remote edit gets its copy before the save starts, since the connection can drop at any step

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::sync::Arc;

use folder_source::{EntryPath, Error as FolderError, FolderSource, Stamp, WriteMethod};

use crate::{
    Error, RecoveryStore,
    recovery_store::{BaseText, CopySlot, FolderId, HalfWrite, TextMark, WaitingEdit},
    text_format::{LineEnding, TextFormat, decode_text, encode_text, is_text},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The largest text that opens, 10 MiB, as the requirement asks for files up to 10 MB
pub const MAX_TEXT_BYTE_COUNT: u64 = 10 * 1024 * 1024;

/// The largest notebook that opens, 20 MiB, since its saved pictures are part of its text
pub const MAX_NOTEBOOK_BYTE_COUNT: u64 = 20 * 1024 * 1024;

/// How the name of a notebook ends, in small letters
const NOTEBOOK_ENDING: &str = ".ipynb";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A text as the editor gets it, with `\n` between its lines
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    pub text: String,
    /// Names this load, so that a later edit can say which text it grew from
    pub load_number: u32,
    pub is_read_only: bool,
}

/// A text as the editor hands it over
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edit {
    pub text: String,
    /// The load of the `Document` that the text grew from
    pub load_number: u32,
    /// Starts at 1 and grows with each text handed over
    pub edit_number: u32,
}

/// What another program did to an open file
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutsideChange {
    Changed,
    Deleted,
}

/// How a save ended when nothing failed
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SaveOutcome {
    /// The file holds the text
    Saved,
    /// A newer text of the same file was already handled
    Superseded,
    /// Nothing was written, and the operator has to pick a version
    Conflict(OutsideChange),
}

/// What the core remembers of a text that is open
#[derive(Debug)]
struct LoadedText {
    /// Missing for an edit whose first version is unknown, which then always ends as a conflict
    base: Option<BaseText>,
    format: TextFormat,
    is_read_only: bool,
    load_number: u32,
    edit_number: u32,
}

/// What a look at the file found
#[derive(Debug)]
enum FileLook {
    /// The file holds what Folio last read or wrote, or half of its own write
    Known(Stamp),
    /// The file already holds the text that is to be saved
    HoldsEdit(Stamp),
    /// The file holds the text of a remote save whose answer was lost
    Arrived(Stamp),
    Outside {
        change: OutsideChange,
        /// What the file has now, or nothing when it is gone
        stamp: Option<Stamp>,
    },
}

//////////////////////////////////////////////////////////////////////
// OPEN FILE MANAGER
//////////////////////////////////////////////////////////////////////

/// One file of the open folder, used by one call at a time
#[derive(Debug)]
pub(crate) struct OpenFile {
    source: FolderSource,
    store: RecoveryStore,
    path: EntryPath,
    loaded: Option<LoadedText>,
    /// The newest edit that is not saved, with the numbers of its load and of itself
    waiting: Option<((u32, u32), WaitingEdit)>,
    slot: Option<Arc<CopySlot>>,
    half_write: Option<HalfWrite>,
    /// The version that the last conflict told the operator about; inside, nothing is a missing file
    reported: Option<Option<Stamp>>,
    /// The text of a remote save whose answer was lost, which the file may hold by now
    unanswered: Option<TextMark>,
}

impl OpenFile {
    /// - Names a file; nothing is read yet
    ///
    /// # Arguments
    /// - `source`: the open folder
    /// - `store`: where recovery copies go
    /// - `path`: the file
    ///
    /// # Returns
    /// - a file that is not open yet
    ///
    /// # Example
    /// - Input: `a.md`
    /// - Output: a state that refuses a save until `load` or `bring_back` ran
    pub(crate) fn new(source: FolderSource, store: RecoveryStore, path: EntryPath) -> Self {
        Self {
            source,
            store,
            path,
            loaded: None,
            waiting: None,
            slot: None,
            half_write: None,
            reported: None,
            unanswered: None,
        }
    }

    /// - Opens the file, unless an edit of it waits, which the text of the file would hide
    ///
    /// # Arguments
    /// - `load_number`: the number of this load
    ///
    /// # Returns
    /// - the text, read-only when it is not UTF-8
    ///
    /// # Errors
    /// - `Error::EditWaiting` when an edit waits, and the errors of `load`
    ///
    /// # Example
    /// - Input: a file whose last save failed
    /// - Output: `Error::EditWaiting`
    pub(crate) async fn open(&mut self, load_number: u32) -> Result<Document, Error> {
        if self.waiting.is_some() {
            Err(Error::EditWaiting {
                path: self.path.to_string(),
            })
        } else {
            self.load(load_number).await
        }
    }

    /// - Reads the file and makes it the version that edits start from
    /// - A failure leaves the state as it was, and a waiting recovery copy always stays
    ///
    /// # Arguments
    /// - `load_number`: the number of this load
    ///
    /// # Returns
    /// - the text, read-only when it is not UTF-8
    ///
    /// # Errors
    /// - `Error::Folder` when the file cannot be read or is over the limit
    /// - `Error::NotText` when it holds something else than text
    ///
    /// # Example
    /// - Input: a file holding `a\r\nb\r\n`
    /// - Output: the text `a\nb\n`
    async fn load(&mut self, load_number: u32) -> Result<Document, Error> {
        let file = self
            .source
            .read_file(&self.path, max_byte_count_of(&self.path))
            .await?;
        let path = self.path.to_string();
        let (mark, decoded) = run_blocking(move || {
            if is_text(&file.content) {
                let mark = TextMark::of(&file.content);
                Ok((mark, decode_text(&file.content, LineEnding::AsTyped)))
            } else {
                Err(Error::NotText { path })
            }
        })
        .await?;
        self.loaded = Some(LoadedText {
            base: Some(BaseText {
                stamp: file.stamp,
                mark,
            }),
            format: decoded.format,
            is_read_only: !decoded.is_utf8,
            load_number,
            edit_number: 0,
        });
        self.half_write = None;
        self.reported = None;
        self.unanswered = None;
        Ok(Document {
            text: decoded.text,
            load_number,
            is_read_only: !decoded.is_utf8,
        })
    }

    /// - Takes over an edit that waited since an earlier run
    /// - The file is not touched; the next save compares it with the version the edit started from
    ///
    /// # Arguments
    /// - `slot`: the place of the copy
    /// - `edit`: what the copy holds
    /// - `load_number`: the number of this load
    ///
    /// # Returns
    /// - the text, or `None` when this file already has an edit that waits
    ///
    /// # Errors
    /// - `Error::Stopped` when the program is ending
    ///
    /// # Example
    /// - Input: the copy of an edit of `a.md`
    /// - Output: the text the operator had typed
    pub(crate) async fn bring_back(
        &mut self,
        slot: CopySlot,
        edit: WaitingEdit,
        load_number: u32,
    ) -> Result<Option<Document>, Error> {
        if self.waiting.is_some() {
            Ok(None)
        } else {
            self.half_write = edit.half_write.clone();
            self.unanswered = edit.unanswered;
            self.waiting = Some(((load_number, 0), edit));
            self.slot = Some(Arc::new(slot));
            self.start_afresh(load_number).await
        }
    }

    /// - Prepares the file for a window page that starts with no text
    /// - Closes a file that is saved, and gives an edit that waits again
    ///
    /// # Arguments
    /// - `load_number`: the number of this load
    ///
    /// # Returns
    /// - the text of the waiting edit, or `None` when there is none
    ///
    /// # Errors
    /// - `Error::Stopped` when the program is ending
    ///
    /// # Example
    /// - Input: a file whose last save failed
    /// - Output: the text of that save
    pub(crate) async fn start_afresh(
        &mut self,
        load_number: u32,
    ) -> Result<Option<Document>, Error> {
        self.loaded = None;
        self.reported = None;
        match &mut self.waiting {
            Some((number, edit)) => {
                *number = (load_number, 0);
                let (content, base, fallback) =
                    (Arc::clone(&edit.content), edit.base, edit.line_ending);
                let decoded = run_blocking(move || Ok(decode_text(&content, fallback))).await?;
                self.loaded = Some(LoadedText {
                    base,
                    format: decoded.format,
                    is_read_only: false,
                    load_number,
                    edit_number: 0,
                });
                Ok(Some(Document {
                    text: decoded.text,
                    load_number,
                    is_read_only: false,
                }))
            }
            None => Ok(None),
        }
    }

    /// - Saves an edit, or keeps it in a recovery copy
    /// - A remote edit is in its copy before the first request, and a lost connection leaves it there
    /// - An edit that grew from an older load ends as a conflict, since its text ignores the newer one
    /// - An edit older than one that was already handled is left out, whatever order they arrive in
    ///
    /// # Arguments
    /// - `edit`: the whole text and its numbers
    /// - `is_forced`: whether the operator chose to overwrite an outside change
    ///
    /// # Returns
    /// - how the save ended
    ///
    /// # Errors
    /// - `Error::NotOpen` or `Error::ReadOnly` when the file takes no edit
    /// - `Error::Folder`, `Error::NotProven`, or `Error::Recovery` when the save failed
    /// - `Error::Folder` with `ConnectionLost` when a remote folder cannot be reached
    ///
    /// # Example
    /// - Input: the text `new`, for a file that another program changed
    /// - Output: `Ok(SaveOutcome::Conflict(OutsideChange::Changed))`, with `new` in a recovery copy
    pub(crate) async fn save(&mut self, edit: Edit, is_forced: bool) -> Result<SaveOutcome, Error> {
        let path = self.path.to_string();
        let number = (edit.load_number, edit.edit_number);
        let is_older_than_waiting = self
            .waiting
            .as_ref()
            .is_some_and(|(waiting_number, _)| number < *waiting_number);
        let loaded = self.loaded()?;
        let is_same_load = edit.load_number == loaded.load_number;
        if is_same_load && loaded.is_read_only {
            Err(Error::ReadOnly { path })
        } else if is_older_than_waiting || (is_same_load && edit.edit_number < loaded.edit_number) {
            Ok(SaveOutcome::Superseded)
        } else {
            let is_accepted = is_same_load || is_forced;
            let (format, base) = (loaded.format, loaded.base.filter(|_| is_same_load));
            if is_accepted {
                loaded.is_read_only = false;
                loaded.load_number = edit.load_number;
                loaded.edit_number = edit.edit_number;
            }
            let (content, mark) = run_blocking(move || {
                let content = encode_text(edit.text, format);
                let mark = TextMark::of(&content);
                Ok((Arc::new(content), mark))
            })
            .await?;
            let waiting = WaitingEdit {
                folder: FolderId {
                    host: self.source.host().map(str::to_owned),
                    root: self.source.root_path().to_owned(),
                },
                path: self.path.clone(),
                line_ending: format.line_ending,
                base,
                mark,
                content: Arc::clone(&content),
                half_write: None,
                unanswered: None,
            };
            self.waiting = Some((number, waiting));
            // The editor still holds the text, so a remote save goes on without its copy
            if self.source.host().is_some()
                && let Err(err) = self.keep_copy().await
            {
                tracing::error!(path, error = ?err, "copy_not_written");
            }
            let outcome = if is_accepted {
                self.write_edit(&content, mark, is_forced).await
            } else {
                self.report_conflict(mark).await
            };
            if matches!(outcome, Ok(SaveOutcome::Saved)) {
                // The next opening finds that the file already holds the text of this copy
                if let Err(err) = self.drop_waiting().await {
                    tracing::warn!(path, error = ?err, "copy_not_deleted");
                }
            } else {
                tracing::warn!(path, outcome = ?outcome, "text_not_saved");
                // The editor still holds the text, and the outcome says that it is not saved
                if let Err(err) = self.keep_copy().await {
                    tracing::error!(path, error = ?err, "copy_not_written");
                }
            }
            outcome
        }
    }

    /// - Tells what another program did to the file since the last load or save
    /// - A file that was only touched counts as unchanged
    ///
    /// # Returns
    /// - the change, or `None`
    ///
    /// # Errors
    /// - `Error::NotOpen`, or `Error::Folder` when the file cannot be read
    ///
    /// # Example
    /// - Input: a file that was deleted outside
    /// - Output: `Some(OutsideChange::Deleted)`
    pub(crate) async fn check(&mut self) -> Result<Option<OutsideChange>, Error> {
        self.loaded()?;
        Ok(match self.look(None).await? {
            FileLook::Known(stamp) | FileLook::HoldsEdit(stamp) => {
                if let Some(base) = &mut self.loaded()?.base {
                    base.stamp = stamp;
                }
                self.reported = None;
                None
            }
            FileLook::Arrived(stamp) => {
                self.adopt_arrived(stamp)?;
                None
            }
            FileLook::Outside { change, stamp } => {
                self.reported = Some(stamp);
                Some(change)
            }
        })
    }

    /// - Gives up the waiting edit and loads the file as it is
    /// - The edit's copy is deleted last, so a file that cannot be loaded leaves it
    ///
    /// # Arguments
    /// - `load_number`: the number of this load
    ///
    /// # Returns
    /// - the text of the file
    ///
    /// # Errors
    /// - the errors of `load`, and of `undo_half_write`
    ///
    /// # Example
    /// - Input: a file that another program changed to `other`
    /// - Output: the text `other`, and no recovery copy
    pub(crate) async fn load_other_version(&mut self, load_number: u32) -> Result<Document, Error> {
        self.undo_half_write().await?;
        let document = self.load(load_number).await?;
        if let Err(err) = self.drop_waiting().await {
            tracing::warn!(path = %self.path, error = ?err, "copy_not_deleted");
        }
        Ok(document)
    }

    /// - Gives up the waiting edit and forgets the file
    ///
    /// # Errors
    /// - `Error::Recovery` when the copy cannot be deleted, and the errors of `undo_half_write`
    ///
    /// # Example
    /// - Input: a file whose save failed
    /// - Output: no recovery copy, and a save now ends as `Error::NotOpen`
    pub(crate) async fn discard(&mut self) -> Result<(), Error> {
        self.undo_half_write().await?;
        self.drop_waiting().await?;
        self.half_write = None;
        self.unanswered = None;
        self.loaded = None;
        Ok(())
    }

    /// - Looks at the file, and writes the edit when no other program changed it
    /// - A file that holds the text of a lost answer counts as Folio's own, so the edit replaces it
    ///
    /// # Arguments
    /// - `content`: the bytes to save
    /// - `mark`: their size and digest
    /// - `is_forced`: whether an outside change is overwritten
    ///
    /// # Returns
    /// - `Saved` or `Conflict`
    ///
    /// # Errors
    /// - the errors of `look` and `write`
    ///
    /// # Example
    /// - Input: the bytes `new`, for a file that already holds `new`
    /// - Output: `Ok(SaveOutcome::Saved)`, with nothing written
    async fn write_edit(
        &mut self,
        content: &Arc<Vec<u8>>,
        mark: TextMark,
        is_forced: bool,
    ) -> Result<SaveOutcome, Error> {
        let expected = if is_forced {
            Ok(match self.reported {
                Some(stamp) => stamp,
                None => self.source.stamp(&self.path).await?,
            })
        } else {
            let base_mark = self.loaded()?.base.map(|base| base.mark);
            match self.look(Some(mark)).await? {
                // A direct write that was cut may hold the whole text and still not be flushed
                FileLook::Known(stamp) | FileLook::HoldsEdit(stamp)
                    if self.half_write.is_some() =>
                {
                    Ok(Some(stamp))
                }
                FileLook::Known(stamp) if Some(mark) != base_mark => Ok(Some(stamp)),
                FileLook::Known(stamp) | FileLook::HoldsEdit(stamp) => {
                    self.loaded()?.base = Some(BaseText { stamp, mark });
                    self.reported = None;
                    self.unanswered = None;
                    Err(SaveOutcome::Saved)
                }
                FileLook::Arrived(stamp) => {
                    self.adopt_arrived(stamp)?;
                    Ok(Some(stamp))
                }
                FileLook::Outside { change, stamp } => {
                    self.reported = Some(stamp);
                    Err(SaveOutcome::Conflict(change))
                }
            }
        };
        match expected {
            Err(outcome) => Ok(outcome),
            Ok(expected) => match self.write(content, mark, expected).await {
                Ok(()) => Ok(SaveOutcome::Saved),
                // Another program was faster than the write, or than the operator's answer
                Err(Error::Folder(FolderError::Changed { .. })) => self.report_conflict(mark).await,
                Err(err) => Err(err),
            },
        }
    }

    /// - Ends a save as a conflict, and remembers which version the operator is told about
    ///
    /// # Arguments
    /// - `mark`: the text that was to be saved
    ///
    /// # Returns
    /// - `Conflict`, with what happened to the file
    ///
    /// # Errors
    /// - the errors of `look`
    ///
    /// # Example
    /// - Input: a file that was deleted while its replacement was written
    /// - Output: `Ok(SaveOutcome::Conflict(OutsideChange::Deleted))`
    async fn report_conflict(&mut self, mark: TextMark) -> Result<SaveOutcome, Error> {
        let (change, stamp) = match self.look(Some(mark)).await? {
            FileLook::Outside { change, stamp } => (change, stamp),
            FileLook::Known(stamp) | FileLook::HoldsEdit(stamp) | FileLook::Arrived(stamp) => {
                (OutsideChange::Changed, Some(stamp))
            }
        };
        self.reported = Some(stamp);
        Ok(SaveOutcome::Conflict(change))
    }

    /// - Compares the file with what Folio last read or wrote: the stamp first, then the content
    /// - After a direct write that was cut, only the content counts
    /// - After a lost answer, a changed stamp may be Folio's own save, which the content tells
    ///
    /// # Arguments
    /// - `edit_mark`: the text that is to be saved, if there is one
    ///
    /// # Returns
    /// - whether the file is known, already holds the edit, holds a lost save, or was changed outside
    ///
    /// # Errors
    /// - `Error::NotOpen`, or `Error::Folder` when the file cannot be read
    ///
    /// # Example
    /// - Input: a file after `touch a.md`
    /// - Output: `FileLook::Known` with the new stamp
    async fn look(&self, edit_mark: Option<TextMark>) -> Result<FileLook, Error> {
        let base = self
            .loaded
            .as_ref()
            .ok_or_else(|| Error::NotOpen {
                path: self.path.to_string(),
            })?
            .base;
        let stamp = self.source.stamp(&self.path).await?;
        match (stamp, base) {
            (None, _) => Ok(FileLook::Outside {
                change: OutsideChange::Deleted,
                stamp,
            }),
            (Some(stamp), Some(base)) if self.half_write.is_none() && stamp == base.stamp => {
                Ok(FileLook::Known(stamp))
            }
            _ => self.compare_content(stamp, base, edit_mark).await,
        }
    }

    /// - Compares the content of the file, once its stamp tells nothing
    ///
    /// # Arguments
    /// - `stamp`: the present stamp, for a file too large to be compared
    /// - `base`: the version that Folio last read or wrote, if it is known
    /// - `edit_mark`: the text that is to be saved, if there is one
    ///
    /// # Returns
    /// - whether the file is known, already holds the edit, holds a lost save, or was changed outside
    ///
    /// # Errors
    /// - `Error::Folder` when the file cannot be read
    ///
    /// # Example
    /// - Input: a file that holds `new`, and the mark of the edit `new`
    /// - Output: `FileLook::HoldsEdit`
    async fn compare_content(
        &self,
        stamp: Option<Stamp>,
        base: Option<BaseText>,
        edit_mark: Option<TextMark>,
    ) -> Result<FileLook, Error> {
        // A file larger than every text it could hold does not have to be read
        let half_byte_count = self
            .half_write
            .as_ref()
            .map_or(0, |half| half.old_content.len().max(half.new_content.len()));
        let base_mark = base.map(|base| base.mark);
        let max_byte_count = [base_mark, edit_mark, self.unanswered]
            .into_iter()
            .flatten()
            .map(|mark| mark.byte_count)
            .fold(u64::try_from(half_byte_count).unwrap_or(u64::MAX), u64::max);
        match self.source.read_file(&self.path, max_byte_count).await {
            Ok(file) => {
                let content = Arc::new(file.content);
                let measured = Arc::clone(&content);
                let mark = Some(run_blocking(move || Ok(TextMark::of(&measured))).await?);
                let is_own = mark == base_mark
                    || self
                        .half_write
                        .as_ref()
                        .is_some_and(|half| half.explains(&content));
                Ok(if mark == edit_mark {
                    FileLook::HoldsEdit(file.stamp)
                } else if mark == self.unanswered {
                    FileLook::Arrived(file.stamp)
                } else if is_own {
                    FileLook::Known(file.stamp)
                } else {
                    FileLook::Outside {
                        change: OutsideChange::Changed,
                        stamp: Some(file.stamp),
                    }
                })
            }
            Err(FolderError::TooLarge { .. }) => Ok(FileLook::Outside {
                change: OutsideChange::Changed,
                stamp,
            }),
            Err(FolderError::NotFound { .. }) => Ok(FileLook::Outside {
                change: OutsideChange::Deleted,
                stamp: None,
            }),
            Err(err) => Err(err.into()),
        }
    }

    /// - Writes by a replacement or directly, and makes the content the new base
    ///
    /// # Arguments
    /// - `content`: the bytes to write
    /// - `mark`: their size and digest
    /// - `expected`: the stamp the file must have, or `None` when no file may be there
    ///
    /// # Errors
    /// - `Error::Folder` with `Changed` when the stamp differs, or with the reason of a failed step
    /// - `Error::Folder` with `ConnectionLost` when the connection drops, which marks a replacement
    ///   as unanswered
    /// - the errors of `write_directly`
    ///
    /// # Example
    /// - Input: the bytes `new` and the present stamp of `a.md`
    /// - Output: `a.md` holds `new`
    async fn write(
        &mut self,
        content: &Arc<Vec<u8>>,
        mark: TextMark,
        expected: Option<Stamp>,
    ) -> Result<(), Error> {
        let stamp = match self.source.write_method(&self.path).await? {
            WriteMethod::Replace => {
                let pending = self
                    .source
                    .write_beside(&self.path, Arc::clone(content))
                    .await?;
                let swapped = self.source.swap_in(pending, expected).await;
                if matches!(swapped, Err(FolderError::ConnectionLost { .. })) {
                    // Nobody knows whether the swap was done, so the next look asks the content
                    self.unanswered = Some(mark);
                }
                swapped?
            }
            WriteMethod::InPlace => self.write_directly(content, mark, expected).await?,
        };
        self.loaded()?.base = Some(BaseText { stamp, mark });
        self.half_write = None;
        self.reported = None;
        self.unanswered = None;
        tracing::info!(path = %self.path, byte_count = mark.byte_count, "text_saved");
        Ok(())
    }

    /// - Writes into the existing file, which can stop halfway
    /// - So the new and the old text are in a recovery copy first, and the file is read back
    ///
    /// # Arguments
    /// - `content`: the bytes to write
    /// - `mark`: their size and digest
    /// - `expected`: the stamp the file must have
    ///
    /// # Returns
    /// - the new stamp
    ///
    /// # Errors
    /// - `Error::Recovery` when the copy cannot be written, with the file untouched
    /// - `Error::Folder` when the file changed, or when the write stopped halfway
    /// - `Error::NotProven` when the file reads back differently
    ///
    /// # Example
    /// - Input: the bytes `new`, for a file with two hard links
    /// - Output: both names hold `new`
    async fn write_directly(
        &mut self,
        content: &Arc<Vec<u8>>,
        mark: TextMark,
        expected: Option<Stamp>,
    ) -> Result<Stamp, Error> {
        let old = self.source.read_file(&self.path, u64::MAX).await?;
        let expected = expected
            .filter(|&stamp| stamp == old.stamp)
            .ok_or_else(|| FolderError::Changed {
                path: self.path.to_string(),
            })?;
        let old_content = Arc::new(old.content);
        let whole_content = self
            .half_write
            .take()
            .filter(|half| half.explains(&old_content))
            .map_or_else(|| Arc::clone(&old_content), |half| half.whole_content);
        self.half_write = Some(HalfWrite {
            whole_content,
            old_content,
            new_content: Arc::clone(content),
        });
        self.keep_copy().await?;
        self.source
            .write_in_place(&self.path, Arc::clone(content), expected)
            .await?;
        let not_proven = || Error::NotProven {
            path: self.path.to_string(),
        };
        let written = self
            .source
            .read_file(&self.path, mark.byte_count)
            .await
            .map_err(|err| match err {
                FolderError::TooLarge { .. } => not_proven(),
                err => err.into(),
            })?;
        if written.content == **content {
            Ok(written.stamp)
        } else {
            Err(not_proven())
        }
    }

    /// - Puts the old text back into a file that a direct write left half written
    /// - A file that is whole, was changed outside, or is gone stays as it is
    ///
    /// # Errors
    /// - `Error::Folder` when the file cannot be read, and the errors of `write`
    ///
    /// # Example
    /// - Input: `NEWer text`, after a write of `NEW TEXT` over `older text` was cut
    /// - Output: the file holds `older text`
    async fn undo_half_write(&mut self) -> Result<(), Error> {
        let Some(half) = &self.half_write else {
            return Ok(());
        };
        let whole_content = Arc::clone(&half.whole_content);
        match self.source.read_file(&self.path, u64::MAX).await {
            Ok(file) if file.content != *whole_content && half.explains(&file.content) => {
                let measured = Arc::clone(&whole_content);
                let mark = run_blocking(move || Ok(TextMark::of(&measured))).await?;
                self.write(&whole_content, mark, Some(file.stamp)).await
            }
            Ok(_) | Err(FolderError::NotFound { .. }) => Ok(()),
            Err(err) => Err(err.into()),
        }
    }

    /// - Makes the text of a lost answer the version that edits start from, since the file holds it
    /// - The file is whole again, so a direct write that was cut before is over too
    ///
    /// # Arguments
    /// - `stamp`: the present stamp of the file
    ///
    /// # Errors
    /// - `Error::NotOpen` when the file was given up
    ///
    /// # Example
    /// - Input: a file that holds `sent`, whose swap lost its answer
    /// - Output: the base is `sent`, and no answer is missing any more
    fn adopt_arrived(&mut self, stamp: Stamp) -> Result<(), Error> {
        let base = self.unanswered.take().map(|mark| BaseText { stamp, mark });
        self.loaded()?.base = base;
        self.half_write = None;
        self.reported = None;
        Ok(())
    }

    /// - Writes the waiting edit to its recovery copy, over the copy before it
    /// - Adds the texts of a direct write that is not proven yet, and the mark of a lost answer
    ///
    /// # Errors
    /// - `Error::Recovery` when the copy cannot be written
    ///
    /// # Example
    /// - Input: a waiting edit `new`
    /// - Output: one file in the folder of the recovery copies
    async fn keep_copy(&mut self) -> Result<(), Error> {
        match &self.waiting {
            Some((_, waiting)) => {
                let edit = WaitingEdit {
                    half_write: self.half_write.clone(),
                    unanswered: self.unanswered,
                    ..waiting.clone()
                };
                let store = &self.store;
                let slot = Arc::clone(self.slot.get_or_insert_with(|| Arc::new(store.new_slot())));
                run_blocking(move || slot.write(&edit)).await
            }
            None => Ok(()),
        }
    }

    /// - Forgets the waiting edit and deletes its recovery copy, if there is one
    ///
    /// # Errors
    /// - `Error::Recovery` when the copy cannot be deleted
    ///
    /// # Example
    /// - Input: a file whose edit was saved at last
    /// - Output: no file in the folder of the recovery copies
    async fn drop_waiting(&mut self) -> Result<(), Error> {
        self.waiting = None;
        match self.slot.take() {
            Some(slot) => run_blocking(move || slot.delete()).await,
            None => Ok(()),
        }
    }

    /// - Gives what is remembered of the open text
    ///
    /// # Returns
    /// - the state of the text
    ///
    /// # Errors
    /// - `Error::NotOpen` when the file was never opened, or was given up
    ///
    /// # Example
    /// - Input: a file after `load(3)`
    /// - Output: a state with `load_number: 3`
    fn loaded(&mut self) -> Result<&mut LoadedText, Error> {
        self.loaded.as_mut().ok_or_else(|| Error::NotOpen {
            path: self.path.to_string(),
        })
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Runs blocking work off the async threads and waits for its answer
///
/// # Arguments
/// - `work`: file work, or the measuring of a large text
///
/// # Returns
/// - what the work returned
///
/// # Errors
/// - the error of the work, or `Error::Stopped` when it panicked or the program is ending
///
/// # Example
/// - Input: a closure that measures 10 MB
/// - Output: their size and digest
pub(crate) async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    tokio::task::spawn_blocking(work).await?
}

//////////////////////////////////////////////////////////////////////
// MAX BYTE COUNT OF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the most bytes a file may hold to open as a text, by the ending of its name
///
/// # Arguments
/// - `path`: the file
///
/// # Returns
/// - the limit of a notebook, or the one of every other text
///
/// # Example
/// - Input: `notes/Prices.IPYNB`
/// - Output: `MAX_NOTEBOOK_BYTE_COUNT`
fn max_byte_count_of(path: &EntryPath) -> u64 {
    if path
        .as_str()
        .to_ascii_lowercase()
        .ends_with(NOTEBOOK_ENDING)
    {
        MAX_NOTEBOOK_BYTE_COUNT
    } else {
        MAX_TEXT_BYTE_COUNT
    }
}
