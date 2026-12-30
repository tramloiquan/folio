//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type {
  CallError,
  NotebookEnvironments,
  NotebookPythonState,
  PythonEnd,
} from "../bridge_client";

import type { NotebookContentsState } from "./notebook_contents";
import type { NotebookFindState } from "./notebook_find";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Any value of a JSON text. */
export type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | JsonObject;

/** A JSON object of the notebook file. */
export interface JsonObject {
  readonly [name: string]: JsonValue;
}

/** What a cell holds. */
export type CellKind = "code" | "markdown" | "raw";

/** A cell as it stood in the file, which decides what a save copies. */
export interface CellOrigin {
  /** The cell's own part of the file text. */
  readonly text: string;
  readonly kind: CellKind;
  readonly source: string;
  /** Whether the file writes the source as a list of lines. */
  readonly isSourceList: boolean;
  readonly runNumber: number | null;
  readonly outputs: readonly JsonObject[];
}

/** One cell as the tab holds it; a change makes a new object. */
export interface NotebookCell {
  /** The id in the file, or a key of the tab's own. */
  readonly key: string;
  /** The id that a save writes for a new cell; null when the file has none for it. */
  readonly newId: string | null;
  readonly kind: CellKind;
  readonly source: string;
  readonly runNumber: number | null;
  /** In the form of the notebook file. */
  readonly outputs: readonly JsonObject[];
  readonly attachments: JsonObject;
  /** The code that gave the run number, for the mark "edited"; null for a cell that never ran. */
  readonly ranSource: string | null;
  /** Null for a cell made in Folio. */
  readonly origin: CellOrigin | null;
}

/** The two modes of the cells. */
export type NotebookMode = "edit" | "command";

/** What the tab shows of its file. */
export type NotebookViewKind = "cells" | "text";

/** Why the file shows as text. */
export type NotebookTextReason =
  | { readonly kind: "not_a_notebook" }
  | { readonly kind: "not_utf8" }
  | { readonly kind: "old_format"; readonly format: number };

/** What keeps Python from running, or what became of it. */
export type PythonProblem =
  /** The core refused a run, a pick, or a restart; the failure is null for one outside the contract. */
  | {
      readonly kind: "refused";
      readonly failure: CallError | null;
      readonly message: string;
    }
  | { readonly kind: "ended"; readonly end: PythonEnd }
  | { readonly kind: "stop_ignored" }
  | { readonly kind: "search_failed"; readonly message: string };

/** What a screen shows of the Python of a notebook. */
export interface PythonSnapshot {
  readonly state: "not_started" | NotebookPythonState;
  readonly isSearching: boolean;
  /** The last search, or null before the first answer. */
  readonly environments: NotebookEnvironments | null;
  /** The environment and version that `ready` named; null while no Python runs. */
  readonly running: {
    readonly folder: string;
    readonly version: string;
  } | null;
  readonly runningKey: string | null;
  readonly waitingKeys: readonly string[];
  readonly problem: PythonProblem | null;
}

/** Why no cell can run now. */
export interface RunBlock {
  readonly reason: string;
}

/** What a screen shows of a notebook tab. */
export interface NotebookSnapshot {
  readonly viewKind: NotebookViewKind;
  readonly textReason: NotebookTextReason | null;
  readonly cellList: readonly NotebookCell[];
  /** Whether the one shown cell is not in the file yet. */
  readonly isDraft: boolean;
  /** The language that the notebook names, in small letters; null when it names none. */
  readonly language: string | null;
  readonly chosenKey: string | null;
  readonly mode: NotebookMode;
  readonly python: PythonSnapshot;
  /** Why the run buttons are off, or null when a cell can run. */
  readonly runBlock: RunBlock | null;
  /** Whether the file has grown over what Folio opens. */
  readonly isTooLarge: boolean;
  /** Whether the server of a remote folder is there; true for a local one. */
  readonly isConnected: boolean;
  /** The height of each block that the frame reported, in px. */
  readonly blockHeightMap: ReadonlyMap<string, number>;
  /** Grows each time the chosen cell should take the focus and come into view. */
  readonly focusRequest: number;
  /** Grows each time a place of a cell should come into view, which `takePlaceWish` gives. */
  readonly placeRequest: number;
  /** The size of the code font of the settings in px, or null before they are known. */
  readonly fontSizePx: number | null;
  /** A problem of a frame, or null. */
  readonly problem: string | null;
  readonly find: NotebookFindState;
  readonly contents: NotebookContentsState;
}
