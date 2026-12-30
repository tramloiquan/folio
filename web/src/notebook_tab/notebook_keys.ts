//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { NotebookMode } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How long the first `D` waits for the second. */
const DOUBLE_KEY_MS = 1_000;

/** The single keys of command mode; a letter counts in both cases. */
const COMMAND_KEY_MAP: Readonly<Record<string, NotebookCommand>> = {
  enter: "edit",
  a: "add_above",
  b: "add_below",
  m: "make_markdown",
  y: "make_code",
  j: "choose_next",
  arrowdown: "choose_next",
  k: "choose_previous",
  arrowup: "choose_previous",
  z: "undo",
};

/** The keys that work in both modes, as `Ctrl+Enter` of the shortcut table. */
const RUN_KEY_MAP: Readonly<Partial<Record<NotebookCommand, string>>> = {
  run: "Ctrl+Enter",
  run_and_go_on: "Shift+Enter",
};

/** The commands that add, delete, or undo, which a held key carries out once. */
const ONCE_COMMAND_LIST: readonly NotebookCommand[] = [
  "run_and_go_on",
  "run_and_add",
  "add_above",
  "add_below",
  "delete",
  "undo",
];

/** The press that takes a cell out of edit mode, which a command-mode key starts from. */
const WAY_TO_COMMAND_MODE = "Esc, then ";

/** The names a browser gives a press whose letter an input method or a dead key still holds. */
const HELD_LETTER_KEY_LIST: readonly string[] = [
  "Process",
  "Unidentified",
  "Dead",
];

/** The place of a letter key on the keyboard, as `KeyD`. */
const LETTER_PLACE_PATTERN = /^Key([A-Z])$/;

/** One plain Latin letter. */
const LATIN_LETTER_PATTERN = /^[a-z]$/i;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a notebook key asks for. */
export type NotebookCommand =
  | "run"
  | "run_and_go_on"
  | "run_and_add"
  | "edit"
  | "leave_edit"
  | "add_above"
  | "add_below"
  | "delete"
  | "make_markdown"
  | "make_code"
  | "choose_next"
  | "choose_previous"
  | "move_up"
  | "move_down"
  | "undo"
  /** A repeat of a held key that would add, delete, or undo; it does nothing. */
  | "held_key";

/** Names the command of a key press, or null for a key that is none. */
export type NotebookKeyReader = (
  event: KeyboardEvent,
  mode: NotebookMode,
  nowMs: number,
) => NotebookCommand | null;

//////////////////////////////////////////////////////////////////////
// CREATE NOTEBOOK KEY READER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads a key that works in both modes: the three ways to run a cell
 *
 * @param event - the key press
 * @returns the command, or null
 * @example
 * Input: cnkrReadRun(the press of Shift+Enter)
 * Output: "run_and_go_on"
 */
function cnkrReadRun(event: KeyboardEvent): NotebookCommand | null {
  const { ctrlKey, shiftKey, altKey, metaKey } = event;
  const held = [ctrlKey, shiftKey, altKey, metaKey].filter(Boolean).length;
  let command: NotebookCommand | null = null;
  if (event.key === "Enter" && held === 1) {
    if (ctrlKey) {
      command = "run";
    } else if (shiftKey) {
      command = "run_and_go_on";
    } else if (altKey) {
      command = "run_and_add";
    }
  }
  return command;
}

/**
 * - Names the key of a press in lowercase, as the key map holds it
 * - A letter that an input method changed, such as `đ` of Vietnamese Telex,
 *   or holds back, goes by the place of its key; a plain Latin letter stays
 *   as typed, so a keyboard of another layout keeps its own letters
 *
 * @param event - the key press
 * @returns the name, such as `d` or `escape`
 * @example
 * Input: cnkrNameKey(the press of KeyD that Telex turned into "đ")
 * Output: "d"
 */
function cnkrNameKey(event: KeyboardEvent): string {
  const key = event.key.toLowerCase();
  const place = LETTER_PLACE_PATTERN.exec(event.code)?.[1];
  const isChanged =
    event.isComposing ||
    HELD_LETTER_KEY_LIST.includes(event.key) ||
    (event.key.length === 1 && !LATIN_LETTER_PATTERN.test(event.key));
  return isChanged && place !== undefined ? place.toLowerCase() : key;
}

/**
 * - Makes a reader that follows the keys of one tab
 * - `Escape` leaves edit mode even while an input method composes a word,
 *   and no other press of a composing input method counts there
 * - In command mode a letter goes by the place of its key when an input
 *   method changed it, so `D D` deletes with any input source
 * - A held key adds, deletes, and undoes once: its repeats are `held_key`,
 *   and a repeated `D` is no second press of `D D`
 *
 * @param isMac - whether the keys are those of macOS
 * @returns the reader, which remembers the first `D`
 * @example
 * Input: const read = createNotebookKeyReader(true); read(D, "command", 0); read(D, "command", 400)
 * Output: null, then "delete"
 */
