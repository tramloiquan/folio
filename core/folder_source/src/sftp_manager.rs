//! sftp_manager.rs — the file transfer session of a remote folder
//! - Holds one SFTP session per login, and opens a new one after a reconnect
//! - Puts limits on everything the server sends, whatever sizes it claims
//! - Remembers files that a lost save left on the server, and deletes them when it answers again

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fmt::{self, Debug, Display, Formatter},
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    sync::{Arc, MutexGuard, PoisonError},
};

use futures_util::stream::{self, StreamExt, TryStreamExt};
use russh_sftp::{
    client::{Config, RawSftpSession, error::Error as SftpError, rawsession::SftpResult},
    protocol::{FileAttributes, FileType, OpenFlags, SftpHandle, StatusCode},
};
use ssh_connection::{
    ConnectionState, FileTransfer, REQUEST_TIME_LIMIT, SshConnection, TransferSession,
};
use tokio::sync::{Mutex, mpsc};

use crate::{Error, STREAM_CHUNK_BYTE_COUNT};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The largest piece that every SFTP server takes
const CHUNK_BYTE_COUNT: u16 = 32 * 1024;

/// - Pieces of one file under way together: 512 KiB
/// - A slow line of 20 KB/s still moves them within the time limit of one request
const MAX_REQUEST_COUNT: usize = 16;

/// The largest packet that OpenSSH sends; a longer one is no answer
const MAX_PACKET_BYTE_COUNT: u32 = 256 * 1024;

/// The longest name on Linux; a longer one is not kept
const MAX_NAME_BYTE_COUNT: usize = 255;

/// The version of the protocol that OpenSSH speaks
const SFTP_VERSION: u32 = 3;

/// The server names this at the start when it can flush a file
const FSYNC_EXTENSION: &str = "fsync@openssh.com";

/// Completes the message of `Error::ServerRefused`; text of a start-up file breaks the protocol
const TRANSFER_REFUSED: &str =
    "run a file transfer, which needs SFTP and start-up files that print nothing";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One open SFTP session
pub(crate) struct SftpChannel {
    raw: RawSftpSession,
    has_fsync: bool,
}

impl Debug for SftpChannel {
    /// - Writes the name of the type, since the session of the library has no text of its own
    ///
    /// # Arguments
    /// - `formatter`: where the text goes
    ///
    /// # Returns
    /// - whether the text was written
    ///
    /// # Errors
    /// - the error of the formatter
    ///
    /// # Example
    /// - Input: a session with a server that can flush
    /// - Output: `SftpChannel { has_fsync: true, .. }`
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SftpChannel")
            .field("has_fsync", &self.has_fsync)
            .finish_non_exhaustive()
    }
}

impl SftpChannel {
    /// - Lists the names of a folder with their types, up to a limit
    /// - A link has the type of a link here
    ///
    /// # Arguments
    /// - `path`: the folder
    /// - `max_entry_count`: how many names to keep
    ///
    /// # Returns
    /// - the names as the server sent them, and whether there were more
    /// - a name that is too long comes as an empty one, which no caller accepts
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: `/srv/site` with the file `a.md`
    /// - Output: `a.md` as a file, and `false`
    pub(crate) async fn read_folder(
        &self,
        path: &Path,
        max_entry_count: usize,
    ) -> SftpResult<(Vec<(Vec<u8>, FileType)>, bool)> {
        let handle = self.raw.opendir(path.to_owned()).await?.handle;
        let outcome = self.collect_names(&handle, max_entry_count).await;
        self.finish(handle, outcome).await
    }

