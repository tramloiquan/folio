//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { FromFrame } from "../frame_link";

import type { Box, PageColumn } from "./page_column";
import type { PageLetters } from "./page_text";
import type { PageTexts } from "./page_texts";
import {
  buildQueryPattern,
  findMatches,
  foldText,
  type TextMatch,
} from "./text_fold";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** More matches are not counted, so a short query in a long PDF stays quick. */
const MAX_MATCH_COUNT = 10_000;

/** While pages are read, the count goes out at most this often, in milliseconds. */
const REPORT_GAP_MS = 100;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A match by its page and its place among the matches of that page. */
interface MatchPlace {
  readonly pageNumber: number;
  readonly index: number;
}

/** What find needs. */
export interface PageFindOptions {
  readonly pageCount: number;
  readonly column: PageColumn;
  readonly texts: PageTexts;
  /** Give the letters that are on the page now. */
  readonly readLetters: () => ReadonlyMap<number, PageLetters>;
  readonly send: (message: FromFrame<"pdf">) => void;
}

/** The find state of an open PDF. */
export interface PageFind {
  /** Find a query from the page on the screen on, or move to another match; `clear` ends it. */
  find(query: string, direction: "next" | "previous" | "clear"): void;
  /** Take in the text of a page that was just read. */
  addPage(pageNumber: number, text: string): void;
  /** Mark the matches of a page whose letters were just laid on it. */
  markPage(pageNumber: number, letters: PageLetters): void;
  /** Stop, and send nothing more. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// CREATE PAGE FIND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the box of a match on a page, in shares of the page, so it grows
 *   with the zoom
 *
 * @param holder - the holder of the page
 * @param box - the box, in pixels from the corner of the page
 * @param isCurrent - whether it is the current match
 * @returns the mark
 * @example
 * Input: cpfBuildMark(holder, { left: 72, top: 90, width: 40, height: 12 }, true)
 * Output: a div with the classes find-match and find-current
 */
function cpfBuildMark(
  holder: HTMLElement,
  box: Box,
  isCurrent: boolean,
): HTMLElement {
  const { width, height } = holder.getBoundingClientRect();
  const mark = document.createElement("div");
  mark.className = isCurrent ? "find-match find-current" : "find-match";
  mark.style.left = `${String((100 * box.left) / width)}%`;
  mark.style.top = `${String((100 * box.top) / height)}%`;
  mark.style.width = `${String((100 * box.width) / width)}%`;
  mark.style.height = `${String((100 * box.height) / height)}%`;
  return mark;
}

/**
 * - Makes the find state of an open PDF
 * - The text of all pages is read once, and matches show and count up while
 *   the reading goes on
 *
 * @param options - the pages, their texts, and the way to the window page
 * @returns the find state
 * @example
 * Input: createPageFind(options).find("lãi suất", "next") on a PDF with 3 matches
 * Output: the window page hears { kind: "find_result", count: 3, index: 1, progress: "done" }
 */
export function createPageFind(options: Readonly<PageFindOptions>): PageFind {
  const { column, texts, pageCount } = options;
  const matchMap = new Map<number, readonly TextMatch[]>();
  let query = "";
  let pattern: RegExp | null = null;
  let isActive = false;
  let count = 0;
  let current: MatchPlace | null = null;
  let isRevealing = false;
  let hasText = false;
  let startPage = 1;
  let wantsLast = false;
  let reportTimer: ReturnType<typeof setTimeout> | null = null;

  /** Find the matches of one page. */
  function cpfSearchPage(pageNumber: number, text: string): void {
    if (pattern !== null && count < MAX_MATCH_COUNT) {
      const matches = findMatches(
        foldText(text),
        pattern,
        MAX_MATCH_COUNT - count,
      );
      if (matches.length > 0) {
        matchMap.set(pageNumber, matches);
        count += matches.length;
      }
    }
  }

  /** Tell the window page the count, the place of the current match, and how far the reading is. */
  function cpfReport(): void {
    if (reportTimer !== null) {
      clearTimeout(reportTimer);
      reportTimer = null;
    }
    let index = 0;
    if (current !== null) {
      for (const [pageNumber, matches] of matchMap) {
        index += pageNumber < current.pageNumber ? matches.length : 0;
      }
      index += current.index + 1;
    }
    let progress: "reading" | "done" | "no_text" = "done";
    if (isActive && !texts.isWhole()) {
      progress = "reading";
    } else if (isActive && !hasText) {
      progress = "no_text";
    }
    options.send({ kind: "find_result", count, index, progress });
  }

  /** Draw the marks of a page again. */
  function cpfDrawMarks(pageNumber: number, letters: PageLetters): void {
    const holder = column.holderOf(pageNumber);
    holder.querySelector(".pdf-marks")?.remove();
    const matches = matchMap.get(pageNumber);
    if (matches === undefined) {
      return;
    }
    const layer = document.createElement("div");
    layer.className = "pdf-marks";
    matches.forEach((match, index) => {
      const isCurrent =
        current?.pageNumber === pageNumber && current.index === index;
      const boxes = letters.boxesOf(match);
      layer.append(...boxes.map((box) => cpfBuildMark(holder, box, isCurrent)));
      const [firstBox] = boxes;
      if (isCurrent && isRevealing && firstBox !== undefined) {
        isRevealing = false;
        column.showPart(pageNumber, firstBox);
      }
    });
    holder.insertBefore(layer, letters.element);
  }

  /** Draw the marks of every page that has its letters. */
  function cpfDrawAllMarks(): void {
    options.readLetters().forEach((letters, pageNumber) => {
      cpfDrawMarks(pageNumber, letters);
    });
  }

  /** Make a match the current one and bring it into view. */
  function cpfShow(place: MatchPlace): void {
    current = place;
    isRevealing = true;
    if (!options.readLetters().has(place.pageNumber)) {
      // Its letters are laid on the page once it is near the screen, and `markPage` then goes on
      column.showPage(place.pageNumber);
    }
    cpfDrawAllMarks();
  }

  /** Give the first match in a direction, from a page on and around the end, or null. */
  function cpfFirstFrom(fromPage: number, step: 1 | -1): MatchPlace | null {
    for (let offset = 0; offset < pageCount; offset += 1) {
      const pageNumber =
        ((fromPage - 1 + step * offset + pageCount) % pageCount) + 1;
      const matches = matchMap.get(pageNumber);
      if (matches !== undefined) {
        return { pageNumber, index: step === 1 ? 0 : matches.length - 1 };
      }
      // A page that is not read yet may hold the match that comes first
      if (texts.textOf(pageNumber) === null) {
        return null;
      }
    }
    return null;
  }

  /** Give the match beside the current one. */
  function cpfBeside(place: MatchPlace, step: 1 | -1): MatchPlace | null {
    const matches = matchMap.get(place.pageNumber) ?? [];
    const index = place.index + step;
    return index >= 0 && index < matches.length
      ? { pageNumber: place.pageNumber, index }
      : cpfFirstFrom(
          ((place.pageNumber - 1 + step + pageCount) % pageCount) + 1,
          step,
        );
  }

  /** Forget the last query and every mark. */
  function cpfClear(): void {
    matchMap.clear();
    count = 0;
    current = null;
    isRevealing = false;
    pattern = null;
    query = "";
  }

  /** Look for the first match of a new query, as far as the pages are read. */
  function cpfSeekFirst(): void {
    const place = cpfFirstFrom(startPage, wantsLast ? -1 : 1);
    if (place !== null) {
      cpfShow(place);
    }
  }

  return {
    find: (text, direction) => {
      isActive = direction !== "clear";
      if (!isActive || text !== query) {
        cpfClear();
        query = isActive ? text : "";
        pattern = buildQueryPattern(query);
        startPage = column.readVisible().current;
        wantsLast = direction === "previous";
        for (let page = 1; page <= pageCount; page += 1) {
          cpfSearchPage(page, texts.textOf(page) ?? "");
        }
        cpfDrawAllMarks();
        cpfSeekFirst();
      } else if (current !== null) {
        const next = cpfBeside(current, direction === "previous" ? -1 : 1);
        if (next !== null) {
          cpfShow(next);
        }
      }
      if (isActive) {
        // Also for an empty query, so the find bar can say at once that a scan has no text
        texts.readAll(startPage);
      }
      cpfReport();
    },
    addPage: (pageNumber, text) => {
      hasText ||= /\S/u.test(text);
      if (!isActive) {
        return;
      }
      cpfSearchPage(pageNumber, text);
      const letters = options.readLetters().get(pageNumber);
      if (letters !== undefined) {
        cpfDrawMarks(pageNumber, letters);
      }
      if (current === null) {
        cpfSeekFirst();
      }
      if (texts.isWhole()) {
        cpfReport();
      } else {
        reportTimer ??= setTimeout(cpfReport, REPORT_GAP_MS);
      }
    },
    markPage: cpfDrawMarks,
    close: () => {
      if (reportTimer !== null) {
        clearTimeout(reportTimer);
        reportTimer = null;
      }
      cpfClear();
    },
  };
}
