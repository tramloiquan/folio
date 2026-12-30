//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type CellMarks,
  explainPattern,
  type FindCount,
  findMatches,
  MAX_MATCH_COUNT,
  type TextMatch,
} from "../editor";

import type { NotebookCell } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One match, in the text of its cell. */
export interface CellMatch extends TextMatch {
  readonly key: string;
}

/** What the bar and the cells show of Find. */
export interface NotebookFindState {
  readonly isOpen: boolean;
  readonly query: string;
  readonly isMatchCase: boolean;
  readonly isRegex: boolean;
  /** Whether Replace was asked for, which a notebook cannot do. */
  readonly isReplaceAsked: boolean;
  readonly errorMessage: string | null;
  /** Null while there is nothing to look for. */
  readonly count: FindCount | null;
  /** Grows each time the field should take the focus. */
  readonly focusRequest: number;
  readonly current: CellMatch | null;
  /** The matches of each cell that has any. */
  readonly markMap: ReadonlyMap<string, CellMarks>;
}

/** What the operator can change in the bar. */
export type NotebookFindChange = Partial<
  Pick<NotebookFindState, "query" | "isMatchCase" | "isRegex">
>;

/** What the tab gives to its find. */
export interface NotebookFindOptions {
  readonly readCells: () => readonly NotebookCell[];
  readonly readChosenKey: () => string | null;
  /** Hears each new state. */
  readonly onChange: () => void;
  /** Brings a match into view and chooses its cell. */
  readonly onGo: (match: CellMatch) => void;
}

/** The matches of one cell, and the text in which they were found. */
interface FoundCell {
  readonly source: string;
  readonly matches: readonly TextMatch[];
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A bar that was never opened. */
export const EMPTY_NOTEBOOK_FIND: NotebookFindState = {
  isOpen: false,
  query: "",
  isMatchCase: false,
  isRegex: false,
  isReplaceAsked: false,
  errorMessage: null,
  count: null,
  focusRequest: 0,
  current: null,
  markMap: new Map(),
};

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The find of one notebook: its bar, the matches of all code and Markdown cells, and the current one. */
export class NotebookFind {
  readonly #options: Readonly<NotebookFindOptions>;
  #state: NotebookFindState = EMPTY_NOTEBOOK_FIND;
  /** What was found in each cell with the query of now. */
  #foundMap = new Map<string, FoundCell>();
  /** Every match in the order of the cells. */
  #matchList: readonly CellMatch[] = [];

  /**
   * - Starts with a closed bar
   *
   * @param options - the cells, and who hears of a match and of a new state
   * @example
   * Input: new NotebookFind({ readCells, readChosenKey, onChange, onGo })
   * Output: a find that marks nothing
   */
  constructor(options: Readonly<NotebookFindOptions>) {
    this.#options = options;
  }

  /** The state that the screen shows; the same object until something changes. */
  get state(): NotebookFindState {
    return this.#state;
  }

  /**
   * - Opens the bar, puts the focus into its field, and finds again what it
   *   looked for the last time, or a selected text
   *
   * @param isReplaceAsked - whether Replace was asked for, so the bar says that it does not work here
   * @param seed - the selected text, or an empty one
   * @example
   * Input: open(false, "load")
   * Output: the bar shows "load" and its count, and no cell moves
   */
  open(isReplaceAsked: boolean, seed: string): void {
    const { query, isRegex, focusRequest } = this.#state;
    this.#find(
      {
        isOpen: true,
        isReplaceAsked,
        query: seed !== "" && !isRegex ? seed : query,
        focusRequest: focusRequest + 1,
      },
      // Stays the current one when the bar was open with the same query
      this.#state.current,
    );
  }

  /**
   * - Changes what the bar looks for, and goes to the first match from the
   *   current one or the chosen cell on
   *
   * @param change - the parts that change
   * @example
   * Input: change({ query: "load" })
   * Output: every "load" is marked, and the first from here on is the current one
   */
  change(change: NotebookFindChange): void {
    const from = this.#state.current;
    this.#find(change, null);
    const next = this.#firstFrom(from);
    if (next !== undefined) {
      this.#go(next);
    }
  }

  /**
   * - Goes to the next match, and starts again at the top after the last
   *
   * @example
   * Input: next() on the last match of the third cell
   * Output: the first match of the notebook is the current one
   */
  next(): void {
    const at = this.#currentIndex;
    const list = this.#matchList;
    const match =
      at === -1 ? this.#firstFrom(null) : list[(at + 1) % list.length];
    if (match !== undefined) {
      this.#go(match);
    }
  }

  /**
   * - Goes to the match before, and goes on from the end after the first
   *
   * @example
   * Input: previous() on the first match of the notebook
   * Output: the last match is the current one
   */
  previous(): void {
    const list = this.#matchList;
    const first = this.#firstFrom(null);
    const at = this.#currentIndex;
    const from = at === -1 && first !== undefined ? list.indexOf(first) : at;
    const match = list.at(from - 1);
    if (match !== undefined) {
      this.#go(match);
    }
  }

