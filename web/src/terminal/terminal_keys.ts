//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The mark that ends a bracketed paste, in its 7-bit and its 8-bit form. */
const END_MARK_LIST: readonly string[] = ["\x1b[201~", "\u009b201~"];

/** The byte of `Ctrl+A`; `Ctrl` with a later letter adds one for each step. */
const CONTROL_A_BYTE = 1;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The parts of a key event that decide what the key means. */
export interface KeyChord {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

/** What the screen does with a key before the library sees it. */
export type KeyAction = "copy" | "system" | "shell";

//////////////////////////////////////////////////////////////////////
// CLEAN PASTE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Removes every end mark of a bracketed paste from a text, again and again
 *   until none is left
 * - A mark that two pieces form once a first mark is cut out is removed too
 *
 * @param text - the pasted text
 * @returns the text with no end mark in it
 * @example
 * Input: cleanPaste("a\x1b[20\x1b[201~1~b")
 * Output: "ab"
 */
export function cleanPaste(text: string): string {
  let cleaned = text;
  let previous: string;
  do {
    previous = cleaned;
    for (const mark of END_MARK_LIST) {
      cleaned = cleaned.replaceAll(mark, "");
    }
  } while (cleaned !== previous);
  return cleaned;
}

//////////////////////////////////////////////////////////////////////
// SPLIT KEY BYTES FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Cuts bytes into pieces of at most a size, never inside a character
 * - A piece ends before a byte that continues a UTF-8 character
 *
 * @param bytes - the bytes of a paste
 * @param maxByteCount - the most bytes in one piece, at least 4
 * @returns the pieces in order; none for no bytes
 * @example
 * Input: splitKeyBytes(new TextEncoder().encode("aé"), 2)
 * Output: two pieces: the byte of "a", then the two bytes of "é"
 */
export function splitKeyBytes(
  bytes: Uint8Array,
  maxByteCount: number,
): Uint8Array[] {
  const pieceList: Uint8Array[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + maxByteCount, bytes.length);
    // A byte of the form 10xxxxxx continues a character, so the cut moves back
    while (
      end < bytes.length &&
      end > start + 1 &&
      ((bytes[end] ?? 0) & 0xc0) === 0x80
    ) {
      end -= 1;
    }
    pieceList.push(bytes.subarray(start, end));
    start = end;
  }
  return pieceList;
}

//////////////////////////////////////////////////////////////////////
// CONTROL BYTE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the byte that `Ctrl` and a letter make
 *
 * @param letter - one letter, in either case
 * @returns the byte 1 to 26, or `null` for anything else
 * @example
 * Input: controlByte("b")
 * Output: 2
 */
export function controlByte(letter: string): number | null {
  const isLetter = /^[a-z]$/i.test(letter);
  return isLetter
    ? CONTROL_A_BYTE + letter.toLowerCase().charCodeAt(0) - "a".charCodeAt(0)
    : null;
}

//////////////////////////////////////////////////////////////////////
// BINARY TO BYTES FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Turns the text of a binary report of the library into its bytes, one for
 *   each character
 *
 * @param data - the report, whose characters are all below 256
 * @returns the bytes
 * @example
 * Input: binaryToBytes("\x1b[M\xe0")
 * Output: the bytes 27 91 77 224
 */
export function binaryToBytes(data: string): Uint8Array {
  const bytes = new Uint8Array(data.length);
  for (let place = 0; place < data.length; place += 1) {
    bytes[place] = data.charCodeAt(place) & 0xff;
  }
  return bytes;
}

//////////////////////////////////////////////////////////////////////
// CLASSIFY KEY FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Says what a key means before the library sees it
 * - Copy is `Ctrl+Shift+C` on Ubuntu; on macOS the hidden menu of keys copies
 * - Every key with `Cmd`, `Shift+Insert` (a paste), and `` Ctrl+` `` (the
 *   Terminal command) belong to the system and the menu, not to the shell
 *
 * @param chord - the key and its modifiers
 * @param isMac - whether the web view runs on macOS
 * @returns "copy", "system", or "shell"
 * @example
 * Input: classifyKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }, false)
 * Output: "copy"
 */
export function classifyKey(chord: KeyChord, isMac: boolean): KeyAction {
  const key = chord.key.toLowerCase();
  let action: KeyAction = "shell";
  if (chord.metaKey && isMac) {
    action = "system";
  } else if (
    !isMac &&
    chord.ctrlKey &&
    chord.shiftKey &&
    !chord.altKey &&
    key === "c"
  ) {
    action = "copy";
  } else if (chord.shiftKey && key === "insert") {
    action = "system";
  } else if (chord.ctrlKey && !chord.shiftKey && !chord.altKey && key === "`") {
    action = "system";
  }
  return action;
}
