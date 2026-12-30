//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CallError, DocumentHead, OutsideChange } from "../bridge_client";

import type { Clock } from "./clock";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the last answer of the core says about the text of a file. */
export type SaveState =
  | { readonly status: "saved" }
  | { readonly status: "waiting" }
  | { readonly status: "saving" }
  | {
      readonly status: "conflict";
      readonly change: OutsideChange;
      readonly isOtherShown: boolean;
    }
  | { readonly status: "failed"; readonly failure: CallError };

/** How many matches a text holds, and which one is selected, counted from 1; 0 is none. */
export interface FindCount {
  readonly total: number;
  readonly index: number;
  readonly isCut: boolean;
}

/** What the find bar of a file asks for. */
export interface FindRequest {
  readonly query: string;
  readonly replacement: string;
  readonly isMatchCase: boolean;
  readonly isRegex: boolean;
}

/** The find bar of a file, and what it found; the count is null until the first one ends. */
export interface FindState extends FindRequest {
  readonly isOpen: boolean;
  readonly isReplaceShown: boolean;
  readonly errorMessage: string | null;
  readonly count: FindCount | null;
  /** Grows each time the field should take the focus. */
  readonly focusRequest: number;
}

/** What a screen shows of a file, beside its text. */
export interface EditorSnapshot {
  readonly saveState: SaveState;
  readonly isReadOnly: boolean;
  /** Whether Tab moves the focus out of the editor instead of indenting. */
  readonly isTabLeaving: boolean;
  readonly find: FindState;
}

/** The answer of `open_file` or `restore_edits` from which a file starts. */
export interface EditorFileOptions {
  readonly folderNumber: number;
  readonly path: string;
  readonly text: string;
  readonly head: DocumentHead;
  /** Whether the text is an edit that came back and is not in its file yet. */
  readonly isRestored?: boolean;
  readonly clock?: Clock;
}

/** A text with the load it grew from. */
export interface LoadPoint {
  readonly text: string;
  readonly loadNumber: number;
  readonly isReadOnly: boolean;
}

/** Another holder of the newest text of a file, such as the cells of a notebook tab. */
export interface TextSource {
  /** Give the whole text as it is now, with \n between its lines. */
  readonly readText: () => string;
  /** Hear that a text of the file took the place of the old one, which `before` holds. */
  readonly onLoad: (before: LoadPoint) => void;
}

/** Where and how a file is drawn. */
export interface AttachOptions {
  readonly root: ShadowRoot;
  readonly isFocused: boolean;
  /** Gets the first line on the screen, counted from 1, after each scroll. */
  readonly onScroll: (line: number) => void;
}