    /// - Says what a path leads to, through a link if there is one
    ///
    /// # Arguments
    /// - `path`: the path
    ///
    /// # Returns
    /// - the type, or `None` for a link that leads nowhere or to a hidden place
    ///
    /// # Errors
    /// - an error of the session, and never a refusal of the server
    ///
    /// # Example
    /// - Input: a link to `/srv`
    /// - Output: `Some(FileType::Dir)`
    pub(crate) async fn target_type(&self, path: &Path) -> SftpResult<Option<FileType>> {
        match self.raw.stat(path.to_owned()).await {
            Ok(answer) => Ok(Some(answer.attrs.file_type())),
            Err(SftpError::Status(_)) => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// - Reads a file to its end, or until it is over the limit
    ///
    /// # Arguments
    /// - `path`: the file
    /// - `expected_byte_count`: its size at the last look, which only sets the pace
    /// - `max_byte_count`: the largest size the caller takes
    ///
    /// # Returns
    /// - the content; one that is longer than the limit is not whole
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: a file holding `hi`
    /// - Output: the bytes `hi`
    pub(crate) async fn read_file(
        &self,
        path: &Path,
        expected_byte_count: u64,
        max_byte_count: u64,
    ) -> SftpResult<Vec<u8>> {
        let handle = self
            .raw
            .open(path.to_owned(), OpenFlags::READ, FileAttributes::empty())
            .await?
            .handle;
        let outcome = self
            .read_pieces(&handle, expected_byte_count, max_byte_count)
            .await;
        self.finish(handle, outcome).await
    }

    /// - Makes a new file, fills it, and has it written to the disk of the server
    /// - Refuses a path at which anything sits, a link included
    ///
    /// # Arguments
    /// - `path`: the new file
    /// - `mode`: its mode, which the server narrows by its mask
    /// - `content`: the whole content
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: `/srv/.folio-x7Kd02LmPq9a.tmp`, `0o600`, and the bytes `new`
    /// - Output: a file with 3 bytes
    pub(crate) async fn write_new(&self, path: &Path, mode: u32, content: &[u8]) -> SftpResult<()> {
        let attributes = FileAttributes {
            permissions: Some(mode),
            ..FileAttributes::empty()
        };
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let handle = self
            .raw
            .open(path.to_owned(), flags, attributes)
            .await?
            .handle;
        let outcome = async {
            self.write_pieces(&handle, content).await?;
            self.flush(&handle).await
        }
        .await;
        self.finish(handle, outcome).await
    }

    /// - Opens an existing file for writing, with its content untouched
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the open file, for `write_over` or `close` of this same session
    ///
    /// # Errors
    /// - the error of the request
    ///
    /// # Example
    /// - Input: `/srv/a.md`
    /// - Output: a handle
    pub(crate) async fn open_existing(&self, path: &Path) -> SftpResult<SftpHandle> {
        self.raw
            .open(path.to_owned(), OpenFlags::WRITE, FileAttributes::empty())
            .await
            .map(|answer| answer.handle)
    }

    /// - Writes over the content of an open file, and has it written to the disk of the server
    /// - Cuts the file to its new length after the writing, so it is never empty on the way
    ///
    /// # Arguments
    /// - `handle`: the open file, which is closed in any case
    /// - `content`: the whole new content
    ///
    /// # Errors
    /// - the error of the request that failed, and then the file can be half written
    ///
    /// # Example
    /// - Input: a file holding `old text`, and the bytes `new`
    /// - Output: the file holds `new`
    pub(crate) async fn write_over(&self, handle: SftpHandle, content: &[u8]) -> SftpResult<()> {
        let outcome = async {
            self.write_pieces(&handle, content).await?;
            let length = FileAttributes {
                size: u64::try_from(content.len()).ok(),
                ..FileAttributes::empty()
            };
            self.raw.fsetstat(handle.clone(), length).await?;
            self.flush(&handle).await
        }
        .await;
        self.finish(handle, outcome).await
    }

    /// - Closes an open file
    ///
    /// # Arguments
    /// - `handle`: the open file
    ///
    /// # Errors
    /// - the error of the request; some disks report a failed write only here
    ///
    /// # Example
    /// - Input: a file that turned out to be changed
    /// - Output: the server lets it go
    pub(crate) async fn close(&self, handle: SftpHandle) -> SftpResult<()> {
        self.raw.close(handle).await.map(drop)
    }

    /// - Has the names of a folder written to the disk of the server
    ///
    /// # Arguments
    /// - `path`: the folder
    ///
    /// # Errors
    /// - the error of the request; a server need not allow this for a folder
    ///
    /// # Example
    /// - Input: the folder of a file that was just replaced
    /// - Output: the new file survives a power cut of the server
    pub(crate) async fn flush_folder(&self, path: &Path) -> SftpResult<()> {
        let handle = self
            .raw
            .open(path.to_owned(), OpenFlags::READ, FileAttributes::empty())
            .await?
            .handle;
        let outcome = self.flush(&handle).await;
        self.finish(handle, outcome).await
    }

    /// - Closes a file after its work, and gives the first error of the two
    ///
    /// # Arguments
    /// - `handle`: the open file or folder
    /// - `outcome`: how the work ended
    ///
    /// # Returns
    /// - what the work gave
    ///
    /// # Errors
    /// - the error of the work, or of the closing
    ///
    /// # Example
    /// - Input: a read that failed
    /// - Output: the error of the read, with the file closed
    async fn finish<T>(&self, handle: SftpHandle, outcome: SftpResult<T>) -> SftpResult<T> {
        let closing = self.close(handle).await;
        let value = outcome?;
        closing.map(|()| value)
    }

    /// - Collects the names of an open folder up to a limit
    /// - Counts every name the server sends, so one that repeats `.` for ever also ends
    ///
    /// # Arguments
    /// - `handle`: the open folder
    /// - `max_entry_count`: how many names to keep
    ///
    /// # Returns
    /// - the names, and whether there were more
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: a folder that the server lists with `.`, `..`, and `a.md`
    /// - Output: `a.md`, and `false`
    async fn collect_names(
        &self,
        handle: &SftpHandle,
        max_entry_count: usize,
    ) -> SftpResult<(Vec<(Vec<u8>, FileType)>, bool)> {
        let mut found_list = Vec::new();
        let mut seen_count = 0;
        let mut is_open = true;
        // the names `.` and `..` come on top of the limit
        while is_open && seen_count <= max_entry_count + 2 {
            let name_list = match self.raw.readdir(handle.clone()).await {
                Ok(answer) => answer.files,
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    Vec::new()
                }
                Err(err) => Err(err)?,
            };
            is_open = !name_list.is_empty();
            seen_count += name_list.len();
            found_list.extend(name_list.into_iter().filter_map(|file| {
                let file_type = file.attrs.file_type();
                match file.filename.into_bytes() {
                    name if name.len() > MAX_NAME_BYTE_COUNT => Some((Vec::new(), file_type)),
                    name if name == b"." || name == b".." => None,
                    name => Some((name, file_type)),
                }
            }));
        }
        let is_cut = is_open || found_list.len() > max_entry_count;
        found_list.truncate(max_entry_count);
        Ok((found_list, is_cut))
    }

    /// - Reads the pieces of an open file in their order, several at a time
    ///
    /// # Arguments
    /// - `handle`: the open file
    /// - `expected_byte_count`: its size at the last look, so that a small file takes few requests
    /// - `max_byte_count`: the size at which to stop
    ///
    /// # Returns
    /// - the content up to the first piece that is not full, or that passes the limit
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: a file of 40 KB
    /// - Output: 40 KB, read with two requests
    async fn read_pieces(
        &self,
        handle: &SftpHandle,
        expected_byte_count: u64,
        max_byte_count: u64,
    ) -> SftpResult<Vec<u8>> {
        let piece_count = usize::try_from(expected_byte_count / u64::from(CHUNK_BYTE_COUNT))
            .unwrap_or(MAX_REQUEST_COUNT)
            .saturating_add(1)
            .min(MAX_REQUEST_COUNT);
        let offset_iter = (0..u64::MAX).step_by(CHUNK_BYTE_COUNT.into());
        let mut piece_stream = stream::iter(offset_iter)
            .map(|offset| self.read_piece(handle, offset))
            .buffered(piece_count);
        let mut content = Vec::new();
        let mut is_open = true;
        while is_open && let Some(piece) = piece_stream.next().await {
            let piece = piece?;
            content.extend_from_slice(&piece);
            is_open = piece.len() == usize::from(CHUNK_BYTE_COUNT)
                && u64::try_from(content.len()).unwrap_or(u64::MAX) <= max_byte_count;
        }
        Ok(content)
    }

    /// - Reads a file and hands it out in chunks as it arrives, until its end
    /// - Stops early when the receiver is gone, or when the file is longer than the limit
    ///
    /// # Arguments
    /// - `path`: the file
    /// - `expected_byte_count`: its size, which sets how many requests go out at once
    /// - `max_byte_count`: the count of bytes after which the reading stops
    /// - `chunk_sender`: where each chunk of `STREAM_CHUNK_BYTE_COUNT` goes, the last one shorter
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: a file of 600 KiB
    /// - Output: chunks of 256 KiB, 256 KiB, and 88 KiB
    pub(crate) async fn read_stream(
        &self,
        path: &Path,
        expected_byte_count: u64,
        max_byte_count: u64,
        chunk_sender: &mpsc::Sender<Result<Vec<u8>, Error>>,
    ) -> SftpResult<()> {
        let handle = self
            .raw
            .open(path.to_owned(), OpenFlags::READ, FileAttributes::empty())
            .await?
            .handle;
        let outcome = self
            .stream_pieces(&handle, expected_byte_count, max_byte_count, chunk_sender)
            .await;
        self.finish(handle, outcome).await
    }

    /// - Sends the pieces of an open file as chunks, several requests at a time
    ///
    /// # Arguments
    /// - `handle`: the open file
    /// - `expected_byte_count`: its size
    /// - `max_byte_count`: the count of bytes after which the reading stops
    /// - `chunk_sender`: where the chunks go
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: a file of 40 KB
    /// - Output: one chunk of 40 KB
    async fn stream_pieces(
        &self,
        handle: &SftpHandle,
        expected_byte_count: u64,
        max_byte_count: u64,
        chunk_sender: &mpsc::Sender<Result<Vec<u8>, Error>>,
    ) -> SftpResult<()> {
        let piece_count = usize::try_from(expected_byte_count / u64::from(CHUNK_BYTE_COUNT))
            .unwrap_or(MAX_REQUEST_COUNT)
            .saturating_add(1)
            .min(MAX_REQUEST_COUNT);
        let offset_iter = (0..u64::MAX).step_by(CHUNK_BYTE_COUNT.into());
        let mut piece_stream = stream::iter(offset_iter)
            .map(|offset| self.read_piece(handle, offset))
            .buffered(piece_count);
        let mut chunk = Vec::with_capacity(STREAM_CHUNK_BYTE_COUNT);
        let mut sent_byte_count = 0_u64;
        let mut is_open = true;
        while is_open && let Some(piece) = piece_stream.next().await {
            let piece = piece?;
            is_open = piece.len() == usize::from(CHUNK_BYTE_COUNT);
            chunk.extend_from_slice(&piece);
            if !chunk.is_empty() && (chunk.len() >= STREAM_CHUNK_BYTE_COUNT || !is_open) {
                sent_byte_count += u64::try_from(chunk.len()).unwrap_or(u64::MAX);
                let is_taken = chunk_sender
                    .send(Ok(std::mem::take(&mut chunk)))
                    .await
                    .is_ok();
                is_open = is_open && is_taken && sent_byte_count <= max_byte_count;
            }
        }
        Ok(())
    }

    /// - Reads one piece whole, however the server splits it
    ///
    /// # Arguments
    /// - `handle`: the open file
    /// - `offset`: where the piece starts
    ///
    /// # Returns
    /// - the piece; one shorter than `CHUNK_BYTE_COUNT` ends the file
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: offset `0` in a file holding `hi`
    /// - Output: the bytes `hi`
    async fn read_piece(&self, handle: &SftpHandle, offset: u64) -> SftpResult<Vec<u8>> {
        let mut piece = Vec::new();
        let mut wanted_count = u32::from(CHUNK_BYTE_COUNT);
        while wanted_count > 0 {
            let position = offset + u64::from(u32::from(CHUNK_BYTE_COUNT) - wanted_count);
            let data = match self.raw.read(handle.clone(), position, wanted_count).await {
                Ok(answer) => answer.data,
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    Vec::new()
                }
                Err(err) => Err(err)?,
            };
            if data.is_empty() {
                break;
            }
            // a server that sends more than it was asked for does not speak the protocol
            wanted_count = u32::try_from(data.len())
                .ok()
                .and_then(|count| wanted_count.checked_sub(count))
                .ok_or(SftpError::UnexpectedPacket)?;
            piece.extend_from_slice(&data);
        }
        Ok(piece)
    }

