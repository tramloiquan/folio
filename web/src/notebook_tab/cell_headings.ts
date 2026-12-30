//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { decodePercent } from "../markdown_tab";

import type { NotebookCell } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A heading line of a Markdown cell, or an anchor that raw HTML names. */
const ANCHOR_LINE_PATTERN =
  /^ {0,3}#{1,6}[ \t]+(.+)$|<a\s[^>]*?\b(?:id|name)\s*=\s*["']([^"']+)["']/gm;

/** What two spellings of one anchor may differ in: GitHub, Jupyter, and hand-written ones all vary. */
const ANCHOR_NOISE_PATTERN = /[^\p{L}\p{M}\p{N}]+/gu;

//////////////////////////////////////////////////////////////////////
// FIND HEADING FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the first Markdown cell that holds an anchor, by its letters and
 *   digits alone, since GitHub, Jupyter, and writers spell anchors differently
 *
 * @param cellList - the cells of the notebook
 * @param anchor - the anchor of a link, with no `#`
 * @returns the key of the cell, or null
 * @example
 * Input: findHeading([a cell "## Daily prices"], "Daily-Prices")
 * Output: the key of that cell
 */
export function findHeading(
  cellList: readonly NotebookCell[],
  anchor: string,
): string | null {
  const plain = (text: string): string =>
    text.toLowerCase().replace(ANCHOR_NOISE_PATTERN, "");
  const wanted = plain(decodePercent(anchor));
  const found = cellList.find(
    (cell) =>
      cell.kind === "markdown" &&
      [...cell.source.matchAll(ANCHOR_LINE_PATTERN)].some(
        (match) => plain(match[1] ?? match[2] ?? "") === wanted,
      ),
  );
  return found?.key ?? null;
}
