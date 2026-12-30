//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  getDocument,
  InvalidPDFException,
  PasswordException,
  type PDFPageProxy,
  PDFWorker,
  VerbosityLevel,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import workerAddress from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

import { PdfDataFactory } from "./pdfjs_data";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A larger picture is left out of its page: an A4 page at 1,000 dots per inch has fewer pixels. */
const MAX_IMAGE_PIXELS = 100_000_000;

/** A picture that takes more memory than this is made smaller before it is drawn. */
const MAX_IMAGE_BYTES_DRAWN = 64 * 1024 * 1024;

/** Where the picture decoders written in plain JavaScript lie, which `vite.config.ts` puts there. */
const DECODER_FOLDER = import.meta.env.DEV
  ? "/node_modules/pdfjs-dist/wasm/"
  : "/assets/pdfjs/";

/**
 * - PDF.js in its strictest mode
 * - No WebAssembly, so nothing is compiled from bytes that a PDF shapes, and
 *   the policy of the frame can go on refusing it
 * - No forms in XFA, no request, and no address for one
 * - The typefaces that ship with PDF.js stand in for one that a PDF only
 *   names, so a page looks the same on both systems
 */
const STRICT_OPTIONS = {
  useWasm: false,
  enableXfa: false,
  pdfBug: false,
  useWorkerFetch: false,
  useSystemFonts: false,
  isImageDecoderSupported: false,
  disableWorkerRendering: true,
  disableRange: true,
  disableStream: true,
  disableAutoFetch: true,
  maxImageSize: MAX_IMAGE_PIXELS,
  canvasMaxAreaInBytes: MAX_IMAGE_BYTES_DRAWN,
  verbosity: VerbosityLevel.ERRORS,
  wasmUrl: DECODER_FOLDER,
  BinaryDataFactory: PdfDataFactory,
} as const;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Why a PDF does not open: it asks for a password, or it cannot be read. */
export type OpenProblem = "locked" | "damaged";

/** One open PDF, which its own worker reads. */
export interface PdfFile {
  readonly pageCount: number;
  /** Give a page, counted from 1; it rejects when the page is damaged. */
  getPage(pageNumber: number): Promise<PDFPageProxy>;
  /** Let go of the typefaces and pictures that drawn pages share; no page may be drawing. */
  tidy(): Promise<void>;
  /** End the worker and let go of the file. */
  close(): void;
}

/** What came of opening a PDF. */
export type OpenedPdf =
  | { readonly status: "open"; readonly file: PdfFile }
  | { readonly status: "refused"; readonly problem: OpenProblem };

//////////////////////////////////////////////////////////////////////
// OPEN PDF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Names the problem of a PDF that did not open
 * - Any other failure is not the PDF's, so it is thrown again
 *
 * @param error - what PDF.js threw
 * @returns the problem
 * @throws the same error when it says nothing about the PDF
 * @example
 * Input: opProblemOf(new PasswordException("No password given", 1))
 * Output: "locked"
 */
function opProblemOf(error: unknown): OpenProblem {
  if (error instanceof PasswordException) {
    return "locked";
  }
  if (
    error instanceof InvalidPDFException ||
    // What the worker sends back for any other fault in the file; the library does not export its class
    (error instanceof Error && error.name === "UnknownErrorException")
  ) {
    return "damaged";
  }
  throw error;
}

/**
 * - Opens the bytes of a PDF in a worker of its own, in the strictest mode
 * - The worker is made here and never by PDF.js, which would read a hostile
 *   file on the page itself when its worker does not start
 *
 * @param bytes - the whole file; the buffer moves to the worker
 * @returns the open file, or why it did not open
 * @throws an `Error` when the worker or the library fails, which says nothing
 *   about the file
 * @example
 * Input: await openPdf(the bytes of a PDF that asks for a password)
 * Output: { status: "refused", problem: "locked" }
 */
export async function openPdf(bytes: ArrayBuffer): Promise<OpenedPdf> {
  const port = new Worker(workerAddress, { type: "module" });
  const failure = new Promise<never>((_resolve, reject) => {
    port.addEventListener("error", () => {
      reject(new Error("the PDF worker did not start"));
    });
  });
  const worker = PDFWorker.create({ port });
  const task = getDocument({
    ...STRICT_OPTIONS,
    data: new Uint8Array(bytes),
    worker,
  });
  const close = (): void => {
    worker.destroy();
    port.terminate();
  };
  let opened: OpenedPdf;
  try {
    const pdf = await Promise.race([task.promise, failure]);
    opened = {
      status: "open",
      file: {
        pageCount: pdf.numPages,
        getPage: (pageNumber) => pdf.getPage(pageNumber),
        tidy: async () => {
          await pdf.cleanup();
        },
        close: () => {
          // The worker ends at once, so nobody answers this call
          void task.destroy().catch(() => undefined);
          close();
        },
      },
    };
  } catch (error: unknown) {
    close();
    opened = { status: "refused", problem: opProblemOf(error) };
  }
  return opened;
}