    /// - Writes the content in pieces, several at a time
    ///
    /// # Arguments
    /// - `handle`: the open file
    /// - `content`: the whole content
    ///
    /// # Errors
    /// - the error of the request that failed
    ///
    /// # Example
    /// - Input: 40 KB
    /// - Output: two requests
    async fn write_pieces(&self, handle: &SftpHandle, content: &[u8]) -> SftpResult<()> {
        stream::iter((0..content.len()).step_by(CHUNK_BYTE_COUNT.into()))
            .map(|start| {
                let end = content.len().min(start + usize::from(CHUNK_BYTE_COUNT));
                let piece = content[start..end].to_vec();
                let offset = u64::try_from(start).unwrap_or(u64::MAX);
                self.raw.write(handle.clone(), offset, piece)
            })
            .buffered(MAX_REQUEST_COUNT)
            .try_for_each(|_| async { Ok(()) })
            .await
    }

    /// - Flushes an open file, when the server can
    ///
    /// # Arguments
    /// - `handle`: the open file or folder
    ///
    /// # Errors
    /// - the error of the request
    ///
    /// # Example
    /// - Input: a file on a server that names no `fsync@openssh.com`
    /// - Output: nothing happens
    async fn flush(&self, handle: &SftpHandle) -> SftpResult<()> {
        if self.has_fsync {
            self.raw.fsync(handle.clone()).await?;
        }
        Ok(())
    }
}

