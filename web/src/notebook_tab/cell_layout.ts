//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type BlockPlace, MAX_HEADING_COUNT } from "../frame_link";

import type { NotebookCell, NotebookSnapshot } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The margin of the cells at the left and at the right, in px. */
const COLUMN_SIDE = 24;

/** The width the cells keep beside the contents, in px, per `#### Contents of a Notebook`. */
const MIN_CELLS_WIDTH = 800;

/** The space between two cells, in px. */
export const CELL_GAP = 16;

/** The space over the first cell, in px, where its menu stands clear of the title that opens most notebooks. */
export const LIST_START = 40;

/** The width of the gutter with the run number, in px. */
export const GUTTER_WIDTH = 48;

/** The space inside a code box, over and under its lines, in px. */
const BOX_PADDING = 12;

/** The space between a code box and its outputs, in px. */
export const BLOCK_GAP = 8;

/** The room under the last cell, for its bar with + Code and + Markdown, in px. */
export const LIST_END = 64;

/** The width of the contents beside the cells at the design font size, in px, per `#### Contents of a Notebook`. */
const CONTENTS_WIDTH = 272;

/** The heading being read is the last one whose top passed this share of the view, as on the Markdown page. */
const READ_LINE_SHARE = 1 / 3;

/** Editors exist this many view heights above and below the view, as the frame draws its blocks. */
const NEAR_SCREENS = 1;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The heights of one cell, in whole px. */
export interface CellSize {
  readonly key: string;
  /** The code box or the source of a Markdown cell; 0 when only its block shows. */
  readonly boxHeight: number;
  /** The room of its block; 0 when it has none. */
  readonly blockHeight: number;
}

