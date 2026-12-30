//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type FromFrame,
  MAX_PAGE_COUNT,
  openFrameEnd,
  readFrameKey,
  type ToFrame,
} from "../frame_link";
import { logger as rootLogger } from "../sysconf";

import { type OpenDocument, showDocument } from "./open_document";
import pageStyleText from "./pdf_page.css?inline";
import { openPdf } from "./pdfjs_library";

const logger = rootLogger.bind({ src: "src/pdf_frame/pdf_frame.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The one sentence of a failure, which `web/frame_link` allows up to 500 characters. */
const MAX_FAILURE_CHARS = 300;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the entry or a test passes to start the frame. */
export interface StartPdfFrameOptions {
  /** The root element of the page. */
  readonly root: HTMLElement;
  /** Another origin of the window page, for a test only. */
  readonly windowOrigin?: string | undefined;
}

/** A running frame. */
export interface PdfFrame {
  /** Stop listening and let go of the PDF. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// START PDF FRAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the one sentence of a failure for the window page, cut to its
 *   size limit
 *
 * @param error - what was thrown
 * @returns the sentence
 * @example
 * Input: spfFailureOf(new Error("the PDF worker did not start"))
 * Output: "The PDF could not be shown: the PDF worker did not start"
 */
function spfFailureOf(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `The PDF could not be shown: ${reason}`.slice(0, MAX_FAILURE_CHARS);
}

/**
 * - Puts the look on the page, opens the frame end, and answers each message
 *   of the window page
 * - Shows one PDF at a time; a newer one takes the place of the last, also
 *   while that one is still opening
 *
 * @param options - the root of the page, and the origin of a test window page
 * @returns a handle that stops the frame
 * @throws an `Error` from `openFrameEnd` when the page is not inside a frame
 * @example
 * Input: startPdfFrame({ root: document.querySelector("main") })
 * Output: a PdfFrame, and the window page receives { kind: "ready" }
 */
export function startPdfFrame(
  options: Readonly<StartPdfFrameOptions>,
): PdfFrame {
  const { root } = options;
  const style = document.createElement("style");
  style.textContent = pageStyleText;
  document.head.append(style);
  let shown: OpenDocument | null = null;
  let generation = 0;

  /** Send a message to the window page, which `end` takes once it is open. */
  function spfSend(message: FromFrame<"pdf">): void {
    end.send(message);
  }

  /** Open the bytes of a PDF and lay it out, or give up when a newer one came. */
  async function spfOpen(bytes: ArrayBuffer): Promise<OpenDocument | null> {
    const current = generation;
    const opened = await openPdf(bytes);
    if (opened.status === "refused") {
      if (current === generation) {
        spfSend({ kind: "not_opened", problem: opened.problem });
      }
      return null;
    }
    const { file } = opened;
    if (current !== generation || file.pageCount > MAX_PAGE_COUNT) {
      file.close();
      if (current === generation) {
        throw new RangeError(
          `it has more than ${String(MAX_PAGE_COUNT)} pages`,
        );
      }
      return null;
    }
    spfSend({ kind: "opened", pageCount: file.pageCount });
    return showDocument({
      root,
      file,
      send: (message) => {
        // A PDF that a newer one replaces has nothing more to say
        if (current === generation) {
          spfSend(message);
        }
      },
    });
  }

  /** Show a PDF in the place of the last one, and report a failure that is not the file's. */
  async function spfShow(bytes: ArrayBuffer): Promise<void> {
    generation += 1;
    const current = generation;
    shown?.close();
    shown = null;
    try {
      const opened = await spfOpen(bytes);
      if (current === generation) {
        shown = opened;
      } else {
        opened?.close();
      }
    } catch (error: unknown) {
      const message = spfFailureOf(error);
      logger.error("pdf_not_shown", { message });
      if (current === generation) {
        spfSend({ kind: "failed", message });
      }
    }
  }

  /** Answer one message of the window page; one that needs an open PDF does nothing without it. */
  function spfHandleMessage(message: ToFrame<"pdf">): void {
    switch (message.kind) {
      case "show_pdf":
        void spfShow(message.bytes);
        break;
      case "go_to_page":
        shown?.goToPage(message.pageNumber);
        break;
      case "change_zoom":
        shown?.changeZoom(message.change);
        break;
      case "set_zoom":
        shown?.setZoom(message.zoomPercent);
        break;
      case "find_text":
        shown?.find(message.query, message.direction);
        break;
    }
  }

  /** Report a tab shortcut, since the window page never sees a key of this page. */
  function spfHandleKeyDown(event: KeyboardEvent): void {
    const isMac = navigator.platform.startsWith("Mac");
    const key = readFrameKey(event, isMac);
    if (key !== null) {
      event.preventDefault();
      spfSend({ kind: "tab_key", key });
    }
  }

  window.addEventListener("keydown", spfHandleKeyDown);
  const end = openFrameEnd({
    viewer: "pdf",
    onMessage: spfHandleMessage,
    ...(options.windowOrigin === undefined
      ? {}
      : { windowOrigin: options.windowOrigin }),
  });
  logger.info("frame_started", {});

  return {
    close: () => {
      generation += 1;
      window.removeEventListener("keydown", spfHandleKeyDown);
      end.close();
      shown?.close();
      style.remove();
    },
  };
}