/// The present SFTP session, and the SSH session that carries it
#[derive(Debug)]
struct OpenTransfer {
    channel: Arc<SftpChannel>,
    session: TransferSession,
}

//////////////////////////////////////////////////////////////////////
// SFTP MANAGER
//////////////////////////////////////////////////////////////////////

/// The file transfer of one remote folder, through every login of its connection
#[derive(Debug)]
pub(crate) struct SftpManager {
    connection: SshConnection,
    transfer: Mutex<Option<OpenTransfer>>,
    leftover_list: std::sync::Mutex<Vec<PathBuf>>,
}

impl SftpManager {
    /// - Prepares a file transfer; nothing reaches the server yet
    ///
    /// # Arguments
    /// - `connection`: the connection to the server
    ///
    /// # Returns
    /// - a manager without a session
    ///
    /// # Example
    /// - Input: the connection of a window
    /// - Output: a manager that opens its session at the first request
    pub(crate) fn new(connection: SshConnection) -> Self {
        Self {
            connection,
            transfer: Mutex::new(None),
            leftover_list: std::sync::Mutex::default(),
        }
    }

    /// - Gives the present SFTP session, or opens one, also after a new login
    /// - A new session first deletes what a lost save left
    ///
    /// # Returns
    /// - the session; one that breaks later is replaced at the next call
    ///
    /// # Errors
    /// - `Error::ConnectionLost` without a login
    /// - `Error::ServerRefused` when the server offers no SFTP, or prints text into it
    /// - `Error::Io` when the SSH program cannot be started
    ///
    /// # Example
    /// - Input: the first list after a reconnect
    /// - Output: a new session
    pub(crate) async fn open(&self) -> Result<Arc<SftpChannel>, Error> {
        let mut transfer = self.transfer.lock().await;
        let present = transfer
            .as_ref()
            .filter(|present| present.session.is_current())
            .map(|present| Arc::clone(&present.channel));
        match present {
            Some(channel) => Ok(channel),
            None => {
                // the session of an old login ends here
                *transfer = None;
                let opened = self.open_transfer().await?;
                let channel = Arc::clone(&opened.channel);
                *transfer = Some(opened);
                drop(transfer);
                self.delete_through(&channel).await;
                Ok(channel)
            }
        }
    }

