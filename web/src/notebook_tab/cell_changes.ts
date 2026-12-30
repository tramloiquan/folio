//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { LoadPoint } from "../editor";

import type { CellKind, NotebookCell } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Eight letters and digits, the form in which Jupyter writes an id. */
const NEW_ID_BYTE_COUNT = 4;

/** The steps of undo that a cell list keeps. */
const MAX_HISTORY_COUNT = 200;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a switch between kinds takes from a cell, so that undo can bring it back. */
export type CellFace = Pick<
  NotebookCell,
  "kind" | "outputs" | "runNumber" | "ranSource"
>;

/** One change of the cell list. */
export type CellChange =
  | {
      readonly kind: "add";
      readonly index: number;
      readonly cell: NotebookCell;
    }
  | {
      readonly kind: "delete";
      readonly key: string;
      /** The cell that was chosen before the change that this one takes back. */
      readonly backKey?: string | null;
    }
  | { readonly kind: "move"; readonly key: string; readonly toIndex: number }
  | { readonly kind: "switch"; readonly key: string; readonly face: CellFace };

/** One step of undo: a change of the cells, or a text that came from outside. */
export type HistoryStep =
  | { readonly kind: "cells"; readonly change: CellChange }
  | { readonly kind: "load"; readonly point: LoadPoint };

/** The cells after a change, and the change that takes it back. */
export interface ChangedCells {
  readonly cellList: readonly NotebookCell[];
  readonly inverse: CellChange;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The steps of undo and redo of one cell list. */
export class CellHistory {
  readonly #undoList: HistoryStep[] = [];
  readonly #redoList: HistoryStep[] = [];

  /**
   * - Keeps the step that takes a new change back, and forgets what redo held
   *
   * @param inverse - the step
   * @example
   * Input: note({ kind: "cells", change: { kind: "delete", key: "a1" } }) after a1 was added
   * Output: the next undo deletes a1
   */
  note(inverse: HistoryStep): void {
    this.#undoList.push(inverse);
    this.#undoList.splice(0, this.#undoList.length - MAX_HISTORY_COUNT);
    this.#redoList.length = 0;
  }

  /**
   * - Takes the newest step in a direction off its list
   *
   * @param direction - undo or redo
   * @returns the step, or null when there is none
   * @example
   * Input: take("undo") of a new history
   * Output: null
   */
  take(direction: "undo" | "redo"): HistoryStep | null {
    const list = direction === "undo" ? this.#undoList : this.#redoList;
    return list.pop() ?? null;
  }

  /**
   * - Keeps the step that takes a taken one back, on the other list
   *
   * @param direction - the direction of the step that was taken
   * @param inverse - the step back
   * @example
   * Input: keepOpposite("undo", step)
   * Output: the next redo runs the step
   */
  keepOpposite(direction: "undo" | "redo", inverse: HistoryStep): void {
    (direction === "undo" ? this.#redoList : this.#undoList).push(inverse);
  }

  /**
   * - Forgets every step
   *
   * @example
   * Input: clear() after a version that is no notebook was loaded
   * Output: undo finds nothing
   */
  clear(): void {
    this.#undoList.length = 0;
    this.#redoList.length = 0;
  }
}

//////////////////////////////////////////////////////////////////////
// MAKE CELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes an empty cell with a key that no cell has, and an id for the file
 *   when the file has ids
 *
 * @param kind - what the cell holds
 * @param hasIds - whether the format of the file knows ids
 * @param takenKeys - the keys of the other cells
 * @returns the cell
 * @example
 * Input: makeCell("code", true, new Set(["a1"]))
 * Output: an empty code cell with the key and the new id "7f3a09c2"
 */
export function makeCell(
  kind: CellKind,
  hasIds: boolean,
  takenKeys: ReadonlySet<string>,
): NotebookCell {
  let key: string;
  do {
    key = Array.from(
      crypto.getRandomValues(new Uint8Array(NEW_ID_BYTE_COUNT)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
  } while (takenKeys.has(key));
  return {
    key,
    newId: hasIds ? key : null,
    kind,
    source: "",
    runNumber: null,
    outputs: [],
    attachments: {},
    ranSource: null,
    origin: null,
  };
}

//////////////////////////////////////////////////////////////////////
// CHANGE CELLS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Carries out a change of the cell list, and gives the change that takes it
 *   back
 *
 * @param cellList - the cells
 * @param change - what to do
 * @returns the new cells and the way back, or null when the cell is gone or
 *   stands there already
 * @example
 * Input: changeCells([a, b], { kind: "move", key: "b", toIndex: 0 })
 * Output: { cellList: [b, a], inverse: { kind: "move", key: "b", toIndex: 1 } }
 */
export function changeCells(
  cellList: readonly NotebookCell[],
  change: CellChange,
): ChangedCells | null {
  let changed: ChangedCells | null = null;
  if (change.kind === "add") {
    changed = {
      cellList: cellList.toSpliced(change.index, 0, change.cell),
      inverse: { kind: "delete", key: change.cell.key },
    };
  } else {
    const index = cellList.findIndex(({ key }) => key === change.key);
    const cell = cellList[index];
    if (cell !== undefined) {
      switch (change.kind) {
        case "delete":
          changed = {
            cellList: cellList.toSpliced(index, 1),
            inverse: { kind: "add", index, cell },
          };
          break;
        case "move":
          if (change.toIndex !== index && change.toIndex in cellList) {
            changed = {
              cellList: cellList
                .toSpliced(index, 1)
                .toSpliced(change.toIndex, 0, cell),
              inverse: { kind: "move", key: cell.key, toIndex: index },
            };
          }
          break;
        case "switch": {
          const { kind, outputs, runNumber, ranSource } = cell;
          if (kind !== change.face.kind) {
            changed = {
              cellList: cellList.with(index, { ...cell, ...change.face }),
              inverse: {
                kind: "switch",
                key: cell.key,
                face: { kind, outputs, runNumber, ranSource },
              },
            };
          }
          break;
        }
      }
    }
  }
  return changed;
}