  /**
   * - Closes the bar and takes every mark away; the query stays for the next time
   *
   * @example
   * Input: close() with 12 matches marked
   * Output: no cell has a mark
   */
  close(): void {
    if (this.#state.isOpen) {
      this.#find({ isOpen: false, isReplaceAsked: false }, null);
    }
  }

  /**
   * - Finds again after the cells changed, in the changed ones only; the
   *   current match stays while it is still at its place
   *
   * @example
   * Input: noteCells() after "load" was typed into the second cell
   * Output: the count is one more, and nothing scrolls
   */
  noteCells(): void {
    if (this.#state.isOpen) {
      this.#find({}, this.#state.current);
    }
  }

  /** The place of the current match among all of them, or -1. */
  get #currentIndex(): number {
    const { current } = this.#state;
    return current === null
      ? -1
      : this.#matchList.findIndex(
          ({ key, from }) => key === current.key && from === current.from,
        );
  }

  /**
   * - Gives the first match from a place on, or the first of the notebook when
   *   none follows
   *
   * @param from - a match to start at, or null for the start of the chosen cell
   * @returns the match; undefined when there is none
   * @example
   * Input: #firstFrom(null) with the third cell chosen and matches in the first and the fourth
   * Output: the match in the fourth cell
   */
  #firstFrom(from: CellMatch | null): CellMatch | undefined {
    const orderMap = new Map(
      this.#options.readCells().map(({ key }, index) => [key, index]),
    );
    const startKey = from?.key ?? this.#options.readChosenKey() ?? "";
    const startCell = orderMap.get(startKey) ?? 0;
    const startAt = from?.from ?? 0;
    return (
      this.#matchList.find((match) => {
        const cell = orderMap.get(match.key) ?? 0;
        return (
          cell > startCell || (cell === startCell && match.from >= startAt)
        );
      }) ?? this.#matchList[0]
    );
  }

  /**
   * - Makes a match the current one, and brings it into view
   *
   * @param match - the match
   * @example
   * Input: #go(the second match of 12)
   * Output: the bar says 2 of 12, and the cell of the match is chosen
   */
  #go(match: CellMatch): void {
    this.#show({}, match);
    this.#options.onGo(match);
  }

  /**
   * - Changes the state and finds what it asks for, each cell again only when
   *   its text or the query changed
   *
   * @param change - the parts of the state that change
   * @param current - the match that should stay the current one, or null
   * @example
   * Input: #find({ query: "a" }, null)
   * Output: the state holds the count and the marks of "a"
   */
  #find(change: Partial<NotebookFindState>, current: CellMatch | null): void {
    const before = this.#state;
    const next = { ...before, ...change };
    const errorMessage =
      next.isRegex && next.query !== "" ? explainPattern(next.query) : null;
    const isSameQuery =
      next.query === before.query &&
      next.isMatchCase === before.isMatchCase &&
      next.isRegex === before.isRegex;
    const known = isSameQuery ? this.#foundMap : new Map<string, FoundCell>();
    this.#foundMap = new Map();
    const matchList: CellMatch[] = [];
    const cellList =
      next.isOpen && next.query !== "" && errorMessage === null
        ? this.#options.readCells().filter(({ kind }) => kind !== "raw")
        : [];
    for (const { key, source } of cellList) {
      const old = known.get(key);
      const found =
        old?.source === source
          ? old
          : {
              source,
              matches: findMatches(
                source,
                { ...next, replacement: "" },
                MAX_MATCH_COUNT,
              ),
            };
      this.#foundMap.set(key, found);
      for (const match of found.matches) {
        if (matchList.length < MAX_MATCH_COUNT) {
          matchList.push({ ...match, key });
        }
      }
    }
    this.#matchList = matchList;
    this.#show({ ...change, errorMessage }, current);
  }

  /**
   * - Publishes the state with the count and the marks of the matches known now
   *
   * @param change - the other parts that change
   * @param current - the match to make the current one; it counts only while it is there
   * @example
   * Input: #show({}, the second match of 12)
   * Output: { count: { total: 12, index: 2, isCut: false }, current, markMap, ... }
   */
  #show(change: Partial<NotebookFindState>, current: CellMatch | null): void {
    const { markMap: before } = this.#state;
    this.#state = { ...this.#state, ...change, current };
    const index = this.#currentIndex;
    const isLooking = this.#foundMap.size > 0;
    const markMap = new Map<string, CellMarks>();
    for (const [key, { matches }] of this.#foundMap) {
      const at =
        index === -1 || current?.key !== key
          ? -1
          : matches.findIndex(({ from }) => from === current.from);
      if (matches.length > 0) {
        const old = before.get(key);
        // The same object for the same marks, so only a changed cell is drawn again
        markMap.set(
          key,
          old?.matches === matches && old.current === at
            ? old
            : { matches, current: at },
        );
      }
    }
    this.#state = {
      ...this.#state,
      current: index === -1 ? null : current,
      count: isLooking
        ? {
            total: this.#matchList.length,
            index: index + 1,
            isCut: this.#matchList.length >= MAX_MATCH_COUNT,
          }
        : null,
      markMap,
    };
    this.#options.onChange();
  }
}
