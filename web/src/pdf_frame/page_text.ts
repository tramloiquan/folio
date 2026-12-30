//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type PDFPageProxy, TextLayer } from "pdfjs-dist/legacy/build/pdf.mjs";

import type { Box } from "./page_column";
import type { TextMatch } from "./text_fold";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A character that no program expects inside a text, and that a PDF can hold. */
const NULL_CHARACTER = "\0";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The text of a page as PDF.js reads it. */
export type PageContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;

/** One run of letters of a page: its element, and its place in the text of the page. */
interface TextRun {
  readonly element: HTMLElement;
  readonly start: number;
  readonly length: number;
}

/** The letters of a page, which lie over its picture and which the operator can select. */
export interface PageLetters {
  readonly element: HTMLElement;
  /** Give the boxes that a match covers, in pixels from the corner of the page. */
  boxesOf(match: TextMatch): Box[];
  /** Give the part of the page's text that a selection holds. */
  readSelected(range: Range): string;
}

//////////////////////////////////////////////////////////////////////
// READ PAGE TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Joins the runs of a page to one text, with a line end where the page has one
 *
 * @param content - the text of a page as PDF.js reads it
 * @returns the text
 * @example
 * Input: two runs "Total" with a line end and "12"
 * Output: "Total\n12"
 */
export function joinPageText(content: PageContent): string {
  return content.items
    .map((item) =>
      "str" in item ? `${item.str}${item.hasEOL ? "\n" : ""}` : "",
    )
    .join("");
}

//////////////////////////////////////////////////////////////////////
// DRAW PAGE LETTERS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lays the letters of a page over its picture, invisible, so the operator
 *   can select them and a match knows where it stands
 *
 * @param page - the page
 * @returns the letters, whose element is not on the page yet
 * @throws what PDF.js throws when the text of the page is damaged
 * @example
 * Input: await drawPageLetters(the first page of a report)
 * Output: a PageLetters whose element holds one span for each run
 */
export async function drawPageLetters(
  page: PDFPageProxy,
): Promise<PageLetters> {
  const content = await page.getTextContent();
  const element = document.createElement("div");
  element.className = "pdf-letters";
  // A page can count in units larger than a point, which its size already holds
  element.style.setProperty(
    "--total-scale-factor",
    `calc(var(--page-scale) * ${String(page.userUnit)})`,
  );
  const layer = new TextLayer({
    textContentSource: content,
    container: element,
    viewport: page.getViewport({ scale: 1 }),
  });
  await layer.render();
  const end = document.createElement("div");
  end.className = "pdf-letters-end";
  element.append(end);

  const runs: TextRun[] = [];
  let start = 0;
  let place = 0;
  for (const item of content.items) {
    if ("str" in item) {
      const runElement = layer.textDivs[place];
      place += 1;
      if (runElement !== undefined && item.str !== "") {
        runs.push({ element: runElement, start, length: item.str.length });
      }
      start += item.str.length + (item.hasEOL ? 1 : 0);
    }
  }
  const text = joinPageText(content);

  /** Give the box of a part of a run, in pixels from the corner of the page. */
  function dplBoxOf(run: TextRun, from: number, to: number): Box | null {
    const letters = run.element.firstChild;
    if (letters === null) {
      return null;
    }
    const range = document.createRange();
    range.setStart(letters, from);
    range.setEnd(letters, to);
    const box = range.getBoundingClientRect();
    const corner = element.parentElement?.getBoundingClientRect() ?? box;
    return {
      left: box.left - corner.left,
      top: box.top - corner.top,
      width: box.width,
      height: box.height,
    };
  }

  return {
    element,
    boxesOf: (match) =>
      runs
        .filter(
          (run) =>
            run.start < match.end && run.start + run.length > match.start,
        )
        .map((run) =>
          dplBoxOf(
            run,
            Math.max(0, match.start - run.start),
            Math.min(run.length, match.end - run.start),
          ),
        )
        .filter((box) => box !== null),
    readSelected: (range) => {
      let from: number | null = null;
      let to = 0;
      for (const run of runs) {
        const letters = run.element.firstChild;
        if (letters !== null && range.intersectsNode(letters)) {
          const first =
            range.startContainer === letters ? range.startOffset : 0;
          const last =
            range.endContainer === letters ? range.endOffset : run.length;
          from ??= run.start + first;
          to = run.start + last;
        }
      }
      return from === null
        ? ""
        : text.slice(from, to).replaceAll(NULL_CHARACTER, "");
    },
  };
}
