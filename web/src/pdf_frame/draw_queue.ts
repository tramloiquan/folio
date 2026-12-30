//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";

import { logger as rootLogger } from "../sysconf";

import type { Box, PageColumn, VisiblePages } from "./page_column";
import {
  dropPicture,
  drawPagePicture,
  needsPart,
  type PageDrawing,
  type PictureRequest,
  readPictureWidth,
  widenPart,
} from "./page_picture";
import { drawPageLetters, type PageLetters } from "./page_text";
import type { PdfFile } from "./pdfjs_library";

const logger = rootLogger.bind({ src: "src/pdf_frame/draw_queue.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How many pages above and below the screen are drawn ahead. */
const PAGES_AHEAD = 1;

/** After this many pages went off the screen, the file lets go of what they shared. */
const PAGES_BEFORE_TIDY = 20;

/** What a page shows when it cannot be drawn. */
const BROKEN_PAGE_NOTE = "This page is damaged and cannot be shown.";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The sharp picture of a part of a page, and what it was drawn for. */
interface DrawnPart {
  readonly canvas: HTMLCanvasElement;
  readonly scale: number;
  readonly dotsPerPixel: number;
  readonly part: Box;
}

/** What is drawn of one page. */
interface DrawnPage {
  readonly pageNumber: number;
  page: PDFPageProxy | null;
  /** The picture of the whole page, which is a small preview while there is a sharp part. */
  picture: HTMLCanvasElement | null;
  part: DrawnPart | null;
  letters: PageLetters | null;
  hasNoLetters: boolean;
  isBroken: boolean;
}

/** What the queue needs to know. */
export interface DrawQueueOptions {
  readonly file: PdfFile;
  readonly column: PageColumn;
  /** Give the scale of the pages now. */
  readonly readScale: () => number;
  /** Tell whether the letters of a page off the screen must stay, since a selection starts or ends there. */
  readonly keepsLetters: (letters: PageLetters) => boolean;
  /** Called when the letters of a page are on the page. */
  readonly onLetters: (pageNumber: number, letters: PageLetters) => void;
}

/** Draws the pages near the screen, one after another, and lets go of the others. */
export interface DrawQueue {
  /** Look at the screen again, and draw what is missing there. */
  update(): void;
  /** Let go of every picture, while nobody sees the page. */
  rest(): void;
  /** Let the file go of what its pages shared, as soon as nothing is drawn. */
  tidy(): void;
  /** Give the pages whose letters are on the page. */
  readLetters(): ReadonlyMap<number, PageLetters>;
  /** Stop for good. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// CREATE DRAW QUEUE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether the sharp part of a page still serves: the same scale and
 *   screen, and all of the visible part in it
 *
 * @param drawn - the sharp part, or null
 * @param request - what is wanted now
 * @param visible - the part of the page on the screen
 * @returns whether it can stay
 * @example
 * Input: cdqPartServes(a part drawn at 1.5, a request for 2, the visible part)
 * Output: false
 */
function cdqPartServes(
  drawn: DrawnPart | null,
  request: Omit<PictureRequest, "part">,
  visible: Box,
): boolean {
  if (
    drawn?.scale !== request.scale ||
    drawn.dotsPerPixel !== request.dotsPerPixel
  ) {
    return false;
  }
  const { part } = drawn;
  return (
    visible.left >= part.left - 1 &&
    visible.top >= part.top - 1 &&
    visible.left + visible.width <= part.left + part.width + 1 &&
    visible.top + visible.height <= part.top + part.height + 1
  );
}

/**
 * - Lists the pages to draw, the ones on the screen first
 *
 * @param visible - the pages on the screen
 * @param pageCount - how many pages the PDF has
 * @returns the page numbers, in the order of the work
 * @example
 * Input: cdqListWanted({ first: 4, last: 5, current: 4 }, 300)
 * Output: [4, 5, 6, 3]
 */
function cdqListWanted(visible: VisiblePages, pageCount: number): number[] {
  const pages: number[] = [];
  for (let page = visible.first; page <= visible.last; page += 1) {
    pages.push(page);
  }
  for (let step = 1; step <= PAGES_AHEAD; step += 1) {
    pages.push(visible.last + step, visible.first - step);
  }
  return pages.filter((page) => page >= 1 && page <= pageCount);
}

/**
 * - Makes the queue that draws the pages near the screen
 * - One drawing runs at a time, and one that the screen has left behind is
 *   stopped, so a quick scroll through a long PDF draws only where it ends
 *
 * @param options - the file, the column, and what the frame wants to hear
 * @returns the queue
 * @example
 * Input: createDrawQueue({ file, column, readScale, keepsLetters, onLetters }).update()
 * Output: the pages on the screen are drawn, and then one above and one below
 */
export function createDrawQueue(
  options: Readonly<DrawQueueOptions>,
): DrawQueue {
  const { file, column } = options;
  const drawnPages = new Map<number, DrawnPage>();
  let running: {
    pageNumber: number;
    scale: number;
    drawing: PageDrawing;
  } | null = null;
  let working: Promise<void> | null = null;
  let wanted: readonly number[] = [];
  let droppedCount = 0;
  let hasNews = false;
  let isClosed = false;

  /** Let go of what is drawn of a page; its letters stay while a selection needs them. */
  function cdqDrop(drawn: DrawnPage): void {
    dropPicture(drawn.picture);
    dropPicture(drawn.part?.canvas ?? null);
    drawn.picture = null;
    drawn.part = null;
    drawn.page?.cleanup();
    if (drawn.letters === null || !options.keepsLetters(drawn.letters)) {
      drawn.letters?.element.remove();
      column.holderOf(drawn.pageNumber).replaceChildren();
      drawnPages.delete(drawn.pageNumber);
      droppedCount += 1;
    }
  }

  /** Say on a page that it cannot be drawn. */
  function cdqMarkBroken(drawn: DrawnPage, error: unknown): void {
    logger.warn("page_not_drawn", {
      pageNumber: drawn.pageNumber,
      // Only the name, since the message can hold words of the file
      error: error instanceof Error ? error.name : typeof error,
    });
    drawn.isBroken = true;
    const note = document.createElement("p");
    note.className = "pdf-note";
    note.textContent = BROKEN_PAGE_NOTE;
    column.holderOf(drawn.pageNumber).replaceChildren(note);
  }

  /** Draw one picture of a page, and put it in the place of the last one. */
  async function cdqDrawPicture(
    drawn: DrawnPage,
    page: PDFPageProxy,
    request: PictureRequest,
  ): Promise<void> {
    const { scale, dotsPerPixel, part } = request;
    const old = part === null ? drawn.picture : drawn.part?.canvas;
    const drawing = drawPagePicture(page, request);
    running = { pageNumber: drawn.pageNumber, scale, drawing };
    const place = (): void => {
      if (part === null) {
        column.holderOf(drawn.pageNumber).prepend(drawing.canvas);
      } else {
        drawn.picture?.after(drawing.canvas);
      }
    };
    // The first picture shows while it fills, and a later one only when it is whole
    if (part === null && old === null) {
      place();
    }
    let isWhole = false;
    try {
      await drawing.done;
      isWhole = drawnPages.get(drawn.pageNumber) === drawn;
    } finally {
      running = null;
      if (!isWhole) {
        dropPicture(drawing.canvas);
      }
    }
    if (isWhole) {
      place();
      dropPicture(old ?? null);
      if (part === null) {
        drawn.picture = drawing.canvas;
      } else {
        drawn.part = { canvas: drawing.canvas, scale, dotsPerPixel, part };
      }
    }
  }

  /** Lay the letters of a page over its picture; a page whose text is damaged goes without. */
  async function cdqDrawLetters(
    drawn: DrawnPage,
    page: PDFPageProxy,
  ): Promise<void> {
    const letters = await drawPageLetters(page).catch(() => null);
    if (drawnPages.get(drawn.pageNumber) !== drawn) {
      return;
    }
    drawn.letters = letters;
    drawn.hasNoLetters = letters === null;
    if (letters !== null) {
      column.holderOf(drawn.pageNumber).append(letters.element);
      options.onLetters(drawn.pageNumber, letters);
    }
  }

  /** Do the next piece of work for a page, and tell whether there was any. */
  async function cdqDrawNext(pageNumber: number): Promise<boolean> {
    let drawn = drawnPages.get(pageNumber);
    if (drawn === undefined) {
      drawn = {
        pageNumber,
        page: null,
        picture: null,
        part: null,
        letters: null,
        hasNoLetters: false,
        isBroken: false,
      };
      drawnPages.set(pageNumber, drawn);
    }
    if (drawn.isBroken) {
      return false;
    }
    drawn.page ??= await file.getPage(pageNumber);
    const page = drawn.page;
    const sharpness = {
      scale: options.readScale(),
      dotsPerPixel: window.devicePixelRatio,
    };
    const visible = column.readVisiblePart(pageNumber);
    const { width, height } = page.getViewport({ scale: sharpness.scale });
    const { dotsPerPixel } = sharpness;
    const pictureWidth = readPictureWidth(width, height, dotsPerPixel);
    if (drawn.picture?.width !== pictureWidth) {
      await cdqDrawPicture(drawn, page, { ...sharpness, part: null });
      return true;
    }
    if (drawn.letters === null && !drawn.hasNoLetters) {
      await cdqDrawLetters(drawn, page);
      return true;
    }
    const isOnScreen = visible.width > 0 && visible.height > 0;
    if (!isOnScreen || !needsPart(width, height, dotsPerPixel)) {
      dropPicture(drawn.part?.canvas ?? null);
      drawn.part = null;
      return false;
    }
    if (cdqPartServes(drawn.part, sharpness, visible)) {
      return false;
    }
    await cdqDrawPicture(drawn, page, {
      ...sharpness,
      part: widenPart(visible, width, height, dotsPerPixel),
    });
    return true;
  }

  /** Do the next piece of work for a page, and mark a page that cannot be drawn. */
  async function cdqTryNext(pageNumber: number): Promise<boolean> {
    let hasWorked = true;
    try {
      hasWorked = await cdqDrawNext(pageNumber);
    } catch (error: unknown) {
      const drawn = drawnPages.get(pageNumber);
      const isStopped =
        error instanceof Error && error.name === "RenderingCancelledException";
      if (drawn !== undefined && !isStopped) {
        cdqMarkBroken(drawn, error);
      }
    }
    return hasWorked;
  }

  /** Let the file go of what the pages shared, once enough of them went off the screen. */
  async function cdqTidy(): Promise<void> {
    if (droppedCount >= PAGES_BEFORE_TIDY) {
      droppedCount = 0;
      // It fails while the reader of the text holds a page, and a later round tries again
      await file.tidy().catch(() => undefined);
    }
  }

  /** Draw the wanted pages in their order, and start over after each piece of work and each scroll. */
  async function cdqWork(): Promise<void> {
    do {
      hasNews = false;
      for (const pageNumber of wanted) {
        if (await cdqTryNext(pageNumber)) {
          hasNews = true;
          break;
        }
      }
      if (!hasNews) {
        await cdqTidy();
      }
    } while (hasNews);
    working = null;
  }

  /** Start the work, or let the work that runs look again. */
  function cdqStart(): void {
    hasNews = true;
    working ??= cdqWork();
  }

  return {
    update: () => {
      if (isClosed) {
        return;
      }
      wanted = cdqListWanted(column.readVisible(), file.pageCount);
      for (const drawn of [...drawnPages.values()]) {
        if (!wanted.includes(drawn.pageNumber)) {
          cdqDrop(drawn);
        }
      }
      if (
        running !== null &&
        (!wanted.includes(running.pageNumber) ||
          running.scale !== options.readScale())
      ) {
        running.drawing.stop();
      }
      cdqStart();
    },
    rest: () => {
      wanted = [];
      running?.drawing.stop();
      [...drawnPages.values()].forEach(cdqDrop);
    },
    tidy: () => {
      droppedCount = PAGES_BEFORE_TIDY;
      cdqStart();
    },
    readLetters: () =>
      new Map(
        [...drawnPages.values()].flatMap((drawn) =>
          drawn.letters === null ? [] : [[drawn.pageNumber, drawn.letters]],
        ),
      ),
    close: () => {
      isClosed = true;
      wanted = [];
      running?.drawing.stop();
      [...drawnPages.values()].forEach(cdqDrop);
    },
  };
}
