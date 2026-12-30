//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  defaultKeymap,
  history,
  historyKeymap,
  redo,
  undo,
} from "@codemirror/commands";
import { bracketMatching, indentUnit } from "@codemirror/language";
import {
  Annotation,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  keymap,
  placeholder,
} from "@codemirror/view";

import { findLanguage } from "../code_colors";
import { logger as rootLogger } from "../sysconf";

import { autoPairs, PAIR_LANGUAGE } from "./auto_pairs";
import { caretGuard } from "./caret_guard";
import { INDENT_KEY, LANGUAGE_SLOT } from "./editor_state";
import { codeColors, EDITOR_THEME } from "./editor_theme";
import type { TextMatch } from "./find_matches";
import { hiddenMarks } from "./hidden_marks";
import { smallestChange } from "./text_change";

const logger = rootLogger.bind({ src: "src/editor/cell_editor.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** One step of indentation in a cell, as Python writes it. */
const CELL_INDENT = "    ";

/** Marks a text that the owner put in, which is no typing. */
const isFromOwner = Annotation.define<true>();

/** A selection longer than this is not what the operator looks for. */
const MAX_FIND_SEED_CHARS = 100;

/** The room kept over and under a place that comes into view, in px, which clears the find bar with its line about Replace. */
const PLACE_MARGIN_PX = 104;

/** The room kept beside it, in px. */
const PLACE_SIDE_PX = 24;

/** The look of a match, and of the current one, which carries the colors of a selected text. */
const MATCH_MARK = Decoration.mark({ class: "cm-searchMatch" });
const CURRENT_MARK = Decoration.mark({
  class: "cm-searchMatch cm-searchMatch-selected cm-selectedText cm-cellMatch",
});

/** Puts other marks on the text. */
const putMarks = StateEffect.define<DecorationSet>();

/** The marks of Find on the text, which move along with an edit. */
const MARK_FIELD = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (marks, transaction) =>
    transaction.effects.findLast((effect) => effect.is(putMarks))?.value ??
    marks.map(transaction.changes),
  // Low, so a mark stands around the colored words in it and not in each of them
  provide: (field) => Prec.low(EditorView.decorations.from(field)),
});

/** How a cell differs from a whole file: the box around it has the background, and a scroll bar lies in the room under the last line. */
const CELL_THEME = EditorView.theme({
  "&": { backgroundColor: "transparent" },
  ".cm-scroller": {
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "thin",
  },
  ".cm-content": { padding: "var(--space-12) 0" },
  ".cm-line": { padding: "0 var(--space-12)" },
  ".cm-placeholder": { color: "var(--ink-400)" },
  // The cell keeps its own selection, so the current match has the fill of one
  ".cm-searchMatch.cm-cellMatch": { backgroundColor: "var(--iris-750)" },
});

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The undo history and the cursor that a closed cell editor leaves for the next one. */
export interface CellEditorMemory {
  readonly state: EditorState;
}

/** What Find found in a cell: every match, and the place of the current one among them, or -1. */
export interface CellMarks {
  readonly matches: readonly TextMatch[];
  readonly current: number;
}

/** What makes the editor of a cell. */
export interface CellEditorOptions {
  readonly root: ShadowRoot;
  readonly text: string;
  /** A file name that tells the language, such as `cell.py`; null leaves the text plain. */
  readonly languagePath: string | null;
  /** Whether a long line goes on in the next row, as in the source of a Markdown cell. */
  readonly isWrapped: boolean;
  readonly isReadOnly: boolean;
  /** The name of the cell for a screen reader. */
  readonly label: string;
  /** The hint of an empty cell, or null. */
  readonly hint: string | null;
  /** What an earlier editor of this cell left; it counts only while its text is still the text. */
  readonly memory: CellEditorMemory | null;
  readonly onChange: (text: string) => void;
  /** Reads each key before the editor; true keeps the key from the text. */
  readonly onKey: (event: KeyboardEvent) => boolean;
  /** Hears that the text took the focus, such as by a click. */
  readonly onFocus: () => void;
  /** Hears the height of the text in px, after each change of it. */
  readonly onHeight: (height: number) => void;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The text of one notebook cell on the screen. */
export class CellEditor {
  readonly #view: EditorView;
  readonly #options: Readonly<CellEditorOptions>;

