//! remote_folder.rs — lists and reads files of a folder on a server
//! - Gives the same results and errors as a folder of this computer
//! - A stamp and a real path come from a script, and names and content come over SFTP

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::OsString,
    os::unix::ffi::{OsStrExt, OsStringExt},
    path::{Path, PathBuf},
};

use futures_util::stream::{self, StreamExt, TryStreamExt};
use russh_sftp::{client::error::Error as SftpError, protocol::FileType};
use ssh_connection::SshConnection;

use crate::{
    Entry, EntryKind, EntryPath, Error, FileContent, FolderListing, Image, MAX_ENTRY_COUNT,
    MAX_IMAGE_BYTE_COUNT, Stamp,
    image_type::detect_image_type,
    server_script::{LOOK_SCRIPT, OPEN_SCRIPT, read_stamp, run_script},
    sftp_manager::SftpManager,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Far above every limit of a caller, so it only stops a server that sends without end
const MAX_REMOTE_BYTE_COUNT: u64 = 64 * 1024 * 1024;

/// Links looked at together; each question is small, so many fit into one round trip
const MAX_CHECK_COUNT: usize = 64;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// An ordinary file on the server, with its links resolved
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FoundFile {
    pub(crate) stamp: Stamp,
    pub(crate) real_path: PathBuf,
}

//////////////////////////////////////////////////////////////////////
// REMOTE FOLDER MANAGER
//////////////////////////////////////////////////////////////////////

/// A folder of a server, held by its real path; it outlives a lost connection
#[derive(Debug)]
pub(crate) struct RemoteFolder {
    pub(crate) connection: SshConnection,
    pub(crate) sftp: SftpManager,
    host: String,
    root: PathBuf,
    root_text: String,
}

impl RemoteFolder {
    /// - Resolves the path on the server, checks that it can be listed, and opens the file transfer
    ///
    /// # Arguments
    /// - `connection`: a connection that is logged in
    /// - `path`: a full path, or one from the home folder with or without `~/`; an empty text is
    ///   the home folder
    ///
    /// # Returns
    /// - the folder
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFolder`, `Error::NoPermission`, or `Error::Io`
    /// - `Error::BadPath` when the path holds a zero byte, or the real path is not UTF-8
    /// - `Error::ConnectionLost`, or `Error::ServerRefused` when the server offers no SFTP
    ///
    /// # Example
    /// - Input: `~/notes`
    /// - Output: the folder `/home/folio/notes`
    pub(crate) async fn open(connection: SshConnection, path: &str) -> Result<Self, Error> {
        let bad_path = || Error::BadPath {
            path: path.to_owned(),
        };
        if path.contains('\0') {
            Err(bad_path())?;
        }
        // the script starts in the home folder, and `./` keeps a name such as `-` from being an option
        let start_path = match path {
            "~" => "./".to_owned(),
            _ if path.starts_with('/') => path.to_owned(),
            _ => format!("./{}", path.strip_prefix("~/").unwrap_or(path)),
        };
        let shown_path = if path.is_empty() { "~" } else { path };
        let [root] = run_script(
            &connection,
            OPEN_SCRIPT,
            &[start_path.as_bytes()],
            "open",
            shown_path,
        )
        .await?;
        let root_text = String::from_utf8(root)
            .ok()
            .filter(|root| root.starts_with('/'))
            .ok_or_else(bad_path)?;
        let sftp = SftpManager::new(connection.clone());
        sftp.open().await?;
        Ok(Self {
            host: connection.address().to_string(),
            connection,
            sftp,
            root: PathBuf::from(&root_text),
            root_text,
        })
    }

    /// - Gives the real path as text
    ///
    /// # Returns
    /// - the path
    ///
    /// # Example
    /// - Input: the folder `/srv/site`
    /// - Output: `/srv/site`
    pub(crate) fn root_path(&self) -> &str {
        &self.root_text
    }

    /// - Gives the address of the server
    ///
    /// # Returns
    /// - the address as the operator wrote it
    ///
    /// # Example
    /// - Input: a folder on `folio@web-01:2222`
    /// - Output: `folio@web-01:2222`
    pub(crate) fn host(&self) -> &str {
        &self.host
    }

    /// - Gives the path of an entry on the server, with links left as they are
    ///
    /// # Arguments
    /// - `path`: the entry
    ///
    /// # Returns
    /// - the full path
    ///
    /// # Example
    /// - Input: `a.md` in the folder `/srv/site`
    /// - Output: `/srv/site/a.md`
    pub(crate) fn full_path(&self, path: &EntryPath) -> PathBuf {
        self.root.join(path.as_str())
    }

    /// - Lists one folder, sorted by name, and marks symbolic links
    /// - Leaves out and counts a name that could lead out of the folder, is not UTF-8, or repeats
    ///
    /// # Arguments
    /// - `path`: the folder
    ///
    /// # Returns
    /// - the listing, of at most `MAX_ENTRY_COUNT` names
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFolder`, `Error::NoPermission`, or `Error::Io`
    /// - `Error::ConnectionLost` or `Error::ServerRefused`
    ///
    /// # Example
    /// - Input: a folder with `b.md` and a link `a` to a folder
    /// - Output: `a` as a folder with `is_link: true`, then `b.md`
    pub(crate) async fn list(&self, path: &EntryPath) -> Result<FolderListing, Error> {
        let full_path = self.full_path(path);
        let channel = self.sftp.open().await?;
        let outcome = channel.read_folder(&full_path, MAX_ENTRY_COUNT).await;
        // SFTP has one answer for a missing folder and for a file in its place
        if matches!(outcome, Err(SftpError::Status(_)))
            && let Ok(Some(target_type)) = channel.target_type(&full_path).await
            && target_type != FileType::Dir
        {
            Err(Error::NotAFolder {
                path: path.to_string(),
            })?;
        }
        let (found_list, is_cut) = self.sftp.settle(&channel, "list", path, outcome).await?;
        let found_count = found_list.len();
        let safe_iter = found_list.into_iter().filter_map(|(name, file_type)| {
            let name = String::from_utf8(name).ok()?;
            path.join(&name).is_ok().then_some((name, file_type))
        });
        let outcome = stream::iter(safe_iter)
            .map(|(name, file_type)| {
                let (channel, link_path) = (&channel, full_path.join(&name));
                async move {
                    let is_link = file_type == FileType::Symlink;
                    let target_type = if is_link {
                        channel.target_type(&link_path).await?
                    } else {
                        Some(file_type)
                    };
                    let kind = match target_type {
                        Some(FileType::Dir) => EntryKind::Folder,
                        Some(FileType::File) => EntryKind::File,
                        _ => EntryKind::Other,
                    };
                    Ok(Entry {
                        name,
                        kind,
                        is_link,
                    })
                }
            })
            .buffered(MAX_CHECK_COUNT)
            .try_collect::<Vec<Entry>>()
            .await;
        let mut entry_list = self.sftp.settle(&channel, "list", path, outcome).await?;
        entry_list.sort_by(|a, b| a.name.cmp(&b.name));
        entry_list.dedup_by(|a, b| a.name == b.name);
        Ok(FolderListing {
            skipped_count: found_count - entry_list.len(),
            entry_list,
            is_cut,
        })
    }

    /// - Reads a whole file up to the limit, through a link if there is one
    ///
    /// # Arguments
    /// - `path`: the file
    /// - `max_byte_count`: the largest size to read
    ///
    /// # Returns
    /// - the bytes and the stamp from before the read
    ///
    /// # Errors
    /// - the errors of `find_file` and `read_found`
    ///
    /// # Example
    /// - Input: `a.md` holding `hi`, with a limit of `1`
    /// - Output: `Error::TooLarge` with `byte_count: 2`
    pub(crate) async fn read_file(
        &self,
        path: &EntryPath,
        max_byte_count: u64,
    ) -> Result<FileContent, Error> {
        let found = self.find_file("read", path).await?;
        self.read_found(path, found, max_byte_count).await
    }

    /// - Reads a picture, for a Markdown file that may be hostile
    /// - Resolves links first, then refuses a place outside the folder and a file that is no picture
    ///
    /// # Arguments
    /// - `path`: the picture
    ///
    /// # Returns
    /// - the kind of picture and its bytes
    ///
    /// # Errors
    /// - `Error::OutsideFolder` or `Error::NotAnImage`, and the errors of `read_file`
    ///
    /// # Example
    /// - Input: `a.png`, a link to `/home/folio/.ssh/id_ed25519`
    /// - Output: `Error::OutsideFolder`
    pub(crate) async fn read_image(&self, path: &EntryPath) -> Result<Image, Error> {
        let found = self.find_file("read", path).await?;
        if !found.real_path.starts_with(&self.root) {
            Err(Error::OutsideFolder {
                path: path.to_string(),
            })?;
        }
        let content = self
            .read_found(path, found, MAX_IMAGE_BYTE_COUNT)
            .await?
            .content;
        let image_type = detect_image_type(&content).ok_or_else(|| Error::NotAnImage {
            path: path.to_string(),
        })?;
        Ok(Image {
            image_type,
            content,
        })
    }

    /// - Gives the present stamp of a file, through a link if there is one
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the stamp, or `None` when no file is there
    ///
    /// # Errors
    /// - `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
    /// - `Error::ConnectionLost` or `Error::ServerRefused`
    ///
    /// # Example
    /// - Input: a name that does not exist
    /// - Output: `Ok(None)`
    pub(crate) async fn stamp(&self, path: &EntryPath) -> Result<Option<Stamp>, Error> {
        match self.find_file("check", path).await {
            Ok(found) => Ok(Some(found.stamp)),
            // A parent that is now a file means the same: nothing is at this path
            Err(Error::NotFound { .. } | Error::NotAFolder { .. }) => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// - Resolves the links of a file and takes its stamp, in one command
    ///
    /// # Arguments
    /// - `action`: the verb of an error message, such as `read`
    /// - `path`: the file
    ///
    /// # Returns
    /// - the stamp and the real path
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NotAFile`, `Error::NotAFolder`, `Error::NoPermission`, or
    ///   `Error::Io`
    /// - `Error::ConnectionLost` or `Error::ServerRefused`
    ///
    /// # Example
    /// - Input: `a.md`, a link to `/srv/b.md`
    /// - Output: the stamp and the path of `/srv/b.md`
    pub(crate) async fn find_file(
        &self,
        action: &'static str,
        path: &EntryPath,
    ) -> Result<FoundFile, Error> {
        let [stamp, real_path] = run_script(
            &self.connection,
            LOOK_SCRIPT,
            &[self.full_path(path).as_os_str().as_bytes()],
            action,
            path,
        )
        .await?;
        Ok(FoundFile {
            stamp: read_stamp(&stamp).map_err(|err| Error::from_io(action, path, err))?,
            real_path: PathBuf::from(OsString::from_vec(real_path)),
        })
    }

    /// - Reads a found file up to the limit
    ///
    /// # Arguments
    /// - `path`: the file, for messages
    /// - `found`: its real path, and the stamp from before the read
    /// - `max_byte_count`: the largest size to read
    ///
    /// # Returns
    /// - the bytes and the stamp
    ///
    /// # Errors
    /// - `Error::TooLarge` when the file is, or grows, over the limit
    /// - `Error::NotFound`, `Error::NoPermission`, `Error::Io`, `Error::ConnectionLost`, or
    ///   `Error::ServerRefused`
    ///
    /// # Example
    /// - Input: a found file holding `hi`, with a limit of `10`
    /// - Output: the bytes `hi`, and its stamp
    async fn read_found(
        &self,
        path: &EntryPath,
        found: FoundFile,
        max_byte_count: u64,
    ) -> Result<FileContent, Error> {
        let max_byte_count = max_byte_count.min(MAX_REMOTE_BYTE_COUNT);
        let check_size = |byte_count: u64| {
            if byte_count > max_byte_count {
                Err(Error::TooLarge {
                    path: path.to_string(),
                    byte_count,
                    max_byte_count,
                })
            } else {
                Ok(())
            }
        };
        let FoundFile { stamp, real_path } = found;
        check_size(stamp.byte_count)?;
        let channel = self.sftp.open().await?;
        let outcome = channel
            .read_file(Path::new(&real_path), stamp.byte_count, max_byte_count)
            .await;
        let content = self.sftp.settle(&channel, "read", path, outcome).await?;
        check_size(u64::try_from(content.len()).unwrap_or(u64::MAX))?;
        Ok(FileContent { content, stamp })
    }
}