    /// - Turns the outcome of a request into the crate's error, and gives up a session that broke
    ///
    /// # Arguments
    /// - `channel`: the session of the request
    /// - `action`: the verb of an error message, such as `read`
    /// - `path`: the path of an error message
    /// - `outcome`: how the request ended
    ///
    /// # Returns
    /// - what the request gave
    ///
    /// # Errors
    /// - `Error::NotFound`, `Error::NoPermission`, or `Error::Io` when the server refused
    /// - `Error::ConnectionLost` when the connection ended, or when no answer came in time
    /// - `Error::ServerRefused` when only the file transfer ended
    ///
    /// # Example
    /// - Input: a read that took longer than `REQUEST_TIME_LIMIT`
    /// - Output: `Error::ConnectionLost`, and the connection is given up
    pub(crate) async fn settle<T>(
        &self,
        channel: &Arc<SftpChannel>,
        action: &'static str,
        path: impl Display,
        outcome: SftpResult<T>,
    ) -> Result<T, Error> {
        match outcome {
            Ok(value) => Ok(value),
            Err(SftpError::Status(status)) => {
                let cause = match status.status_code {
                    StatusCode::NoSuchFile => ErrorKind::NotFound.into(),
                    StatusCode::PermissionDenied => ErrorKind::PermissionDenied.into(),
                    _ => io::Error::other("the server reported a failure"),
                };
                Err(Error::from_io(action, path, cause))
            }
            Err(err) => Err(self.explain_end(channel, &err).await),
        }
    }

    /// - Remembers a file of Folio that must not stay on the server
    ///
    /// # Arguments
    /// - `path`: the file, which may be gone already
    ///
    /// # Example
    /// - Input: the waiting file of a save during which the connection dropped
    /// - Output: the next session deletes it
    pub(crate) fn add_leftover(&self, path: PathBuf) {
        self.lock_leftovers().push(path);
    }

