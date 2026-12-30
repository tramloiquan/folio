//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { cleanPageHtml } from "./dompurify_clean";
import { appendBlocks } from "./page_update";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How much HTML goes in at a time while a screen is being filled. */
const SCREEN_STEP_CHARS = 6_000;

/** How much HTML one slice of the rest holds; it takes a few frames of the screen. */
const SLICE_CHARS = 20_000;

/** How far the page is drawn before it shows, in heights of the window, so a first turn of the wheel finds text. */
const TOP_SCREENS = 1.5;

/** The line of the text at which a piece of the page begins. */
const PIECE_LINE_PATTERN = /data-line="(\d+)"/;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the frame passes to grow its page. */
export interface PageGrowthOptions {
  /** The root element of the page. */
  readonly root: HTMLElement;
  /** Runs after blocks came in, before the web view paints them. */
  readonly onAppended: () => void;
}

/** The first drawing of a page, from its top on. */
export interface PageGrowth {
  /** Take the pieces of a new page, and forget those of the last one. */
  start(pieces: readonly string[]): void;
  /** Draw what the window shows first. */
  drawTop(): void;
  /** Draw as far as a line of the text, with a screen below it. */
  drawToLine(line: number): void;
  /** Draw the next slice. */
  drawSlice(): void;
  /** Draw all that is left. */
  drawAll(): void;
  /** Tell whether every piece is drawn. */
  isWhole(): boolean;
}

//////////////////////////////////////////////////////////////////////
// CREATE PAGE GROWTH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a long page from its top on, so the operator reads its first screen
 *   while the rest is still cleaned and laid out
 * - New blocks only ever go below the drawn ones, so nothing on the screen moves
 *
 * @param options - the root of the page, and what runs after blocks came in
 * @returns the growth, which holds no page until `start`
 * @example
 * Input: start(pieces) of a page of 3,000 lines, then drawTop()
 * Output: the first screens stand in the root, and isWhole() is false
 */
export function createPageGrowth(
  options: Readonly<PageGrowthOptions>,
): PageGrowth {
  const { root, onAppended } = options;
  let restPieces: readonly string[] = [];

  /** Give the height of what is drawn. */
  function pgHeight(): number {
    return root.getBoundingClientRect().height;
  }

  /** Append the next pieces, up to a number of letters, and one piece at least. */
  function pgAppend(maxChars: number): void {
    let count = 0;
    let charCount = 0;
    while (count < restPieces.length && charCount < maxChars) {
      charCount += restPieces[count]?.length ?? 0;
      count += 1;
    }
    const html = restPieces.slice(0, count).join("");
    restPieces = restPieces.slice(count);
    appendBlocks(root, cleanPageHtml(html));
    onAppended();
  }

  /** Append pieces until the page has a height, or is whole. */
  function pgFill(height: number): void {
    while (restPieces.length > 0 && pgHeight() < height) {
      pgAppend(SCREEN_STEP_CHARS);
    }
  }

  return {
    start: (pieces) => {
      restPieces = pieces;
    },
    drawTop: () => {
      pgFill(window.innerHeight * TOP_SCREENS);
    },
    drawToLine: (line) => {
      const next = restPieces.findIndex(
        (piece) => Number(PIECE_LINE_PATTERN.exec(piece)?.[1] ?? 0) > line,
      );
      const wanted = restPieces.slice(
        0,
        next === -1 ? restPieces.length : next,
      );
      if (wanted.length > 0) {
        pgAppend(wanted.reduce((sum, piece) => sum + piece.length, 0));
      }
      pgFill(pgHeight() + window.innerHeight);
    },
    drawSlice: () => {
      pgAppend(SLICE_CHARS);
    },
    drawAll: () => {
      if (restPieces.length > 0) {
        pgAppend(Number.POSITIVE_INFINITY);
      }
    },
    isWhole: () => restPieces.length === 0,
  };
}
