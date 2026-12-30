//! file_stream.rs — a file handed out in chunks, with its size known from the start
//! - The reading runs on a task of its own, and stops once the stream is dropped
//! - A stream that ends before or after the size of its stamp is an error, so a half file never
//!   looks whole

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};

use tokio::sync::mpsc;

use crate::{
    EntryPath, Error, Stamp,
    local_folder::open_file,
    remote_folder::{FoundFile, RemoteFolder},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Large enough to move fast, and small enough that progress moves smoothly
pub const STREAM_CHUNK_BYTE_COUNT: usize = 256 * 1024;

/// Chunks that wait for the caller, so a slow caller holds the reading back at 1 MiB
const CHUNK_ROOM: usize = 4;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A file that is read while the caller takes it, and its stamp from before the first byte
#[derive(Debug)]
pub struct FileStream {
    path: String,
    stamp: Stamp,
    read_byte_count: u64,
    chunk_receiver: mpsc::Receiver<Result<Vec<u8>, Error>>,
    is_done: bool,
}

impl FileStream {
    /// - Makes a stream and the sending end that fills it
    /// - The work behind the sending end stops once the stream is dropped
    ///
    /// # Arguments
    /// - `path`: the file, for messages
    /// - `stamp`: what the file was like before the first byte was read
    ///
    /// # Returns
    /// - the stream and its sending end
    ///
    /// # Example
    /// - Input: `a.pdf` with a stamp of 600 KiB
    /// - Output: a stream that gives what the sender sends
    pub(crate) fn new(
        path: &EntryPath,
        stamp: Stamp,
    ) -> (Self, mpsc::Sender<Result<Vec<u8>, Error>>) {
        let (chunk_sender, chunk_receiver) = mpsc::channel(CHUNK_ROOM);
        (
            Self {
                path: path.to_string(),
                stamp,
                read_byte_count: 0,
                chunk_receiver,
                is_done: false,
            },
            chunk_sender,
        )
    }

    /// - Gives the stamp the file had before the first byte was read
    ///
    /// # Returns
    /// - the stamp
    ///
    /// # Example
    /// - Input: a stream of a file with 2 bytes
    /// - Output: a stamp with `byte_count: 2`
    pub fn stamp(&self) -> Stamp {
        self.stamp
    }

    /// - Gives the size of the file, which is the total that progress counts against
    ///
    /// # Returns
    /// - the count of bytes
    ///
    /// # Example
    /// - Input: a stream of a file with 2 bytes
    /// - Output: `2`
    pub fn byte_count(&self) -> u64 {
        self.stamp.byte_count
    }

    /// - Gives the count of bytes handed out so far
    ///
    /// # Returns
    /// - the count of bytes
    ///
    /// # Example
    /// - Input: a stream after its first chunk of 256 KiB
    /// - Output: `262144`
    pub fn read_byte_count(&self) -> u64 {
        self.read_byte_count
    }

    /// - Gives the next chunk of at most `STREAM_CHUNK_BYTE_COUNT` bytes
    /// - After an error or the end it gives `None`
    ///
    /// # Returns
    /// - the chunk, or `None` at the end of the file
    ///
    /// # Errors
    /// - `Error::Changed` when the file ended before or after the size of its stamp
    /// - `Error::TooLarge` when the file grew over the limit
    /// - `Error::ConnectionLost` or another error of the server that stopped the reading
    ///
    /// # Example
    /// - Input: a stream of a file holding `hi`
    /// - Output: `Some(b"hi")`, then `None`
    pub async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, Error> {
        // a stream that ended or failed stays ended
        if self.is_done {
            return Ok(None);
        }
        let outcome = match self.chunk_receiver.recv().await {
            Some(Ok(chunk)) => {
                self.read_byte_count += u64::try_from(chunk.len()).unwrap_or(u64::MAX);
                Ok(Some(chunk))
            }
            Some(Err(err)) => Err(err),
            None if self.read_byte_count == self.stamp.byte_count => Ok(None),
            None => Err(Error::Changed {
                path: self.path.clone(),
            }),
        };
        // a chunk that makes the count pass the stamp shows a file that grew
        let outcome = if self.read_byte_count > self.stamp.byte_count {
            Err(Error::Changed {
                path: self.path.clone(),
            })
        } else {
            outcome
        };
        self.is_done = !matches!(outcome, Ok(Some(_)));
        outcome
    }
}

//////////////////////////////////////////////////////////////////////
// START LOCAL STREAM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads the file in chunks on a blocking thread
/// - Stops when the receiver is gone, at the end, or when the file is over the limit
///
/// # Arguments
/// - `file`: the open file
/// - `max_byte_count`: the largest size to read
/// - `chunk_sender`: where the chunks, or the error that ends the reading, go
/// - `path`: the file, for messages
///
/// # Example
/// - Input: a file of 600 KiB, with a limit of 1 MiB
/// - Output: chunks of 256 KiB, 256 KiB, and 88 KiB
fn sls_read_chunks(
    file: File,
    max_byte_count: u64,
    chunk_sender: &mpsc::Sender<Result<Vec<u8>, Error>>,
    path: &EntryPath,
) {
    // one byte past the limit shows a file that grew since its size was read
    let mut reader = file.take(max_byte_count.saturating_add(1));
    let chunk_size = u64::try_from(STREAM_CHUNK_BYTE_COUNT).unwrap_or(u64::MAX);
    let mut sent_byte_count = 0_u64;
    let mut is_open = true;
    while is_open {
        let mut chunk = Vec::with_capacity(STREAM_CHUNK_BYTE_COUNT);
        let message = match reader.by_ref().take(chunk_size).read_to_end(&mut chunk) {
            Ok(0) => None,
            Ok(read_count) => {
                sent_byte_count += u64::try_from(read_count).unwrap_or(u64::MAX);
                Some(if sent_byte_count > max_byte_count {
                    Err(Error::TooLarge {
                        path: path.to_string(),
                        byte_count: sent_byte_count,
                        max_byte_count,
                    })
                } else {
                    Ok(chunk)
                })
            }
            Err(err) => Some(Err(Error::from_io("read", path, err))),
        };
        is_open = message.is_some_and(|message| {
            let is_chunk = message.is_ok();
            chunk_sender.blocking_send(message).is_ok() && is_chunk
        });
    }
}

/// - Opens an ordinary file of this computer and starts to read it
///
/// # Arguments
/// - `path`: the file, for messages
/// - `full_path`: where it is on this computer
/// - `max_byte_count`: the largest size to read
///
/// # Returns
/// - the stream, with the stamp from before the first byte
///
/// # Errors
/// - `Error::TooLarge` before the first byte when the size is over the limit
/// - `Error::NotFound`, `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
///
/// # Example
/// - Input: `a.pdf` of 600 KiB, with a limit of 1 MiB
/// - Output: a stream with `byte_count` `614400`
pub(crate) async fn start_local_stream(
    path: &EntryPath,
    full_path: PathBuf,
    max_byte_count: u64,
) -> Result<FileStream, Error> {
    let open_path = path.clone();
    let (file, metadata) =
        tokio::task::spawn_blocking(move || open_file(&open_path, &full_path)).await??;
    if metadata.len() > max_byte_count {
        Err(Error::TooLarge {
            path: path.to_string(),
            byte_count: metadata.len(),
            max_byte_count,
        })?;
    }
    let (stream, chunk_sender) = FileStream::new(path, Stamp::from(&metadata));
    let read_path = path.clone();
    // the reading stops by itself when the stream is dropped, so nothing waits for its handle
    drop(tokio::task::spawn_blocking(move || {
        sls_read_chunks(file, max_byte_count, &chunk_sender, &read_path);
    }));
    Ok(stream)
}

//////////////////////////////////////////////////////////////////////
// START REMOTE STREAM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads the file through SFTP, and sends the chunks or the error that ended the reading
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `path`: the file, for messages
/// - `found`: its real path and the stamp from before the first byte
/// - `max_byte_count`: the largest size to read
/// - `chunk_sender`: where the chunks, or the error, go
///
/// # Example
/// - Input: a file of 600 KiB on a server
/// - Output: chunks of 256 KiB, 256 KiB, and 88 KiB
async fn srs_read_chunks(
    remote: Arc<RemoteFolder>,
    path: EntryPath,
    found: FoundFile,
    max_byte_count: u64,
    chunk_sender: mpsc::Sender<Result<Vec<u8>, Error>>,
) {
    let outcome = async {
        let channel = remote.sftp.open().await?;
        let result = channel
            .read_stream(
                Path::new(&found.real_path),
                found.stamp.byte_count,
                max_byte_count,
                &chunk_sender,
            )
            .await;
        remote.sftp.settle(&channel, "read", &path, result).await
    }
    .await;
    if let Err(err) = outcome
        && chunk_sender.send(Err(err)).await.is_err()
    {
        tracing::info!(path = %path, "stream_dropped");
    }
}

/// - Finds the file on the server and starts to read it
///
/// # Arguments
/// - `remote`: the folder on the server
/// - `path`: the file
/// - `max_byte_count`: the largest size to read, which is the caller's own limit
///
/// # Returns
/// - the stream, with the stamp from before the first byte
///
/// # Errors
/// - `Error::TooLarge` before the first byte when the size is over the limit
/// - `Error::NotFound`, `Error::NotAFile`, `Error::NoPermission`, or `Error::Io`
/// - `Error::ConnectionLost` or `Error::ServerRefused`
///
/// # Example
/// - Input: `a.pdf` of 600 KiB, with a limit of 1 MiB
/// - Output: a stream with `byte_count` `614400`
pub(crate) async fn start_remote_stream(
    remote: Arc<RemoteFolder>,
    path: &EntryPath,
    max_byte_count: u64,
) -> Result<FileStream, Error> {
    let found = remote.find_file("read", path).await?;
    if found.stamp.byte_count > max_byte_count {
        Err(Error::TooLarge {
            path: path.to_string(),
            byte_count: found.stamp.byte_count,
            max_byte_count,
        })?;
    }
    let (stream, chunk_sender) = FileStream::new(path, found.stamp);
    // the reading stops by itself when the stream is dropped, so nothing waits for its handle
    drop(tokio::spawn(srs_read_chunks(
        remote,
        path.clone(),
        found,
        max_byte_count,
        chunk_sender,
    )));
    Ok(stream)
}
