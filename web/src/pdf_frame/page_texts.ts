//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { logger as rootLogger } from "../sysconf";

import { joinPageText } from "./page_text";
import type { PdfFile } from "./pdfjs_library";

const logger = rootLogger.bind({ src: "src/pdf_frame/page_texts.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The most characters kept of all pages: about 20,000 full pages; more is an attack on the memory. */
const MAX_KEPT_CHARS = 50_000_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The text of each page, read once, when find or a copy first needs it. */
export interface PageTexts {
  /** Start to read every page, from this one on and then from the first; a second call does nothing. */
  readAll(fromPage: number): void;
  /** Give the text of a page, or null while it is not read. */
  textOf(pageNumber: number): string | null;
  /** Tell whether every page is read. */
  isWhole(): boolean;
  /** Stop reading. */
  close(): void;
}

/** What the reader needs. */
export interface PageTextsOptions {
  readonly file: PdfFile;
  /** Called after each page, with its text. */
  readonly onPage: (pageNumber: number, text: string) => void;
  /** Called once, after the last page. */
  readonly onWhole: () => void;
}

//////////////////////////////////////////////////////////////////////
// CREATE PAGE TEXTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the reader of the text of all pages
 * - Reads one page after another in the worker, so drawing and scrolling go
 *   on meanwhile
 * - A page that cannot be read counts as a page with no text
 *
 * @param options - the file, and the function that hears of each page
 * @returns the reader, which has read nothing yet
 * @example
 * Input: createPageTexts({ file, onPage, onWhole }).readAll(12) on a PDF of 40 pages
 * Output: onPage hears of pages 12 to 40, then of 1 to 11
 */
export function createPageTexts(
  options: Readonly<PageTextsOptions>,
): PageTexts {
  const { file } = options;
  const texts = new Map<number, string>();
  let keptChars = 0;
  let hasStarted = false;
  let isClosed = false;

  /** Read one page. */
  async function cptReadPage(pageNumber: number): Promise<string> {
    const page = await file.getPage(pageNumber);
    const text = joinPageText(await page.getTextContent());
    // The worker keeps what it read of a page until told; a page that is being drawn keeps it until then
    page.cleanup();
    keptChars += text.length;
    return keptChars > MAX_KEPT_CHARS ? "" : text;
  }

  /** Read every page in turn. */
  async function cptReadAll(fromPage: number): Promise<void> {
    for (let step = 0; step < file.pageCount && !isClosed; step += 1) {
      const pageNumber = ((fromPage - 1 + step) % file.pageCount) + 1;
      const text = await cptReadPage(pageNumber).catch(() => "");
      texts.set(pageNumber, text);
      options.onPage(pageNumber, text);
    }
    if (keptChars > MAX_KEPT_CHARS) {
      logger.warn("page_texts_cut", { keptChars });
    }
    if (!isClosed) {
      options.onWhole();
    }
  }

  return {
    readAll: (fromPage) => {
      if (!hasStarted) {
        hasStarted = true;
        void cptReadAll(fromPage);
      }
    },
    textOf: (pageNumber) => texts.get(pageNumber) ?? null,
    isWhole: () => texts.size === file.pageCount,
    close: () => {
      isClosed = true;
    },
  };
}
