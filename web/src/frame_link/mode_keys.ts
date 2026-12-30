//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CommandKey, ModeKey, StepKey, TabKey } from "./frame_messages";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How long `Cmd+K` waits for its `V` or `L`, in milliseconds. */
const CHORD_MS = 2_000;

/** Keys that only hold down another key, so they end no chord. */
const HOLDING_KEY_LIST = ["Alt", "Control", "Meta", "Shift"];

/** The letters that end `Cmd+K`, in either case. */
const CHORD_LETTER_LIST = ["v", "l"];

/** The keys of Ubuntu whose command has no line in the menu bar, with `Ctrl` held. */
const COMMAND_KEY_TABLE: readonly {
  readonly key: string;
  readonly isShift: boolean;
  readonly command: CommandKey;
}[] = [
  { key: "z", isShift: false, command: "undo" },
  { key: "y", isShift: false, command: "redo" },
  { key: "f", isShift: false, command: "find" },
  { key: "h", isShift: false, command: "replace" },
  { key: "f", isShift: true, command: "search_in_folder" },
  { key: "e", isShift: true, command: "show_files" },
  { key: "g", isShift: false, command: "go_to_page" },
  { key: "=", isShift: false, command: "zoom_in" },
  { key: "-", isShift: false, command: "zoom_out" },
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What one key press means: whether it was used, the command it completes, and until when a chord waits. */
export interface ModeKeyVerdict {
  readonly isUsed: boolean;
  readonly key: ModeKey | null;
  /** The time in milliseconds until which `Cmd+K` waits for its letter, or 0 when no chord waits. */
  readonly chordEndMs: number;
}

//////////////////////////////////////////////////////////////////////
// CREATE MODE KEY READER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a reader that follows the keys of one page, and tells which press
 *   completes a mode shortcut
 * - `Cmd+Shift+V` switches between Page and Source, `Cmd+K` then `V` asks for
 *   Side by side, and `Cmd+K` then `L` flips the light page, with `Ctrl` in
 *   place of `Cmd` outside macOS
 * - A used press must not reach anything else, so the caller prevents its
 *   default action
 * - Each verdict says until when a chord waits, so the caller can keep out
 *   the letter that an input method types before its key press is heard
 *
 * @param isMac - whether the command key is `Cmd`
 * @returns the reader, which takes a key press and the time in milliseconds
 * @example
 * Input: createModeKeyReader(true)(the press of Cmd+Shift+V, 0)
 * Output: { isUsed: true, key: "toggle_source", chordEndMs: 0 }
 */
export function createModeKeyReader(
  isMac: boolean,
): (event: KeyboardEvent, nowMs: number) => ModeKeyVerdict {
  let chordEndMs = 0;
  return (event, nowMs) => {
    let verdict: ModeKeyVerdict = { isUsed: false, key: null, chordEndMs };
    const isCommand = isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
    const letter = event.key.toLowerCase();
    const isPlain = !event.shiftKey && !event.altKey;
    if (!HOLDING_KEY_LIST.includes(event.key) && !event.isComposing) {
      const isChordOpen = nowMs < chordEndMs;
      chordEndMs = 0;
      verdict = { isUsed: false, key: null, chordEndMs };
      if (isChordOpen && letter === "v" && isPlain) {
        verdict = { isUsed: true, key: "side_by_side", chordEndMs: 0 };
      } else if (isChordOpen && letter === "l" && isPlain) {
        verdict = { isUsed: true, key: "toggle_light_page", chordEndMs: 0 };
      } else if (isCommand && letter === "k" && isPlain) {
        chordEndMs = nowMs + CHORD_MS;
        verdict = { isUsed: true, key: null, chordEndMs };
      } else if (
        isCommand &&
        letter === "v" &&
        event.shiftKey &&
        !event.altKey
      ) {
        verdict = { isUsed: true, key: "toggle_source", chordEndMs: 0 };
      }
    }
    return verdict;
  };
}

//////////////////////////////////////////////////////////////////////
// ENDS MODE CHORD FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether a text that is about to be typed is the letter that ends a
 *   waiting `Cmd+K`, so the caller keeps it out of the text
 * - An input method such as Vietnamese Telex types the letter before its key
 *   press is heard, so stopping the press alone comes too late
 *
 * @param text - the text of the input, or null
 * @param chordEndMs - until when the chord waits, from the last verdict
 * @param nowMs - the time in milliseconds
 * @returns whether the text ends the chord
 * @example
 * Input: endsModeChord("v", 2_000, 500)
 * Output: true
 */
export function endsModeChord(
  text: string | null,
  chordEndMs: number,
  nowMs: number,
): boolean {
  return (
    nowMs < chordEndMs && CHORD_LETTER_LIST.includes(text?.toLowerCase() ?? "")
  );
}

//////////////////////////////////////////////////////////////////////
// READ TAB KEY FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Tells which step through the recent tabs a key press asks for
 * - `Ctrl+Tab` and `Ctrl+Shift+Tab` are the same on both systems
 *
 * @param event - the key press
 * @returns the step, or null for any other key
 * @example
 * Input: readTabKey(the press of Ctrl+Shift+Tab)
 * Output: "previous_tab"
 */
export function readTabKey(event: KeyboardEvent): StepKey | null {
  const isStep =
    event.key === "Tab" && event.ctrlKey && !event.metaKey && !event.altKey;
  const step = event.shiftKey ? "previous_tab" : "next_tab";
  return isStep ? step : null;
}

//////////////////////////////////////////////////////////////////////
// READ FRAME KEY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Turns a key of Ubuntu into the command that macOS reaches through its
 *   hidden menu, since the menu bar of Ubuntu has no line for it
 * - Leaves a key that a part of the page used already, such as `Ctrl+Z` in the
 *   editor or `Ctrl+F` in the shell
 *
 * @param event - the key press, after the page had its turn
 * @param isMac - whether the menu of macOS carries these keys
 * @returns the command, or null on macOS and for any other or used key
 * @example
 * Input: readCommandKey(an unused press of Ctrl+Shift+F, false)
 * Output: "search_in_folder"
 */
export function readCommandKey(
  event: KeyboardEvent,
  isMac: boolean,
): CommandKey | null {
  const isFree =
    !isMac &&
    !event.defaultPrevented &&
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey;
  const found = COMMAND_KEY_TABLE.find(
    ({ key, isShift }) =>
      key === event.key.toLowerCase() && isShift === event.shiftKey,
  );
  return isFree ? (found?.command ?? null) : null;
}

/**
 * - Tells which key a frame hands to the window page: a step through the recent
 *   tabs, or a command of Ubuntu
 *
 * @param event - the key press in the frame
 * @param isMac - whether the web view runs on macOS
 * @returns the key, or null for one that stays in the frame
 * @example
 * Input: readFrameKey(the press of Ctrl+G, false)
 * Output: "go_to_page"
 */
export function readFrameKey(
  event: KeyboardEvent,
  isMac: boolean,
): TabKey | null {
  return readTabKey(event) ?? readCommandKey(event, isMac);
}
