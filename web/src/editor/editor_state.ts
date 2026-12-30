//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  defaultKeymap,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  isolateHistory,
  toggleTabFocusMode,
} from "@codemirror/commands";
import { foldCode, indentUnit, unfoldCode } from "@codemirror/language";
import { search } from "@codemirror/search";
import {
  Compartment,
  countColumn,
  EditorState,
  type StateCommand,
} from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  type KeyBinding,
  keymap,
  highlightActiveLineGutter,
  lineNumbers,
} from "@codemirror/view";

import { autoPairs } from "./auto_pairs";
import { caretGuard } from "./caret_guard";
import { cursorLine, EDITOR_THEME } from "./editor_theme";
import { hiddenMarks } from "./hidden_marks";
import { trackLoad } from "./load_mark";
import { readingHelps } from "./reading_helps";
import { findIndent } from "./text_change";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The scope of a key that works in the text and in the find bar. */
const BOTH_SCOPES = "editor find-bar";

/** The place of the language in a state, which is filled once it has loaded. */
export const LANGUAGE_SLOT = new Compartment();

/** The place of the read-only mark in a state, which a new load may change. */
export const READ_ONLY_SLOT = new Compartment();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the keys of the editor do beside editing; each says whether it had something to do. */
export interface EditorCommands {
  readonly save: () => boolean;
  readonly openFind: () => boolean;
  readonly openReplace: () => boolean;
  readonly closeFind: () => boolean;
  readonly findNext: () => boolean;
  readonly findPrevious: () => boolean;
  readonly toggleMatchCase: () => boolean;
  readonly toggleRegex: () => boolean;
  readonly toggleTabLeaving: () => boolean;
  readonly undo: () => boolean;
}

/** What the state of a file starts from. */
export interface EditorStateOptions {
  readonly text: string;
  readonly loadNumber: number;
  readonly isReadOnly: boolean;
  /** Whether a long line goes on in the next row instead of scrolling sideways. */
  readonly isWrapped: boolean;
  /** The name of the text for a screen reader. */
  readonly label: string;
  readonly commands: EditorCommands;
}

//////////////////////////////////////////////////////////////////////
// INDENT KEY CONSTANT
//////////////////////////////////////////////////////////////////////

/**
 * - Indents the selected lines, or fills up to the next indent at the cursor
 *
 * @param target - the state and what takes the change
 * @returns true, since the key always has something to do
 * @example
 * Input: Tab after "ab" in a text that indents by 4 spaces
 * Output: "ab  "
 */
const indentOrFill: StateCommand = (target) => {
  const { state, dispatch } = target;
  if (state.selection.ranges.some((range) => !range.empty)) {
    return indentMore(target);
  }
  const unit = state.facet(indentUnit);
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  const column = countColumn(line.text, state.tabSize, head - line.from);
  const insert =
    unit === "\t" ? unit : " ".repeat(unit.length - (column % unit.length));
  if (!state.readOnly) {
    dispatch(
      state.update(state.replaceSelection(insert), {
        scrollIntoView: true,
        userEvent: "input",
      }),
    );
  }
  return true;
};

/** Tab indents, and Shift+Tab takes an indent back, in a file and in a cell of a notebook. */
export const INDENT_KEY: KeyBinding = {
  key: "Tab",
  run: indentOrFill,
  shift: indentLess,
};

//////////////////////////////////////////////////////////////////////
// CREATE EDITOR STATE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the shortcuts that belong to the text
 * - A key that works in the find bar too carries both scopes
 *
 * @param commands - what the keys run
 * @returns the keys, for macOS and for Ubuntu
 * @example
 * Input: cesKeys(commands), then Cmd+S on macOS
 * Output: commands.save() runs, and the page does nothing else with the key
 */
function cesKeys(commands: EditorCommands): readonly KeyBinding[] {
  const inBoth = { scope: BOTH_SCOPES, preventDefault: true };
  return [
    { key: "Mod-s", run: commands.save, ...inBoth },
    { key: "Mod-f", run: commands.openFind, ...inBoth },
    {
      key: "Ctrl-h",
      mac: "Mod-Alt-f",
      run: commands.openReplace,
      ...inBoth,
    },
    {
      key: "F3",
      run: commands.findNext,
      shift: commands.findPrevious,
      ...inBoth,
    },
    {
      key: "Mod-g",
      run: commands.findNext,
      shift: commands.findPrevious,
      ...inBoth,
    },
    {
      key: "Alt-c",
      mac: "Mod-Alt-c",
      run: commands.toggleMatchCase,
      scope: BOTH_SCOPES,
    },
    {
      key: "Alt-r",
      mac: "Mod-Alt-r",
      run: commands.toggleRegex,
      scope: BOTH_SCOPES,
    },
    { key: "Escape", run: commands.closeFind, scope: BOTH_SCOPES },
    { key: "Ctrl-m", mac: "Ctrl-Shift-m", run: commands.toggleTabLeaving },
    { key: "Ctrl-Shift-[", mac: "Mod-Alt-[", run: foldCode },
    { key: "Ctrl-Shift-]", mac: "Mod-Alt-]", run: unfoldCode },
    { key: "Mod-z", run: commands.undo, preventDefault: true },
    INDENT_KEY,
  ];
}

/**
 * - Builds the state of one file: its text, its undo history, and every key and look that needs no language
 *
 * @param options - the text, its load, its name, and what the keys run
 * @returns the state, which draws nothing until a view takes it
 * @example
 * Input: createEditorState({ text: "a\nb", loadNumber: 1, isReadOnly: false, isWrapped: false, label: "Text of a.py", commands })
 * Output: a state of 2 lines
 */
export function createEditorState(options: EditorStateOptions): EditorState {
  const { text, loadNumber, isReadOnly, isWrapped, label, commands } = options;
  return EditorState.create({
    doc: text,
    extensions: [
      // Only \n ends a line, so a \r that the core left in stays in the text
      EditorState.lineSeparator.of("\n"),
      EditorView.clipboardInputFilter.of((pasted) =>
        pasted.replace(/\r\n?/g, "\n"),
      ),
      trackLoad(loadNumber),
      history(),
      // One undo takes back a whole replace, whatever was typed right before it
      EditorState.transactionExtender.of((transaction) =>
        transaction.isUserEvent("input.replace")
          ? { annotations: isolateHistory.of("full") }
          : null,
      ),
      indentUnit.of(findIndent(text)),
      EditorState.tabSize.of(4),
      // Before the keys, so its Enter and Backspace come first
      autoPairs(),
      keymap.of([
        ...cesKeys(commands),
        ...historyKeymap,
        // Folio's own key switches Tab, and says so on the screen
        ...defaultKeymap.filter((key) => key.run !== toggleTabFocusMode),
      ]),
      // The matches show only while the panel of the library is open, so it stands in unseen
      search({
        createPanel: () => ({ dom: document.createElement("div") }),
        scrollToMatch: (range) =>
          EditorView.scrollIntoView(range, { y: "center" }),
      }),
      lineNumbers(),
      readingHelps(),
      cursorLine(),
      highlightActiveLineGutter(),
      drawSelection(),
      hiddenMarks(),
      caretGuard(),
      isWrapped ? EditorView.lineWrapping : [],
      EditorView.contentAttributes.of({ "aria-label": label }),
      EDITOR_THEME,
      LANGUAGE_SLOT.of([]),
      READ_ONLY_SLOT.of(EditorState.readOnly.of(isReadOnly)),
    ],
  });
}