    /// - Deletes the remembered files, if the server can be reached
    /// - Without a connection they stay remembered, and the next session deletes them
    ///
    /// # Example
    /// - Input: a save that was given up before its swap
    /// - Output: its waiting file is gone
    pub(crate) async fn delete_leftovers(&self) {
        // the error belongs to the next request of a caller, who sees it then
        if let Ok(channel) = self.open().await {
            self.delete_through(&channel).await;
        }
    }

    /// - Locks the remembered files
    /// - A lock left by a panic is still good, since each change is complete on its own
    ///
    /// # Returns
    /// - the files
    ///
    /// # Example
    /// - Input: a folder in which every save ended well
    /// - Output: an empty list
    fn lock_leftovers(&self) -> MutexGuard<'_, Vec<PathBuf>> {
        self.leftover_list
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// - Opens an SSH session for a file transfer, and greets the SFTP server in it
    ///
    /// # Returns
    /// - the session
    ///
    /// # Errors
    /// - the errors of `open`
    ///
    /// # Example
    /// - Input: a server with OpenSSH
    /// - Output: a session that can flush
    async fn open_transfer(&self) -> Result<OpenTransfer, Error> {
        let FileTransfer { stream, session } = self
            .connection
            .open_file_transfer()
            .await
            .map_err(|err| Error::from_connection(TRANSFER_REFUSED, err))?;
        let raw = RawSftpSession::new_with_config(
            stream,
            Config {
                max_packet_len: MAX_PACKET_BYTE_COUNT,
                request_timeout_secs: REQUEST_TIME_LIMIT.as_secs(),
                ..Config::default()
            },
        );
        match raw.init().await {
            Ok(greeting) if greeting.version == SFTP_VERSION => Ok(OpenTransfer {
                channel: Arc::new(SftpChannel {
                    raw,
                    has_fsync: greeting.extensions.contains_key(FSYNC_EXTENSION),
                }),
                session,
            }),
            outcome => {
                if matches!(outcome, Err(SftpError::Timeout)) && session.is_current() {
                    self.connection.report_lost();
                }
                drop(raw);
                Err(Error::from_connection(
                    TRANSFER_REFUSED,
                    session.end_reason().await,
                ))
            }
        }
    }

    /// - Deletes the remembered files through an open session
    /// - Keeps those that got no answer, and gives up on those the server refuses to delete
    ///
    /// # Arguments
    /// - `channel`: the session
    ///
    /// # Example
    /// - Input: one waiting file that was renamed before the connection dropped
    /// - Output: nothing is deleted, and nothing is remembered
    async fn delete_through(&self, channel: &SftpChannel) {
        let path_list = std::mem::take(&mut *self.lock_leftovers());
        for path in path_list {
            match channel.raw.remove(path.clone()).await {
                Ok(_) => tracing::info!(path = %path.display(), "leftover_deleted"),
                Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {}
                Err(SftpError::Status(_)) => {
                    tracing::warn!(path = %path.display(), "leftover_not_deleted");
                }
                Err(_) => self.add_leftover(path),
            }
        }
    }

    /// - Says why a session broke, and makes room for a new one
    /// - A request without an answer ends the login that it belongs to, and never a newer one
    ///
    /// # Arguments
    /// - `channel`: the broken session, which another request may have reported already
    /// - `err`: how the request failed
    ///
    /// # Returns
    /// - `Error::ConnectionLost`, or `Error::ServerRefused` when the login still stands
    ///
    /// # Example
    /// - Input: the server ended its SFTP program
    /// - Output: `Error::ServerRefused`, and the next call opens a new session
    async fn explain_end(&self, channel: &Arc<SftpChannel>, err: &SftpError) -> Error {
        let mut transfer = self.transfer.lock().await;
        let broken = transfer.take_if(|present| Arc::ptr_eq(&present.channel, channel));
        let host = self.connection.address().host().to_owned();
        match broken {
            Some(OpenTransfer { session, .. }) => {
                if matches!(err, SftpError::Timeout) && session.is_current() {
                    self.connection.report_lost();
                }
                Error::from_connection(TRANSFER_REFUSED, session.end_reason().await)
            }
            None if self.connection.state() == ConnectionState::Connected => Error::ServerRefused {
                host,
                action: TRANSFER_REFUSED,
            },
            None => Error::ConnectionLost { host },
        }
    }
}
