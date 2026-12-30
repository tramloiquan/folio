//! folder_source.rs — the async interface to the open folder
//! - The same calls work for a folder of this computer and for one on a server
//! - Local file work blocks, so it runs away from the async threads; remote work is a task of its own

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use ssh_connection::SshConnection;

use crate::{
    EntryPath, Error, FileContent, FileList, FileStream, FolderListing, FolderWatch, Image,
    Measure, Removal, SearchQuery, Stamp, TextSearch, WriteMethod,
    file_actions::{check_not_top, plan_move, plan_rename},
    file_stream::{start_local_stream, start_remote_stream},
    local_actions,
    local_folder::LocalFolder,
    local_save::{self, LocalPending},
    local_search, remote_actions,
    remote_folder::RemoteFolder,
    remote_save::{self, RemotePending},
    remote_search,
    text_search::{build_matcher, check_query},
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Which version of the interface answers
#[derive(Debug, Clone)]
enum Place {
    Local(Arc<LocalFolder>),
    Remote(Arc<RemoteFolder>),
}

/// Where the new content waits
#[derive(Debug)]
enum PendingPlace {
    Local(LocalPending),
    Remote(RemotePending),
}

/// New content that waits beside its target; dropping it deletes the waiting file
#[derive(Debug)]
pub struct PendingWrite {
    place: PendingPlace,
}

/// Asks blocking work to stop once the caller that waits for it is gone
struct StopGuard(Arc<AtomicBool>);

impl Drop for StopGuard {
    /// - Asks the work to stop, which does nothing once it has ended
    ///
    /// # Example
    /// - Input: a listing whose caller stopped waiting
    /// - Output: the listing ends at its next file
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

//////////////////////////////////////////////////////////////////////
// FOLDER SOURCE MANAGER
//////////////////////////////////////////////////////////////////////

/// The open folder; a clone is cheap and means the same folder
#[derive(Debug, Clone)]
pub struct FolderSource {
    place: Place,
}

impl FolderSource {
    /// - Opens a folder of this computer
    ///
    /// # Arguments
    /// - `path`: the folder the operator picked
    ///
    /// # Returns
    /// - the open folder
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFolder`, or `Error::NoPermission` when it cannot be listed
    /// - `Error::BadPath` when its real path is not UTF-8
    ///
    /// # Example
    /// - Input: `open_local(Path::new("/srv/site"))`
    /// - Output: a source whose `root_path` is `/srv/site`
    pub async fn open_local(path: &Path) -> Result<Self, Error> {
        let path = path.to_owned();
        let local = run_blocking(move || LocalFolder::open(&path)).await?;
        tracing::info!(path = local.root_path(), "folder_opened");
        Ok(Self {
            place: Place::Local(Arc::new(local)),
        })
    }

    /// - Opens a folder of the server that a connection is logged in to
    /// - The folder stays usable through a lost connection and the next login
    ///
    /// # Arguments
    /// - `connection`: the connection of the window
    /// - `path`: a full path, or one from the home folder with or without `~/`; an empty text is
    ///   the home folder
    ///
    /// # Returns
    /// - the open folder
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFolder`, or `Error::NoPermission` when it cannot be listed
    /// - `Error::BadPath` when its real path is not UTF-8
    /// - `Error::ConnectionLost` without a login
    /// - `Error::ServerRefused` when the server runs no commands or offers no SFTP
    ///
    /// # Example
    /// - Input: `open_remote(&connection, "~/notes")`
    /// - Output: a source whose `root_path` is `/home/folio/notes`
    pub async fn open_remote(connection: &SshConnection, path: &str) -> Result<Self, Error> {
        let (connection, path) = (connection.clone(), path.to_owned());
        let remote = run_to_end(async move { RemoteFolder::open(connection, &path).await }).await?;
        tracing::info!(
            host = remote.host(),
            path = remote.root_path(),
            "folder_opened"
        );
        Ok(Self {
            place: Place::Remote(Arc::new(remote)),
        })
    }

    /// - Sends deleted items into a folder in place of the system trash, for a folder of this computer
    /// - A folder on a server is not changed
    ///
    /// # Arguments
    /// - `folder`: the folder that takes a deleted item
    ///
    /// # Returns
    /// - the same open folder, with that place for deleted items
    ///
    /// # Example
    /// - Input: a folder of this computer and `/tmp/trash`
    /// - Output: the same folder, whose `delete` moves the item into `/tmp/trash`
    #[must_use]
    pub fn with_trash_folder(self, folder: &Path) -> Self {
        match self.place {
            Place::Local(local) => Self {
                place: Place::Local(Arc::new(local.with_trash_folder(folder))),
            },
            Place::Remote(_) => self,
        }
    }

    /// - Gives the full path of the folder on its own machine, with links resolved
    ///
    /// # Returns
    /// - the path as text
    ///
    /// # Example
    /// - Input: a source opened with `/tmp/site` on macOS
    /// - Output: `/private/tmp/site`
    pub fn root_path(&self) -> &str {
        match &self.place {
            Place::Local(local) => local.root_path(),
            Place::Remote(remote) => remote.root_path(),
        }
    }

    /// - Gives the address of the server that holds the folder
    /// - A saved edit needs it, since one path can exist on many servers
    ///
    /// # Returns
    /// - the address as the operator wrote it, which `HostAddress::parse` reads back, or `None` for
    ///   a folder of this computer
    ///
    /// # Example
    /// - Input: a folder on `folio@web-01:2222`
    /// - Output: `Some("folio@web-01:2222")`
    pub fn host(&self) -> Option<&str> {
        match &self.place {
            Place::Local(_) => None,
            Place::Remote(remote) => Some(remote.host()),
        }
    }

    /// - Lists one folder, sorted by name
    /// - Leaves out unsafe names and counts them, and stops at `MAX_ENTRY_COUNT`
    ///
    /// # Arguments
    /// - `path`: a folder inside the open folder, or the empty path for the top
    ///
    /// # Returns
    /// - the entries, the count of names left out, and whether the list was cut
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFolder`, or `Error::NoPermission`
    /// - in a folder on a server, here and in each method below, also `Error::ConnectionLost` or
    ///   `Error::ServerRefused`
    ///
    /// # Example
    /// - Input: the empty path, in a folder with `docs/` and `a.md`
    /// - Output: the file `a.md`, then the folder `docs`
    pub async fn list(&self, path: &EntryPath) -> Result<FolderListing, Error> {
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => run_blocking(move || local.list(&path)).await,
            Place::Remote(remote) => run_to_end(async move { remote.list(&path).await }).await,
        }
    }

    /// - Reads a whole file and the stamp it had before the first byte was read
    ///
    /// # Arguments
    /// - `path`: the file
    /// - `max_byte_count`: the largest size the caller can use
    ///
    /// # Returns
    /// - the bytes and the stamp
    ///
    /// # Errors
    /// - `Error::TooLarge` when the file is over the limit
    /// - `Error::NotFound`, `Error::NotAFile`, or `Error::NoPermission`
    ///
    /// # Example
    /// - Input: `a.md` holding `hi`, with a limit of `10`
    /// - Output: the bytes `hi`, and a stamp with `byte_count: 2`
    pub async fn read_file(
        &self,
        path: &EntryPath,
        max_byte_count: u64,
    ) -> Result<FileContent, Error> {
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => {
                run_blocking(move || local.read_file(&path, max_byte_count)).await
            }
            Place::Remote(remote) => {
                run_to_end(async move { remote.read_file(&path, max_byte_count).await }).await
            }
        }
    }

    /// - Reads a picture that really lies inside the folder, whatever links lead to it
    ///
    /// # Arguments
    /// - `path`: the picture, often from `EntryPath::resolve_link`
    ///
    /// # Returns
    /// - the kind of picture and its bytes
    ///
    /// # Errors
    /// - `Error::OutsideFolder` when a link on the disk leads out of the folder
    /// - `Error::NotAnImage` when the content is no picture, and `Error::TooLarge` over the limit
    /// - `Error::NotFound`, `Error::NotAFile`, or `Error::NoPermission`
    ///
    /// # Example
    /// - Input: `img/a.png`
    /// - Output: `ImageType::Png` and the bytes of the file
    pub async fn read_image(&self, path: &EntryPath) -> Result<Image, Error> {
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => run_blocking(move || local.read_image(&path)).await,
            Place::Remote(remote) => {
                run_to_end(async move { remote.read_image(&path).await }).await
            }
        }
    }

    /// - Gives the present stamp of a file, to be compared with an earlier one
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the stamp, or `None` when no file is there
    ///
    /// # Errors
    /// - `Error::NotAFile` or `Error::NoPermission`
    ///
    /// # Example
    /// - Input: a file that was deleted outside
    /// - Output: `None`
    pub async fn stamp(&self, path: &EntryPath) -> Result<Option<Stamp>, Error> {
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => run_blocking(move || local.stamp(&path)).await,
            Place::Remote(remote) => run_to_end(async move { remote.stamp(&path).await }).await,
        }
    }

    /// - Says how a file must be saved, before anything is written
    ///
    /// # Arguments
    /// - `path`: the file, which may be missing
    ///
    /// # Returns
    /// - `Replace`, or `InPlace` when a new file would break something
    ///
    /// # Errors
    /// - `Error::NoPermission` when the operator may not write the file
    /// - `Error::NotFound` for a missing folder or a link that leads nowhere, or `Error::NotAFile`
    ///
    /// # Example
    /// - Input: a file with two hard links
    /// - Output: `WriteMethod::InPlace`
    pub async fn write_method(&self, path: &EntryPath) -> Result<WriteMethod, Error> {
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => {
                run_blocking(move || {
                    local_save::choose_write_method(&path, &local.full_path(&path))
                })
                .await
            }
            Place::Remote(remote) => {
                run_to_end(async move { remote_save::choose_write_method(&remote, &path).await })
                    .await
            }
        }
    }

    /// - Writes the new content to a file beside the target, which stays as it is
    /// - A link is followed, so the new file sits beside the file the link leads to
    ///
    /// # Arguments
    /// - `path`: the file to save, which may be missing
    /// - `content`: the whole new content
    ///
    /// # Returns
    /// - the waiting file, for `swap_in`; dropping it deletes the file
    ///
    /// # Errors
    /// - the errors of `write_method`, and `Error::Io` for a full disk
    ///
    /// # Example
    /// - Input: `a.md` and the bytes `new`
    /// - Output: a file such as `.folio-x7Kd02LmPq9a.tmp` beside `a.md`
    pub async fn write_beside(
        &self,
        path: &EntryPath,
        content: Arc<Vec<u8>>,
    ) -> Result<PendingWrite, Error> {
        let path = path.clone();
        let place = match self.place.clone() {
            Place::Local(local) => run_blocking(move || {
                local_save::write_beside(&path, &local.full_path(&path), &content)
            })
            .await
            .map(PendingPlace::Local),
            Place::Remote(remote) => {
                run_to_end(async move { remote_save::write_beside(remote, &path, &content).await })
                    .await
                    .map(PendingPlace::Remote)
            }
        }?;
        Ok(PendingWrite { place })
    }

    /// - Checks the target's stamp and renames the new file over it, in one step
    ///
    /// # Arguments
    /// - `pending`: what `write_beside` returned
    /// - `expected`: the stamp the target must have, or `None` when no file may be there
    ///
    /// # Returns
    /// - the stamp of the new file
    ///
    /// # Errors
    /// - `Error::Changed` when the stamp differs; the target is untouched and the new file is deleted
    /// - `Error::NoPermission` or `Error::Io` when the rename fails, with the target untouched
    ///
    /// # Example
    /// - Input: the waiting file of `a.md`, and the stamp from its last read
    /// - Output: the stamp for the next save
    pub async fn swap_in(
        &self,
        pending: PendingWrite,
        expected: Option<Stamp>,
    ) -> Result<Stamp, Error> {
        match pending.place {
            PendingPlace::Local(pending) => {
                run_blocking(move || local_save::swap_in(pending, expected)).await
            }
            PendingPlace::Remote(pending) => {
                run_to_end(remote_save::swap_in(pending, expected)).await
            }
        }
    }

    /// - Checks the stamp and writes over the content of the existing file
    /// - It can stop halfway, so the caller keeps a copy and reads the file back
    ///
    /// # Arguments
    /// - `path`: the file, which must exist
    /// - `content`: the whole new content
    /// - `expected`: the stamp the file must have
    ///
    /// # Returns
    /// - the new stamp
    ///
    /// # Errors
    /// - `Error::Changed` when the stamp differs, with nothing written
    /// - `Error::NotFound`, `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
    ///
    /// # Example
    /// - Input: a file with two hard links, the bytes `new`, and its stamp
    /// - Output: both names hold `new`
    pub async fn write_in_place(
        &self,
        path: &EntryPath,
        content: Arc<Vec<u8>>,
        expected: Stamp,
    ) -> Result<Stamp, Error> {
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => {
                run_blocking(move || {
                    let full_path = local.full_path(&path);
                    local_save::write_in_place(&path, &full_path, &content, expected)
                })
                .await
            }
            Place::Remote(remote) => {
                run_to_end(async move {
                    remote_save::write_in_place(&remote, &path, &content, expected).await
                })
                .await
            }
        }
    }

    /// - Searches the text of every file, and hands out the matching lines as they are found
    /// - Both versions pass over the folders of version control and `node_modules`, over links,
    ///   and over files that hold a zero byte
    /// - On a server the search runs there, and dropping it ends it there
    ///
    /// # Arguments
    /// - `query`: the pattern, whether the case counts, and whether it is a regular expression
    ///
    /// # Returns
    /// - the running search
    ///
    /// # Errors
    /// - `Error::BadPattern` for a pattern that is empty, unfinished, or holds a line break
    /// - `Error::NotFound` or `Error::NoPermission` for the folder
    ///
    /// # Example
    /// - Input: the plain text `cat` with no case rule
    /// - Output: a search that gives the line `A Cat sat` of `a.md`
    pub async fn search(&self, query: &SearchQuery) -> Result<TextSearch, Error> {
        check_query(query)?;
        match &self.place {
            Place::Local(local) => {
                start_local_search(PathBuf::from(local.root_path()), query).await
            }
            Place::Remote(remote) => remote_search::search_files(remote, query).await,
        }
    }

    /// - Lists every file of the folder and of the folders below it, for opening one by name
    /// - Leaves out what a search passes over, and dropping the wait stops the listing
    ///
    /// # Returns
    /// - the paths sorted, up to `MAX_FILE_COUNT`, and whether there are more
    ///
    /// # Errors
    /// - `Error::NotFound` or `Error::NoPermission` for the folder
    ///
    /// # Example
    /// - Input: a folder with `b.md` and `a/c.md`
    /// - Output: `a/c.md`, then `b.md`
    pub async fn list_files(&self) -> Result<FileList, Error> {
        match &self.place {
            Place::Local(local) => {
                let root = PathBuf::from(local.root_path());
                let stop_guard = StopGuard(Arc::new(AtomicBool::new(false)));
                let is_stopped = Arc::clone(&stop_guard.0);
                run_blocking(move || local_search::list_files(&root, &is_stopped)).await
            }
            Place::Remote(remote) => remote_search::list_files(remote).await,
        }
    }

    /// - Starts to report changes in the folder and all folders below it
    /// - A folder on a server reports nothing, so its callers compare stamps
    ///
    /// # Returns
    /// - the watch, which ends when it is dropped
    ///
    /// # Errors
    /// - `Error::Watch` when the operating system refuses, such as at its limit of watched folders
    ///
    /// # Example
    /// - Input: `watch()`, then another program saves `a.md`
    /// - Output: `next_change` gives `FolderChange::Paths` with `a.md`
    pub async fn watch(&self) -> Result<FolderWatch, Error> {
        match self.place.clone() {
            Place::Local(local) => {
                run_blocking(move || FolderWatch::start(Path::new(local.root_path()))).await
            }
            Place::Remote(_) => Ok(FolderWatch::silent()),
        }
    }

    /// - Gives the path of an entry on this computer, with links left as they are
    /// - A caller that opens a file with the operating system needs it
    ///
    /// # Arguments
    /// - `path`: the entry
    ///
    /// # Returns
    /// - the full path, or `None` for a folder on a server
    ///
    /// # Example
    /// - Input: `docs/a.pdf` in the folder `/srv/site`
    /// - Output: `Some("/srv/site/docs/a.pdf")`
    pub fn local_path(&self, path: &EntryPath) -> Option<PathBuf> {
        match &self.place {
            Place::Local(local) => Some(local.full_path(path)),
            Place::Remote(_) => None,
        }
    }

    /// - Makes a new empty file
    ///
    /// # Arguments
    /// - `path`: the new file, in a folder that exists
    ///
    /// # Errors
    /// - `Error::AlreadyExists` when anything is at the name, a link to nowhere included
    /// - `Error::NotFound` or `Error::NotAFolder` for the folder above, and `Error::NoPermission`
    /// - `Error::BadPath` for the open folder itself
    ///
    /// # Example
    /// - Input: `notes.md`, with no such name
    /// - Output: an empty file `notes.md`
    pub async fn create_file(&self, path: &EntryPath) -> Result<(), Error> {
        check_not_top(path)?;
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => {
                run_blocking(move || local_actions::create_file(&path, &local.full_path(&path)))
                    .await
            }
            Place::Remote(remote) => {
                run_to_end(async move { remote_actions::create_file(&remote, &path).await }).await
            }
        }
    }

    /// - Makes a new empty folder
    ///
    /// # Arguments
    /// - `path`: the new folder, in a folder that exists
    ///
    /// # Errors
    /// - the errors of `create_file`
    ///
    /// # Example
    /// - Input: `drafts`, with no such name
    /// - Output: an empty folder `drafts`
    pub async fn create_folder(&self, path: &EntryPath) -> Result<(), Error> {
        check_not_top(path)?;
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => {
                run_blocking(move || local_actions::create_folder(&path, &local.full_path(&path)))
                    .await
            }
            Place::Remote(remote) => {
                run_to_end(async move { remote_actions::create_folder(&remote, &path).await }).await
            }
        }
    }

    /// - Gives an entry a new name in its own folder, and never replaces what is there
    /// - A link is renamed as the link itself
    ///
    /// # Arguments
    /// - `path`: the entry
    /// - `new_name`: its new name, one name and not a path
    ///
    /// # Returns
    /// - the new path of the entry, which is the old one when the name does not change
    ///
    /// # Errors
    /// - `Error::BadPath` for the open folder itself, and for a name that is empty, `.`, `..`, or
    ///   holds a `/` or a zero byte
    /// - `Error::AlreadyExists` when the new name is taken, named by the new path
    /// - `Error::NotFound` when the entry is gone, and `Error::NoPermission`
    ///
    /// # Example
    /// - Input: `docs/a.md` and `b.md`
    /// - Output: `docs/b.md`, and the file has the new name
    pub async fn rename(&self, path: &EntryPath, new_name: &str) -> Result<EntryPath, Error> {
        let new_path = plan_rename(path, new_name)?;
        self.rename_to(path, new_path).await
    }

    /// - Puts an entry into another folder under the same name, and never replaces what is there
    ///
    /// # Arguments
    /// - `path`: the entry
    /// - `folder`: the folder that should hold it, which may be the open folder itself
    ///
    /// # Returns
    /// - the new path of the entry, which is the old one when the folder already holds it
    ///
    /// # Errors
    /// - `Error::BadPath` for the open folder itself
    /// - `Error::IntoItself` when the folder is the entry or lies below it
    /// - `Error::AlreadyExists` when the folder holds that name, named by the new path
    /// - `Error::NotFound`, `Error::NotAFolder`, and `Error::NoPermission`
    /// - `Error::Io` for a move to another disk of this computer
    ///
    /// # Example
    /// - Input: `a.md` and the folder `docs`
    /// - Output: `docs/a.md`
    pub async fn move_to(&self, path: &EntryPath, folder: &EntryPath) -> Result<EntryPath, Error> {
        let new_path = plan_move(path, folder)?;
        self.rename_to(path, new_path).await
    }

    /// - Deletes an entry: to the system trash on this computer, and for good on a server
    /// - A link goes as the link, and what it leads to stays
    ///
    /// # Arguments
    /// - `path`: the entry
    ///
    /// # Returns
    /// - where the entry went, so the caller can say it
    ///
    /// # Errors
    /// - `Error::BadPath` for the open folder itself
    /// - `Error::NotFound` when nothing is at the path, and `Error::NoPermission`
    /// - `Error::Trash` when the trash of this computer cannot take it, and then it stays
    ///
    /// # Example
    /// - Input: `old.md` in a folder of this computer
    /// - Output: `Removal::Trashed`
    pub async fn delete(&self, path: &EntryPath) -> Result<Removal, Error> {
        check_not_top(path)?;
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => {
                run_blocking(move || {
                    local_actions::delete_entry(
                        &path,
                        &local.full_path(&path),
                        local.trash_folder(),
                    )
                })
                .await
            }
            Place::Remote(remote) => {
                run_to_end(async move { remote_actions::delete_entry(&remote, &path).await }).await
            }
        }
    }

    /// - Says what a delete would take with it, for the question before it
    ///
    /// # Arguments
    /// - `path`: the entry
    ///
    /// # Returns
    /// - the kind, whether it is a link, and the count of items below a folder
    ///
    /// # Errors
    /// - `Error::BadPath` for the open folder itself
    /// - `Error::NotFound` when nothing is at the path, and `Error::NoPermission`
    ///
    /// # Example
    /// - Input: the folder `drafts` with 14 items in it
    /// - Output: a folder with `item_count: 14`
    pub async fn measure(&self, path: &EntryPath) -> Result<Measure, Error> {
        check_not_top(path)?;
        let path = path.clone();
        match self.place.clone() {
            Place::Local(local) => {
                let stop_guard = StopGuard(Arc::new(AtomicBool::new(false)));
                let is_stopped = Arc::clone(&stop_guard.0);
                run_blocking(move || {
                    local_actions::measure_entry(&path, &local.full_path(&path), &is_stopped)
                })
                .await
            }
            Place::Remote(remote) => {
                run_to_end(async move { remote_actions::measure_entry(&remote, &path).await }).await
            }
        }
    }

    /// - Opens a file to be read in chunks, with its size known from the start
    /// - The reading stops once the stream is dropped
    ///
    /// # Arguments
    /// - `path`: the file
    /// - `max_byte_count`: the largest size the caller can use
    ///
    /// # Returns
    /// - the stream, with the stamp from before the first byte
    ///
    /// # Errors
    /// - `Error::TooLarge` before the first byte when the file is over the limit
    /// - `Error::NotFound`, `Error::NotAFile`, or `Error::NoPermission`
    /// - later, from `next_chunk`, `Error::Changed` and the errors of a lost connection
    ///
    /// # Example
    /// - Input: `a.pdf` of 600 KiB, with a limit of 1 MiB
    /// - Output: a stream whose chunks add up to the file
    pub async fn read_stream(
        &self,
        path: &EntryPath,
        max_byte_count: u64,
    ) -> Result<FileStream, Error> {
        match &self.place {
            Place::Local(local) => {
                start_local_stream(path, local.full_path(path), max_byte_count).await
            }
            Place::Remote(remote) => {
                let (remote, path) = (Arc::clone(remote), path.clone());
                run_to_end(async move { start_remote_stream(remote, &path, max_byte_count).await })
                    .await
            }
        }
    }

    /// - Renames an entry to a path that a plan made, and does nothing when the path is the same
    ///
    /// # Arguments
    /// - `path`: the entry
    /// - `new_path`: where it goes
    ///
    /// # Returns
    /// - the path the entry has now
    ///
    /// # Errors
    /// - `Error::AlreadyExists`, `Error::NotFound`, `Error::NoPermission`, and `Error::Io`
    ///
    /// # Example
    /// - Input: `a.md` and `b.md`
    /// - Output: `b.md`
    async fn rename_to(&self, path: &EntryPath, new_path: EntryPath) -> Result<EntryPath, Error> {
        if new_path != *path {
            let (from, to) = (path.clone(), new_path.clone());
            match self.place.clone() {
                Place::Local(local) => {
                    run_blocking(move || {
                        let (from_full, to_full) = (local.full_path(&from), local.full_path(&to));
                        local_actions::rename_entry(&from, &from_full, &to, &to_full)
                    })
                    .await
                }
                Place::Remote(remote) => {
                    run_to_end(
                        async move { remote_actions::rename_entry(&remote, &from, &to).await },
                    )
                    .await
                }
            }?;
            tracing::info!(from = %path, to = %new_path, "entry_renamed");
        }
        Ok(new_path)
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Starts a search of this computer on a blocking thread
///
/// # Arguments
/// - `root`: the open folder
/// - `query`: a query that `check_query` accepts
///
/// # Returns
/// - the running search, which stops soon after it is dropped
///
/// # Errors
/// - `Error::BadPattern`, or the error of a folder that cannot be listed
///
/// # Example
/// - Input: a folder and the plain text `cat`
/// - Output: a search that gives each line with `cat`
async fn start_local_search(root: PathBuf, query: &SearchQuery) -> Result<TextSearch, Error> {
    let matcher = build_matcher(query)?;
    let checked_root = root.clone();
    run_blocking(move || local_search::check_root(&checked_root)).await?;
    let (search, match_sender) = TextSearch::new(false);
    let work_sender = match_sender.clone();
    let work = tokio::task::spawn_blocking(move || {
        local_search::search_files(&root, &matcher, &work_sender);
    });
    tokio::spawn(async move {
        if let Err(err) = work.await {
            // a search that failed must not look like one that found no more
            let _ = match_sender.send(Err(Error::Stopped(err))).await;
        }
    });
    Ok(search)
}

/// - Runs blocking file work off the async threads and waits for its answer
/// - The work goes on to its end when the caller stops waiting
///
/// # Arguments
/// - `work`: the file work
///
/// # Returns
/// - what the work returned
///
/// # Errors
/// - the error of the work, or `Error::Stopped` when it panicked or the program is ending
///
/// # Example
/// - Input: a closure that lists a folder
/// - Output: its listing
async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    tokio::task::spawn_blocking(work).await?
}

/// - Runs remote work as a task of its own and waits for its answer
/// - The work goes on to its end when the caller stops waiting, so a closed tab leaves no open file
///   on the server
///
/// # Arguments
/// - `work`: the remote work
///
/// # Returns
/// - what the work returned
///
/// # Errors
/// - the error of the work, or `Error::Stopped` when it panicked or the program is ending
///
/// # Example
/// - Input: the listing of a remote folder
/// - Output: its listing
async fn run_to_end<T: Send + 'static>(
    work: impl Future<Output = Result<T, Error>> + Send + 'static,
) -> Result<T, Error> {
    tokio::spawn(work).await?
}