  /**
   * - Draws the cell in its shadow root, with the undo history and the cursor
   *   of the editor before it when its text is still the same
   *
   * @param options - the root, the text, its language, and who hears its changes
   * @example
   * Input: new CellEditor({ root, text: "x = 1", languagePath: "cell.py", ... })
   * Output: the code in the colors of the editor, with no line numbers
   */
  constructor(options: Readonly<CellEditorOptions>) {
    this.#options = options;
    const { memory, text } = options;
    // The extensions hold the listeners of this editor, so an old state gives its history and cursor only
    const extensions = this.#listExtensions();
    const state =
      memory?.state.doc.toString() === text
        ? memory.state.update({
            effects: StateEffect.reconfigure.of(extensions),
          }).state
        : EditorState.create({ doc: text, extensions });
    this.#view = new EditorView({
      state,
      parent: options.root,
      root: options.root,
    });
    this.#view.requestMeasure({
      read: (view) => view.contentHeight,
      write: options.onHeight,
    });
    void this.#loadLanguage();
  }

  /**
   * - Puts the cursor into the text, at the place where it was
   *
   * @example
   * Input: focus() after Enter in command mode
   * Output: the cursor blinks in the cell
   */
  focus(): void {
    this.#view.focus();
  }

  /**
   * - Shows another text, such as one that an undo of the cells brought back
   *
   * @param text - the text
   * @example
   * Input: setText("y = 2")
   * Output: the cell shows y = 2, and onChange does not run
   */
  setText(text: string): void {
    const change = smallestChange(this.#view.state.doc.toString(), text);
    if (change !== null) {
      this.#view.dispatch({
        changes: change,
        annotations: [isFromOwner.of(true), Transaction.addToHistory.of(false)],
      });
    }
  }

  /**
   * - Takes the last typing back
   *
   * @returns whether there was any
   * @example
   * Input: undo() after "x" was typed
   * Output: true, and the "x" is gone
   */
  undo(): boolean {
    return undo(this.#view);
  }

  /**
   * - Brings back the typing that the last undo took
   *
   * @returns whether there was any
   * @example
   * Input: redo() after undo()
   * Output: true, and the "x" is back
   */
  redo(): boolean {
    return redo(this.#view);
  }

  /**
   * - Measures the text anew, after the font or its size changed
   *
   * @example
   * Input: remeasure() after --text-editor became 1.25rem
   * Output: the cursor fits the larger lines
   */
  remeasure(): void {
    this.#view.setState(this.#view.state);
  }

  /**
   * - Marks what Find found in the cell, or takes the marks away
   *
   * @param marks - the matches in the text of the cell, or null
   * @example
   * Input: setMarks({ matches: [{ from: 0, to: 4 }], current: 0 })
   * Output: the first four letters have the look of the current match
   */
  setMarks(marks: CellMarks | null): void {
    const { length } = this.#view.state.doc;
    const { matches, current } = marks ?? { matches: [], current: -1 };
    const markList = matches
      .map(({ from, to }, index) =>
        (index === current ? CURRENT_MARK : MATCH_MARK).range(from, to),
      )
      .filter(({ to }) => to <= length);
    this.#view.dispatch({ effects: putMarks.of(Decoration.set(markList)) });
  }

  /**
   * - Brings a part of the text into view, sideways in the cell and up or
   *   down in the scroll area around it; nothing moves when it is in view
   *
   * @param part - where it starts and ends
   * @example
   * Input: showPlace({ from: 4000, to: 4004 }) in a cell of 200 lines whose end is under the view
   * Output: the notebook scrolls until the line of the letter shows
   */
  showPlace(part: TextMatch): void {
    const { length } = this.#view.state.doc;
    const range = EditorSelection.range(
      Math.min(part.from, length),
      Math.min(part.to, length),
    );
    this.#view.dispatch({
      effects: EditorView.scrollIntoView(range, {
        y: "nearest",
        yMargin: PLACE_MARGIN_PX,
        xMargin: PLACE_SIDE_PX,
      }),
    });
    // Reading a place makes the editor scroll now; a frame later it could pull the view back from a newer place
    this.#view.coordsAtPos(range.from);
  }

  /**
   * - Tells which line of the text stands at a height
   *
   * @param height - the px under the top of the cell
   * @returns the line, counted from 1
   * @example
   * Input: readLineAt(60) in a cell whose lines are 22 px high
   * Output: 3
   */
  readLineAt(height: number): number {
    const view = this.#view;
    const block = view.lineBlockAtHeight(
      Math.max(0, height - view.documentPadding.top),
    );
    return view.state.doc.lineAt(block.from).number;
  }

  /**
   * - Gives the selected text, so Find can start from it
   *
   * @returns the text, or an empty text when nothing is selected, the selection spans lines, or it is long
   * @example
   * Input: readSelectedText() with "load" selected
   * Output: "load"
   */
  readSelectedText(): string {
    const { state } = this.#view;
    const { from, to } = state.selection.main;
    const text =
      to - from > MAX_FIND_SEED_CHARS ? "" : state.sliceDoc(from, to);
    return text.includes("\n") ? "" : text;
  }

  /**
   * - Takes the cell off the screen
   *
   * @returns its history and cursor, for the next editor of the cell
   * @example
   * Input: close() of a cell that scrolled away
   * Output: { state } with the undo steps of the cell
   */
  close(): CellEditorMemory {
    const { state } = this.#view;
    this.#view.destroy();
    return { state };
  }

  /**
   * - Lists what the text of a cell can do: the looks, the marks, and the
   *   brackets of a file, a history of its own, and the keys, which its owner
   *   reads first
   *
   * @returns the extensions of the state
   * @example
   * Input: #listExtensions() of a Markdown cell
   * Output: extensions with line wrapping
   */
  #listExtensions(): Extension {
    const { isWrapped, isReadOnly, label, hint } = this.#options;
    const { onChange, onKey, onFocus, onHeight } = this.#options;
    return [
      EditorState.lineSeparator.of("\n"),
      EditorView.clipboardInputFilter.of((pasted) =>
        pasted.replace(/\r\n?/g, "\n"),
      ),
      Prec.highest(
        EditorView.domEventHandlers({
          keydown: (event) => onKey(event),
          focus: () => {
            onFocus();
            return false;
          },
        }),
      ),
      caretGuard(),
      history(),
      indentUnit.of(CELL_INDENT),
      EditorState.tabSize.of(CELL_INDENT.length),
      autoPairs(),
      keymap.of([INDENT_KEY, ...historyKeymap, ...defaultKeymap]),
      drawSelection(),
      hiddenMarks(),
      MARK_FIELD,
      bracketMatching(),
      isWrapped ? EditorView.lineWrapping : [],
      hint === null ? [] : placeholder(hint),
      EditorView.contentAttributes.of({ "aria-label": label }),
      EditorState.readOnly.of(isReadOnly),
      EditorView.updateListener.of((update) => {
        const isTyped = update.transactions.some(
          (transaction) =>
            transaction.docChanged &&
            transaction.annotation(isFromOwner) === undefined,
        );
        if (isTyped) {
          onChange(update.state.doc.toString());
        }
        if (update.geometryChanged) {
          onHeight(update.view.contentHeight);
        }
      }),
      // The first of two themes wins where both name a part
      CELL_THEME,
      EDITOR_THEME,
      LANGUAGE_SLOT.of([]),
    ];
  }

  /**
   * - Loads the language of the cell, and colors the text with it
   * - Is an entry point: without its language the text stays plain and can be edited
   *
   * @returns once the colors are there
   * @example
   * Input: #loadLanguage() for "cell.py"
   * Output: `def` is drawn in the color of keywords
   */
  async #loadLanguage(): Promise<void> {
    const { languagePath, text } = this.#options;
    const language =
      languagePath === null ? null : findLanguage(languagePath, text);
    if (language !== null) {
      try {
        const support = await language.load();
        this.#view.dispatch({
          effects: LANGUAGE_SLOT.reconfigure([
            support,
            codeColors(language),
            PAIR_LANGUAGE.of(language.id),
          ]),
        });
      } catch (error) {
        logger.error("language_not_loaded", { id: language.id, error });
      }
    }
  }
}