/** Where everything of a notebook stands in the scroll area. */
export interface NotebookLayout {
  /** The top of each cell, in the order of the cells. */
  readonly topMap: ReadonlyMap<string, number>;
  /** The end of each cell. */
  readonly endMap: ReadonlyMap<string, number>;
  readonly placeList: readonly BlockPlace[];
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

/** Where the operator reads: the last Markdown cell that began over the read line, and what of it has passed. */
export interface CellReading {
  /** Null above the first Markdown cell. */
  readonly key: string | null;
  /** How many headings of the cell have passed the read line. */
  readonly count: number;
  /** The line of its open source at the read line, which counts in place of the headings; null while it is drawn. */
  readonly line: number | null;
}

//////////////////////////////////////////////////////////////////////
// IS SOURCE OPEN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether a Markdown cell shows its source in place of its drawing: it
 *   is edited, or it holds the current match of Find
 *
 * @param cell - the cell
 * @param snapshot - the chosen cell, the mode, and the find
 * @returns whether it does; false for a code cell, whose code always shows
 * @example
 * Input: isSourceOpen(a Markdown cell, a snapshot whose current match is in it)
 * Output: true
 */
export function isSourceOpen(
  cell: NotebookCell,
  snapshot: Pick<NotebookSnapshot, "chosenKey" | "mode" | "find">,
): boolean {
  const { chosenKey, mode, find } = snapshot;
  const isEdited = cell.key === chosenKey && mode === "edit";
  return (
    cell.kind === "markdown" && (isEdited || find.current?.key === cell.key)
  );
}

//////////////////////////////////////////////////////////////////////
// MEASURE CONTENTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the width of the contents, which grows with the font size, and
 *   whether the cells keep their width of 800 px beside them
 *
 * @param areaWidth - the width of the scroll area, in px
 * @param fontScale - the font size as a share of the size of the design
 * @returns the width in px, and whether there is room
 * @example
 * Input: measureContents(1072, 1)
 * Output: { width: 272, hasRoom: true }
 */
export function measureContents(
  areaWidth: number,
  fontScale: number,
): { readonly width: number; readonly hasRoom: boolean } {
  const width = Math.round(CONTENTS_WIDTH * fontScale);
  return {
    width,
    hasRoom: areaWidth >= MIN_CELLS_WIDTH + width,
  };
}

//////////////////////////////////////////////////////////////////////
// FIND READING FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds where the operator reads: the last Markdown cell whose top passed a
 *   third of the view, with the headings of it that passed too
 * - A cell whose headings have no known place counts as passed once its end
 *   has, and before that with its first heading alone
 *
 * @param layout - where the cells stand
 * @param cellList - the cells in their order
 * @param view - the first px on the screen, and the height of the view
 * @param readTops - gives where the headings of a drawn cell stand under its top, or null
 * @returns the reading, and the height of the read line under the top of the cell
 * @example
 * Input: findReading(layout, cellList, { top: 900, height: 600 }, readTops) with the headings of "a" at 1,000 and 1,300
 * Output: { reading: { key: "a", count: 1, line: null }, height: 100 }
 */
export function findReading(
  layout: NotebookLayout,
  cellList: readonly NotebookCell[],
  view: { readonly top: number; readonly height: number },
  readTops: (key: string) => readonly number[] | null,
): { readonly reading: CellReading; readonly height: number } {
  const readLine = view.top + view.height * READ_LINE_SHARE;
  const cell = cellList.findLast(
    ({ key, kind }) =>
      kind === "markdown" && (layout.topMap.get(key) ?? Infinity) <= readLine,
  );
  const key = cell?.key ?? null;
  const height = readLine - (layout.topMap.get(key ?? "") ?? readLine);
  const isPast = (layout.endMap.get(key ?? "") ?? Infinity) <= readLine;
  const tops = key === null ? [] : readTops(key);
  const count = isPast
    ? MAX_HEADING_COUNT
    : (tops?.filter((top) => top <= height).length ?? 1);
  return { reading: { key, count, line: null }, height };
}

//////////////////////////////////////////////////////////////////////
// COUNT BOX HEIGHT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the height of a code box from its text, since code does not wrap
 *
 * @param source - the code
 * @param lineHeight - the height of a line, in px
 * @returns the height in whole px
 * @example
 * Input: countBoxHeight("a\nb", 22)
 * Output: 68
 */
export function countBoxHeight(source: string, lineHeight: number): number {
  let lineCount = 1;
  let at = source.indexOf("\n");
  while (at !== -1) {
    lineCount += 1;
    at = source.indexOf("\n", at + 1);
  }
  return Math.ceil(lineCount * lineHeight) + 2 * BOX_PADDING;
}

//////////////////////////////////////////////////////////////////////
// LAYOUT CELLS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Places every cell and block in a scroll area, one under the other in a
 *   column that uses the width of the area, with a margin on each side and no
 *   greatest width
 *
 * @param sizeList - the heights of the cells, in their order
 * @param areaWidth - the width of the scroll area, in px
 * @returns the tops of the cells, the places of the blocks, and the height of the list
 * @example
 * Input: layoutCells([{ key: "a", boxHeight: 46, blockHeight: 20 }], 1000)
 * Output: the cell at 40, its block at { top: 94, left: 72, width: 904 }, and the height 178
 */
export function layoutCells(
  sizeList: readonly CellSize[],
  areaWidth: number,
): NotebookLayout {
  const width = Math.max(GUTTER_WIDTH, Math.floor(areaWidth) - 2 * COLUMN_SIDE);
  const left = COLUMN_SIDE;
  const topMap = new Map<string, number>();
  const endMap = new Map<string, number>();
  const placeList: BlockPlace[] = [];
  let top = LIST_START;
  for (const { key, boxHeight, blockHeight } of sizeList) {
    topMap.set(key, top);
    const hasBoth = boxHeight > 0 && blockHeight > 0;
    const blockTop = top + boxHeight + (hasBoth ? BLOCK_GAP : 0);
    placeList.push({
      key,
      top: blockTop,
      left: left + GUTTER_WIDTH,
      width: width - GUTTER_WIDTH,
    });
    top = blockTop + blockHeight;
    endMap.set(key, top);
    top += CELL_GAP;
  }
  return {
    topMap,
    endMap,
    placeList,
    left,
    width,
    height: top - CELL_GAP + LIST_END,
  };
}

//////////////////////////////////////////////////////////////////////
// LIST NEAR KEYS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the cells near the visible part, which get an editor
 *
 * @param layout - where the cells stand
 * @param viewTop - the first px of the list on the screen
 * @param viewHeight - the height of the visible part
 * @returns the keys of those cells
 * @example
 * Input: listNearKeys(layout, 0, 600)
 * Output: the keys of the cells whose part lies above 1,200 px
 */
export function listNearKeys(
  layout: NotebookLayout,
  viewTop: number,
  viewHeight: number,
): ReadonlySet<string> {
  const from = viewTop - viewHeight * NEAR_SCREENS;
  const to = viewTop + viewHeight * (1 + NEAR_SCREENS);
  return new Set(
    [...layout.topMap]
      .filter(
        ([key, top]) => top <= to && (layout.endMap.get(key) ?? 0) >= from,
      )
      .map(([key]) => key),
  );
}

//////////////////////////////////////////////////////////////////////
// LIST MOVED PLACES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the places that differ from the last ones sent to the frame
 *
 * @param before - the places the frame has
 * @param after - the places as they are now
 * @returns the ones to send
 * @example
 * Input: listMovedPlaces([a at 0, b at 100], [a at 0, b at 120])
 * Output: [b at 120]
 */
export function listMovedPlaces(
  before: readonly BlockPlace[],
  after: readonly BlockPlace[],
): BlockPlace[] {
  const placeMap = new Map(before.map((place) => [place.key, place]));
  return after.filter((place) => {
    const old = placeMap.get(place.key);
    return (
      old?.top !== place.top ||
      old.left !== place.left ||
      old.width !== place.width
    );
  });
}

//////////////////////////////////////////////////////////////////////
// COUNT ANCHOR SHIFT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives how far the cell at the top of the view moved between two layouts,
 *   so the view can follow it and the text under the operator's eyes stays
 * - A change inside that cell itself moves nothing, such as an output that
 *   grows at its end while the operator reads it
 *
 * @param before - the layout that is on the screen
 * @param after - the new one
 * @param viewTop - the first px of the list on the screen
 * @returns the shift in px; 0 at the very top, and when no cell of the view is left
 * @example
 * Input: countAnchorShift(before, after, 900) when a cell above grew by 500
 * Output: 500
 */
export function countAnchorShift(
  before: NotebookLayout,
  after: NotebookLayout,
  viewTop: number,
): number {
  let shift = 0;
  if (viewTop > 0) {
    for (const [key, top] of before.topMap) {
      const next = after.topMap.get(key);
      if ((before.endMap.get(key) ?? 0) > viewTop && next !== undefined) {
        shift = next - top;
        break;
      }
    }
  }
  return shift;
}