export function createNotebookKeyReader(isMac: boolean): NotebookKeyReader {
  let firstDeleteMs = Number.NEGATIVE_INFINITY;
  return (event, mode, nowMs) => {
    const { ctrlKey, shiftKey, altKey, metaKey } = event;
    const key = cnkrNameKey(event);
    const isHeld = ctrlKey || altKey || metaKey;
    // A held `D` leaves the first press as it was, so only a second press deletes
    if (event.repeat && mode === "command" && key === "d" && !isHeld) {
      return "held_key";
    }
    const isOnlyAlt = altKey && !ctrlKey && !metaKey && !shiftKey;
    const isSecondDelete =
      key === "d" && nowMs - firstDeleteMs <= DOUBLE_KEY_MS;
    const isDeleteKey = isMac
      ? key === "backspace" && metaKey && !ctrlKey && !altKey && !shiftKey
      : key === "delete" && !isHeld && !shiftKey;
    if (key !== "shift") {
      firstDeleteMs = Number.NEGATIVE_INFINITY;
    }
    let command: NotebookCommand | null = null;
    if (mode === "edit") {
      const isEscape = key === "escape" && !isHeld && !shiftKey;
      command = isEscape
        ? "leave_edit"
        : event.isComposing
          ? null
          : cnkrReadRun(event);
    } else if (cnkrReadRun(event) !== null) {
      command = cnkrReadRun(event);
    } else if (isDeleteKey) {
      command = "delete";
    } else if (isOnlyAlt && key === "arrowup") {
      command = "move_up";
    } else if (isOnlyAlt && key === "arrowdown") {
      command = "move_down";
    } else if (key === "d" && !isHeld) {
      command = isSecondDelete ? "delete" : null;
      firstDeleteMs = isSecondDelete ? Number.NEGATIVE_INFINITY : nowMs;
    } else if (!isHeld) {
      command = COMMAND_KEY_MAP[key] ?? null;
    }
    const isRepeatedChange =
      event.repeat && command !== null && ONCE_COMMAND_LIST.includes(command);
    return isRepeatedChange ? "held_key" : command;
  };
}

/**
 * - Tells whether a press would type into a text: a letter, a digit, a
 *   sign, or a press that an input method or a dead key takes
 * - Command mode stops such a press, so no letter reaches a cell, even one
 *   that is no command or only the first `D`
 * - A space is left out, since it scrolls the cells in command mode
 *
 * @param event - the key press
 * @returns whether it types
 * @example
 * Input: isTypingKey(the press of Q)
 * Output: true
 */
export function isTypingKey(event: KeyboardEvent): boolean {
  const isPlain = !event.ctrlKey && !event.metaKey && event.key !== " ";
  return (
    isPlain &&
    (event.key.length === 1 ||
      event.isComposing ||
      HELD_LETTER_KEY_LIST.includes(event.key))
  );
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE NOTEBOOK KEY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether this computer uses the `Cmd` keys of macOS
 *
 * @returns true on macOS
 * @example
 * Input: isMacPlatform() on a MacBook
 * Output: true
 */
export function isMacPlatform(): boolean {
  return navigator.platform.startsWith("Mac");
}

/**
 * - Names the key of a command as a button shows it, from the same list that
 *   the key reader follows, so a button never names a key that does something else
 * - A key that works only in command mode starts with the way there, `Esc, then`
 * - A double press of `D` is written `D D`
 *
 * @param command - what the key asks for
 * @param isMac - whether the keys are those of macOS
 * @returns the shortcut, such as `Esc, then B`, or null for a command with no key shown
 * @example
 * Input: describeNotebookKey("move_up", false)
 * Output: "Esc, then Alt+Up"
 */
export function describeNotebookKey(
  command: NotebookCommand,
  isMac: boolean,
): string | null {
  const runKey = RUN_KEY_MAP[command];
  const letter = Object.entries(COMMAND_KEY_MAP).find(
    ([key, mapped]) => key.length === 1 && mapped === command,
  )?.[0];
  const altName = isMac ? "Option" : "Alt";
  let keys: string | null = null;
  if (runKey !== undefined) {
    keys = runKey;
  } else if (letter !== undefined) {
    keys = WAY_TO_COMMAND_MODE + letter.toUpperCase();
  } else if (command === "delete") {
    keys = `${WAY_TO_COMMAND_MODE}D D`;
  } else if (command === "move_up") {
    keys = `${WAY_TO_COMMAND_MODE}${altName}+Up`;
  } else if (command === "move_down") {
    keys = `${WAY_TO_COMMAND_MODE}${altName}+Down`;
  }
  return keys;
}
