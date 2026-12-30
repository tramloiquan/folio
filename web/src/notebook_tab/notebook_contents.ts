//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { PageContentsState } from "../markdown_tab";

import type { CellReading } from "./cell_layout";
import type { ContentsPageFrame } from "./contents_page_frame";
import type { NotebookCell } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A notebook with fewer headings has no contents, as a Markdown page. */
const MIN_HEADING_COUNT = 3;

/** A line that may be a heading: one with `#`, one that underlines the line above it, or HTML; the frame decides which are. */
const HEADING_LINE_PATTERN =
  /^ {0,3}(?:#{1,6}(?:[ \t]|$)|=+[ \t]*$|-+[ \t]*$)|<h[1-6][\s>]/gim;

/** The lines counted in each cell; a changed cell is a new object. */
const lineCountMap = new WeakMap<NotebookCell, number>();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a screen shows of the contents of a notebook. */
export interface NotebookContentsState {
  /** Whether the cells may hold enough headings, so the frame is wanted; it stays so from then on. */
  readonly isWanted: boolean;
  /** The choice of the settings, one for Markdown pages and notebooks. */
  readonly isShown: boolean;
  /** Whether the cells keep their full width beside the contents. */
  readonly hasRoom: boolean;
  /** The entries of the list, or null before the frame has counted. */
  readonly count: number | null;
  /** The panel over the cells is open. */
  readonly isOpen: boolean;
}

/** What the tab gives to its contents. */
export interface NotebookContentsOptions {
  readonly isShown: boolean;
  /** Ask the core to show or hide the contents, which every window then does. */
  readonly onShownChange: (isShown: boolean) => void;
  /** Hears each new state. */
  readonly onChange: () => void;
}

//////////////////////////////////////////////////////////////////////
// MAY HAVE CONTENTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Counts the lines of a Markdown cell that may be headings, once for each text
 *
 * @param cell - the cell
 * @returns the count; 0 for a code cell
 * @example
 * Input: mhcCountLines(a Markdown cell "# A\n\nText\n\n## B")
 * Output: 2
 */
function mhcCountLines(cell: NotebookCell): number {
  let count = lineCountMap.get(cell);
  if (count === undefined) {
    count =
      cell.kind === "markdown"
        ? (cell.source.match(HEADING_LINE_PATTERN)?.length ?? 0)
        : 0;
    lineCountMap.set(cell, count);
  }
  return count;
}

/**
 * - Tells whether the Markdown cells may hold as many headings as a list
 *   needs, so a notebook of code alone never loads the frame
 *
 * @param cellList - the cells
 * @returns true when they may; the frame counts the real headings
 * @example
 * Input: mayHaveContents([a Markdown cell with one heading, a code cell with ten comments])
 * Output: false
 */
export function mayHaveContents(cellList: readonly NotebookCell[]): boolean {
  let count = 0;
  for (const cell of cellList) {
    count += mhcCountLines(cell);
  }
  return count >= MIN_HEADING_COUNT;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** What one notebook tab knows of its contents, for as long as it is open. */
export class NotebookContents {
  readonly #options: Readonly<NotebookContentsOptions>;
  #state: NotebookContentsState;
  #openEntryList: readonly string[] = [];
  #frame: ContentsPageFrame | null = null;

  /**
   * - Starts with the choice of the settings and nothing counted
   *
   * @param options - the choice, and who hears of a change
   * @example
   * Input: new NotebookContents({ isShown: true, onShownChange, onChange })
   * Output: a state with isWanted false and count null
   */
  constructor(options: Readonly<NotebookContentsOptions>) {
    this.#options = options;
    this.#state = {
      isWanted: false,
      isShown: options.isShown,
      hasRoom: false,
      count: null,
      isOpen: false,
    };
  }

  /** What the screen shows; the same object until something changes. */
  get state(): NotebookContentsState {
    return this.#state;
  }

  /** The entries that are open, which the frame of a new view starts with. */
  get openEntryList(): readonly string[] {
    return this.#openEntryList;
  }

  /**
   * - Connects the frame on the screen
   *
   * @param frame - the frame
   * @returns what disconnects it; the count and the open entries stay
   * @example
   * Input: attach(frame), then press() in a narrow tab
   * Output: the frame opens its panel
   */
  attach(frame: ContentsPageFrame): () => void {
    this.#frame = frame;
    return () => {
      this.#frame = null;
      this.#change({ isOpen: false });
    };
  }

  /**
   * - Looks whether the cells may hold enough headings; once they may, the
   *   frame stays, so typing never makes it load again
   *
   * @param cellList - the cells as they are now
   * @example
   * Input: noteCells(cells with a title and two sections)
   * Output: isWanted is true
   */
  noteCells(cellList: readonly NotebookCell[]): void {
    if (!this.#state.isWanted && mayHaveContents(cellList)) {
      this.#change({ isWanted: true });
    }
  }

  /**
   * - Keeps the choice of the settings, one for every page and notebook
   *
   * @param isShown - beside the cells when true
   * @example
   * Input: setShown(false)
   * Output: the column beside the cells goes, and the cells stand in the middle
   */
  setShown(isShown: boolean): void {
    this.#change({ isShown });
  }

  /**
   * - Keeps whether the cells have room for the contents beside them
   *
   * @param hasRoom - as the screen measured it
   * @example
   * Input: noteRoom(false) after the window became narrow
   * Output: the button opens a panel from now on
   */
  noteRoom(hasRoom: boolean): void {
    this.#change({ hasRoom });
  }

  /**
   * - Keeps what the frame counted, and whether its panel is open
   *
   * @param state - as the frame sent it; its room is the one it was told
   * @example
   * Input: noteState({ count: 12, hasRoom: true, isOpen: false })
   * Output: the Contents button shows
   */
  noteState(state: PageContentsState): void {
    this.#change({ count: state.count, isOpen: state.isOpen });
  }

  /**
   * - Keeps the entries that are open, for as long as the tab is
   *
   * @param idList - their ids, as the frame sent them
   * @example
   * Input: noteOpenEntries(["a1:h-cash"])
   * Output: the next frame of the tab starts with that entry open
   */
  noteOpenEntries(idList: readonly string[]): void {
    this.#openEntryList = idList;
  }

  /**
   * - Tells the frame where the operator reads
   *
   * @param reading - the cell and the headings of it that have passed
   * @example
   * Input: noteReading({ key: "a1", count: 2, line: null })
   * Output: the second heading of a1 is marked in the list
   */
  noteReading(reading: CellReading): void {
    this.#frame?.mark(reading);
  }

  /**
   * - Runs the Contents button: with room beside the cells it asks for the
   *   other choice, which comes back through `setShown`; without room it opens
   *   or closes the panel
   *
   * @example
   * Input: press() with room and the contents shown
   * Output: onShownChange(false)
   */
  press(): void {
    if (this.#state.hasRoom) {
      this.#options.onShownChange(!this.#state.isShown);
    } else {
      this.#frame?.toggle();
    }
  }

  /**
   * - Closes the panel over the cells, when another tab comes in front
   *
   * @example
   * Input: closePanel() with the panel open
   * Output: the notebook comes back with no panel over it
   */
  closePanel(): void {
    if (this.#state.isOpen) {
      this.#frame?.toggle();
    }
  }

  /**
   * - Publishes a change, unless every part is as it was
   *
   * @param change - the parts that change
   * @example
   * Input: #change({ hasRoom: true }) twice
   * Output: onChange runs once
   */
  #change(change: Partial<NotebookContentsState>): void {
    const next = { ...this.#state, ...change };
    const { isWanted, isShown, hasRoom, count, isOpen } = this.#state;
    const isSame =
      next.isWanted === isWanted &&
      next.isShown === isShown &&
      next.hasRoom === hasRoom &&
      next.count === count &&
      next.isOpen === isOpen;
    if (!isSame) {
      this.#state = next;
      this.#options.onChange();
    }
  }
}
