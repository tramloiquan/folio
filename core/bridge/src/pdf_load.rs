//! pdf_load.rs — the PDF files that a window loads, and the requests about a PDF
//! - The page asks for each piece, so it sets the pace, and the file is read a little ahead of it
//! - Dropping a load stops the reading, however slow the server is

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::sync::Arc;

use tokio::{
    sync::{Mutex as AsyncMutex, mpsc},
    task::JoinSet,
};

use folder_source::FileStream;

use crate::{
    bridge::Bridge,
    call_error::CallError,
    contract::{EntryArgs, PdfArgs, PdfChunk, PdfMessage},
    requests::{Reply, find_entry},
    streams::StreamSink,
    window::Window,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The page holds the whole file while its tab is open, so a larger one is for the web browser
const MAX_LOADED_PDF_BYTE_COUNT: u64 = 256 * 1024 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A piece of the file, or the error that ended the load
pub(crate) type PdfPiece = Result<(PdfChunk, Vec<u8>), CallError>;

/// The load of one PDF; dropping it stops the reading, and ends a request that waits for a piece
pub(crate) struct PdfLoad {
    pub(crate) number: u32,
    /// The stream that `close_stream` names to stop the load
    pub(crate) stream_number: u32,
    piece_receiver: Arc<AsyncMutex<mpsc::Receiver<PdfPiece>>>,
    #[expect(dead_code, reason = "held only because dropping it stops the load")]
    task: JoinSet<()>,
}

//////////////////////////////////////////////////////////////////////
// PDF LOAD MANAGER
//////////////////////////////////////////////////////////////////////

impl PdfLoad {
    /// - Starts to read a file ahead of the page
    /// - Needs a running tokio runtime
    ///
    /// # Arguments
    /// - `number`: the number that no other load of this run has
    /// - `stream_number`: the stream of the page
    /// - `stream`: the file
    ///
    /// # Returns
    /// - the load, whose pieces wait for the page
    ///
    /// # Example
    /// - Input: a PDF of 600 KiB
    /// - Output: a load that gives three pieces, and then the end
    pub(crate) fn new(number: u32, stream_number: u32, stream: FileStream) -> Self {
        // The stream reads ahead by itself, so one more piece is enough here
        let (piece_sender, piece_receiver) = mpsc::channel(1);
        let mut task = JoinSet::new();
        task.spawn(carry_pieces(stream, piece_sender));
        Self {
            number,
            stream_number,
            piece_receiver: Arc::new(AsyncMutex::new(piece_receiver)),
            task,
        }
    }

    /// - Gives the place where the pieces arrive, so a request can wait there without holding the
    ///   window
    ///
    /// # Returns
    /// - the receiver, which ends once the load is dropped
    ///
    /// # Example
    /// - Input: a load that just started
    /// - Output: a receiver whose first piece holds the first 256 KiB
    pub(crate) fn pieces(&self) -> Arc<AsyncMutex<mpsc::Receiver<PdfPiece>>> {
        Arc::clone(&self.piece_receiver)
    }
}

//////////////////////////////////////////////////////////////////////
// CARRY PIECES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Hands each piece of the file over, until the end, an error, or the end of the load
/// - The top future of its task, so an error of the file becomes a piece here
///
/// # Arguments
/// - `stream`: the file
/// - `piece_sender`: where the pieces go
///
/// # Example
/// - Input: a file that another program cuts short while it is read
/// - Output: some pieces, and then `changed_while_read`
async fn carry_pieces(mut stream: FileStream, piece_sender: mpsc::Sender<PdfPiece>) {
    let mut is_open = true;
    while is_open {
        let piece = match stream.next_chunk().await {
            Ok(chunk) => {
                let head = PdfChunk {
                    read_byte_count: stream.read_byte_count(),
                    is_whole: chunk.is_none(),
                };
                Ok((head, chunk.unwrap_or_default()))
            }
            Err(err) => Err(CallError::from(err)),
        };
        let is_last = piece.as_ref().map_or(true, |(head, _)| head.is_whole);
        is_open = piece_sender.send(piece).await.is_ok() && !is_last;
    }
}

//////////////////////////////////////////////////////////////////////
// PDF REQUESTS
//////////////////////////////////////////////////////////////////////

/// - Starts to load a PDF of the open folder
/// - What the file holds is not checked, since the viewer says it better than its first bytes
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `args`: the file
/// - `sink`: the stream that says how large the file is
///
/// # Errors
/// - the errors of `find_entry`, also when the window left the folder meanwhile
/// - `CallError::TooLarge`, `CallError::NotFound`, `CallError::NotAFile`, or another error of
///   opening the file
///
/// # Example
/// - Input: `paper.pdf` of 600 KiB
/// - Output: the page gets `started` with `byte_count: 614400`
pub(crate) async fn load_pdf(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    sink: StreamSink<PdfMessage>,
) -> Result<(), CallError> {
    let (folder, path) = find_entry(window, &args)?;
    let stream = folder
        .source
        .read_stream(&path, MAX_LOADED_PDF_BYTE_COUNT)
        .await?;
    let pdf_number = bridge.next_pdf_number();
    let byte_count = stream.byte_count();
    let pdf = PdfLoad::new(pdf_number, sink.number(), stream);
    window.add_pdf(args.folder_number, pdf)?;
    sink.send(&PdfMessage::Started {
        pdf_number,
        byte_count,
    });
    Ok(())
}

/// - Hands over the next piece of a PDF, and forgets the load once it has ended
///
/// # Arguments
/// - `window`: the window that called
/// - `args`: the load
///
/// # Returns
/// - how much was handed over so far, and the piece, which is empty at the end
///
/// # Errors
/// - `CallError::PdfGone` for the load of another window, and for one that ended or was closed,
///   also while this call waits
/// - `CallError::ChangedWhileRead`, `CallError::ConnectionLost`, or another error of the file
///
/// # Example
/// - Input: the first call for a PDF of 600 KiB
/// - Output: `read_byte_count: 262144`, and as many bytes
pub(crate) async fn read_pdf_chunk(
    _: &Bridge,
    window: &Window,
    args: PdfArgs,
    (): (),
) -> Reply<PdfChunk, Vec<u8>> {
    let pieces = window.pdf_pieces(args.pdf_number)?;
    let piece = pieces.lock().await.recv().await;
    let is_going_on = matches!(&piece, Some(Ok((head, _))) if !head.is_whole);
    if !is_going_on {
        window.forget_pdf(args.pdf_number);
    }
    piece.unwrap_or(Err(CallError::PdfGone))
}

/// - Opens a PDF of the open folder in the web browser, from its own place or from a copy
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
/// - the errors of `find_entry`
/// - `CallError::NotAPdf`, `CallError::TooLarge`, or an error of reading the file
/// - `CallError::Failed` when the copy cannot be written or the browser cannot start
///
/// # Example
/// - Input: `paper.pdf` in a folder of this computer
/// - Output: the browser shows `paper.pdf`
pub(crate) async fn open_pdf_in_browser(
    bridge: &Bridge,
    window: &Window,
    args: EntryArgs,
    (): (),
) -> Reply<()> {
    let (folder, path) = find_entry(window, &args)?;
    bridge
        .parts()
        .browser_copies
        .open_pdf(&folder.source, &path)
        .await?;
    Ok(((), ()))
}
