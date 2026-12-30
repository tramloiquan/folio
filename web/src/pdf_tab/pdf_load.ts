//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreError, CoreManager, type PdfMessage } from "../bridge_client";
import { MAX_PDF_BYTES } from "../frame_link";
import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/pdf_tab/pdf_load.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a load needs to start. */
export interface LoadPdfOptions {
  readonly folderNumber: number;
  /** The path in the folder, with `/` between the names. */
  readonly path: string;
  /** Called after each piece with the bytes read so far and the size of the file. */
  readonly onProgress: (readByteCount: number, byteCount: number) => void;
  /** Aborting it closes the stream and ends the load. */
  readonly signal: AbortSignal;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the reason an abort carries as an error
 *
 * @param signal - an aborted signal
 * @returns the reason, or a plain error when it carries none
 * @example
 * Input: reasonOf(signalOfAbort(new Error("the load was cancelled")))
 * Output: Error("the load was cancelled")
 */
function reasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("the load was stopped");
}

//////////////////////////////////////////////////////////////////////
// LOAD PDF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Waits for the first message of the stream, and gives up when the
 *   operator cancels
 *
 * @param started - the promise of the `started` message
 * @param signal - the signal of the load
 * @returns the message
 * @throws the reason of the signal when it aborts first
 * @example
 * Input: lpAwaitStarted(started, signal) with the message on its way
 * Output: { kind: "started", pdf_number: 1, byte_count: 1200 }
 */
function lpAwaitStarted(
  started: Promise<PdfMessage>,
  signal: AbortSignal,
): Promise<PdfMessage> {
  return new Promise<PdfMessage>((resolve, reject) => {
    if (signal.aborted) {
      reject(reasonOf(signal));
    }
    signal.addEventListener(
      "abort",
      () => {
        reject(reasonOf(signal));
      },
      { once: true },
    );
    started.then(resolve, reject);
  });
}

/**
 * - Pulls the pieces one after another into one buffer of the announced size
 * - A core that sends more than it announced stops the load, so it cannot
 *   grow the memory
 *
 * @param started - the message that gave the number and the size
 * @param options - the progress function and the signal
 * @returns the bytes of the file
 * @throws CoreError of kind `too_large` or `changed_while_read`, and the
 *   reason of the signal when it aborts
 * @example
 * Input: lpPullPieces({ kind: "started", pdf_number: 1, byte_count: 600 }, options)
 * Output: a buffer of 600 bytes, after two pieces of 300
 */
async function lpPullPieces(
  started: PdfMessage,
  options: Readonly<LoadPdfOptions>,
): Promise<ArrayBuffer> {
  const { pdf_number: pdfNumber, byte_count: byteCount } = started;
  if (byteCount > MAX_PDF_BYTES) {
    throw new CoreError({
      kind: "too_large",
      byte_count: byteCount,
      max_byte_count: MAX_PDF_BYTES,
    });
  }
  const bytes = new Uint8Array(byteCount);
  let readByteCount = 0;
  let isWhole = false;
  options.onProgress(0, byteCount);
  while (!isWhole) {
    options.signal.throwIfAborted();
    const { answer, payload } = await coreManager.request("read_pdf_chunk", {
      pdf_number: pdfNumber,
    });
    options.signal.throwIfAborted();
    isWhole = answer.is_whole;
    if (readByteCount + payload.length > byteCount) {
      throw new CoreError({ kind: "changed_while_read" });
    }
    bytes.set(payload, readByteCount);
    readByteCount += payload.length;
    options.onProgress(readByteCount, byteCount);
  }
  return bytes.buffer.slice(0, readByteCount);
}

/**
 * - Pulls a PDF from the core piece by piece, and closes its stream at the
 *   end or on a stop
 * - Closes the stream the moment the signal aborts, so the core stops while
 *   a piece is still on its way
 *
 * @param options - the file, the progress function, and the signal
 * @returns the bytes of the file
 * @throws CoreError when the core refuses, and the reason of the signal when
 *   it aborts
 * @example
 * Input: loadPdf({ folderNumber: 1, path: "docs/a.pdf", onProgress, signal })
 * Output: the bytes of the file, and onProgress(1200, 1200) at the end
 */
export async function loadPdf(
  options: Readonly<LoadPdfOptions>,
): Promise<ArrayBuffer> {
  const { folderNumber, path, signal } = options;
  signal.throwIfAborted();
  let hear: (message: PdfMessage) => void = () => undefined;
  const started = new Promise<PdfMessage>((resolve) => {
    hear = resolve;
  });
  const stream = await coreManager.openStream(
    "load_pdf",
    { folder_number: folderNumber, path },
    (message) => {
      hear(message);
    },
  );
  let isClosed = false;
  const closeStream = async (): Promise<void> => {
    if (!isClosed) {
      isClosed = true;
      await stream.close().catch((error: unknown) => {
        logger.warn("pdf_stream_not_closed", { path, error });
      });
    }
  };
  signal.addEventListener(
    "abort",
    () => {
      void closeStream();
    },
    { once: true },
  );
  try {
    const message = await lpAwaitStarted(started, signal);
    return await lpPullPieces(message, options);
  } finally {
    await closeStream();
  }
}
