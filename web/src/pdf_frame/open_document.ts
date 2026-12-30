//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { FromFrame } from "../frame_link";
import { logger as rootLogger } from "../sysconf";

import { createDrawQueue } from "./draw_queue";
import { createPageColumn, type PageSize } from "./page_column";
import { createPageFind } from "./page_find";
import { createPageSelection } from "./page_selection";
import { createPageTexts } from "./page_texts";
import type { PdfFile } from "./pdfjs_library";
import { boundZoom, stepZoom } from "./zoom_steps";

const logger = rootLogger.bind({ src: "src/pdf_frame/open_document.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** One point is 1/72 inch, and one pixel is 1/96 inch, so this scale is 100 percent. */
const PIXELS_PER_POINT = 96 / 72;

/** The sizes of this many pages are set at once, so the column moves rarely while they arrive. */
const SIZE_BATCH = 100;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What an open PDF needs. */
export interface OpenDocumentOptions {
  readonly root: HTMLElement;
  readonly file: PdfFile;
  readonly send: (message: FromFrame<"pdf">) => void;
}

/** A PDF on the page, and what the toolbar and the find bar can do with it. */
export interface OpenDocument {
  /** Show a page; a number past the end shows the last one. */
  goToPage(pageNumber: number): void;
  /** Go to the next stop of the zoom, or fit the page to the width and keep it fitted. */
  changeZoom(change: "in" | "out" | "fit_width"): void;
  /** Set the zoom in percent of the printed size. */
  setZoom(zoomPercent: number): void;
  /** Find a text, or move to another match. */
  find(query: string, direction: "next" | "previous" | "clear"): void;
  /** Take the PDF off the page and end its worker. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// SHOW DOCUMENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the size of a page in points
 *
 * @param file - the PDF
 * @param pageNumber - the page, from 1
 * @returns its size, or null when the page is damaged
 * @example
 * Input: await sdReadSize(file, 1) on a report in A4
 * Output: { width: 595, height: 842 }
 */
async function sdReadSize(
  file: PdfFile,
  pageNumber: number,
): Promise<PageSize | null> {
  const page = await file.getPage(pageNumber).catch(() => null);
  return page?.getViewport({ scale: 1 }) ?? null;
}

/**
 * - Lays a PDF out on the page, fits it to the width, and keeps the pages
 *   near the screen drawn while the operator scrolls and zooms
 * - Reports the page and the zoom whenever they change
 *
 * @param options - the root of the page, the open file, and the way to the
 *   window page
 * @returns what the toolbar and the find bar can do
 * @example
 * Input: await showDocument({ root, file, send }) for a PDF of 24 pages
 * Output: an OpenDocument, and the window page hears
 *   { kind: "view_changed", pageNumber: 1, zoomPercent: 147, isFitWidth: true }
 */
export async function showDocument(
  options: Readonly<OpenDocumentOptions>,
): Promise<OpenDocument> {
  const { root, file, send } = options;
  const listening = new AbortController();
  const firstSize = (await sdReadSize(file, 1)) ?? { width: 0, height: 0 };
  const column = createPageColumn(root, file.pageCount, firstSize);
  let zoomPercent = 100;
  let isFitWidth = true;
  let isAsleep = false;
  let isLookQueued = false;
  let reported = "";

  const queue = createDrawQueue({
    file,
    column,
    readScale: () => (zoomPercent / 100) * PIXELS_PER_POINT,
    keepsLetters: (letters) => selection.endsIn(letters),
    onLetters: (pageNumber, letters) => {
      finder.markPage(pageNumber, letters);
    },
  });
  const texts = createPageTexts({
    file,
    onPage: (pageNumber, text) => {
      finder.addPage(pageNumber, text);
    },
    onWhole: () => {
      queue.tidy();
    },
  });
  const finder = createPageFind({
    pageCount: file.pageCount,
    column,
    texts,
    readLetters: () => queue.readLetters(),
    send,
  });
  const selection = createPageSelection({
    root,
    pageCount: file.pageCount,
    column,
    texts,
    readLetters: () => queue.readLetters(),
    onCopied: (isWhole) => {
      send({ kind: "copied", isWhole });
    },
  });

  /** Report the page and the zoom when they changed, and draw what the screen shows now. */
  function sdLook(): void {
    if (isAsleep || listening.signal.aborted) {
      return;
    }
    const view = {
      kind: "view_changed",
      pageNumber: column.readVisible().current,
      zoomPercent: Math.round(zoomPercent),
      isFitWidth,
    } as const;
    const text = JSON.stringify(view);
    if (text !== reported) {
      reported = text;
      send(view);
    }
    queue.update();
  }

  /** Look once for each frame of the screen, however many scroll events come. */
  function sdLookSoon(): void {
    if (!isLookQueued) {
      isLookQueued = true;
      requestAnimationFrame(() => {
        isLookQueued = false;
        sdLook();
      });
    }
  }

  /** Set the zoom, inside its limits and as far as the browser can scroll. */
  function sdApplyZoom(wantedPercent: number): void {
    const maxPercent = (column.readMaxScale() / PIXELS_PER_POINT) * 100;
    zoomPercent = boundZoom(Math.min(wantedPercent, maxPercent));
    column.setScale((zoomPercent / 100) * PIXELS_PER_POINT);
    sdLook();
  }

  /** Fit the page on the screen to the width. */
  function sdFitWidth(): void {
    const { current } = column.readVisible();
    sdApplyZoom((column.readFitScale(current) / PIXELS_PER_POINT) * 100);
  }

  /** Follow the size of the window; a frame that is not shown has none. */
  function sdHandleResize(): void {
    if (document.documentElement.clientWidth > 0) {
      if (isFitWidth) {
        sdFitWidth();
      } else {
        sdLook();
      }
    }
  }

  /** Draw again when the window moves to a screen with more or fewer dots, which changes no size. */
  function sdWatchDensity(): void {
    const density = matchMedia(
      `(resolution: ${String(window.devicePixelRatio)}dppx)`,
    );
    density.addEventListener(
      "change",
      () => {
        sdLook();
        sdWatchDensity();
      },
      { once: true, signal: listening.signal },
    );
  }

  /** Set the real size of each page, since all began with the size of the first. */
  async function sdReadSizes(): Promise<void> {
    let sizes = new Map<number, PageSize>();
    for (
      let pageNumber = 2;
      pageNumber <= file.pageCount && !listening.signal.aborted;
      pageNumber += 1
    ) {
      const size = await sdReadSize(file, pageNumber);
      const isOther =
        size?.width !== firstSize.width || size.height !== firstSize.height;
      if (size !== null && isOther) {
        sizes.set(pageNumber, size);
      }
      const isBatchEnd =
        pageNumber % SIZE_BATCH === 0 || pageNumber === file.pageCount;
      if (isBatchEnd && sizes.size > 0) {
        column.setSizes(sizes);
        sizes = new Map();
        sdLook();
      }
    }
  }

  const { signal } = listening;
  window.addEventListener("scroll", sdLookSoon, { passive: true, signal });
  window.addEventListener("resize", sdHandleResize, { signal });
  // A tab that is not shown needs no pictures, and gets them back when it is
  const sight = new IntersectionObserver((entries) => {
    isAsleep = !(entries.at(-1)?.isIntersecting ?? true);
    if (isAsleep) {
      queue.rest();
    } else {
      sdHandleResize();
    }
  });
  sight.observe(root);
  sdFitWidth();
  sdWatchDensity();
  void sdReadSizes();
  logger.info("pdf_shown", { pageCount: file.pageCount });

  return {
    goToPage: (pageNumber) => {
      column.showPage(Math.min(pageNumber, file.pageCount));
      sdLook();
    },
    changeZoom: (change) => {
      isFitWidth = change === "fit_width";
      if (change === "fit_width") {
        sdFitWidth();
      } else {
        sdApplyZoom(stepZoom(zoomPercent, change));
      }
    },
    setZoom: (wantedPercent) => {
      isFitWidth = false;
      sdApplyZoom(wantedPercent);
    },
    find: (query, direction) => {
      finder.find(query, direction);
    },
    close: () => {
      listening.abort();
      sight.disconnect();
      finder.close();
      texts.close();
      selection.close();
      queue.close();
      column.remove();
      file.close();
    },
  };
}
