//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Extension } from "@codemirror/state";
import { highlightSpecialChars } from "@codemirror/view";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The first and the last code of each range of characters that show nothing or turn the direction. */
const HIDDEN_RANGE_LIST: readonly (readonly [number, number])[] = [
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200c],
  [0x200e, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfffc],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe007f],
];

/** Spaces that look like the usual one and are not. */
const SPACE_RANGE_LIST: readonly (readonly [number, number])[] = [
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
];

/** The short names of the first 32 characters. */
const CONTROL_NAME_LIST = (
  "NUL SOH STX ETX EOT ENQ ACK BEL BS TAB LF VT FF CR SO SI " +
  "DLE DC1 DC2 DC3 DC4 NAK SYN ETB CAN EM SUB ESC FS GS RS US"
).split(" ");

/** The names of the characters that matter most, as a person would say them. */
const CHARACTER_NAME_MAP: Readonly<Record<number, string>> = {
  0x0d: "carriage return",
  0x1b: "escape",
  0xa0: "no-break space",
  0xad: "soft hyphen",
  0x200b: "zero width space",
  0x200c: "zero width non-joiner",
  0x200d: "zero width joiner",
  0x200e: "left-to-right mark",
  0x200f: "right-to-left mark",
  0x2028: "line separator",
  0x2029: "paragraph separator",
  0x202a: "left-to-right embedding",
  0x202b: "right-to-left embedding",
  0x202c: "end of embedding",
  0x202d: "left-to-right override",
  0x202e: "right-to-left override",
  0x2066: "left-to-right isolate",
  0x2067: "right-to-left isolate",
  0x2068: "first strong isolate",
  0x2069: "end of isolate",
  0xfeff: "byte order mark",
};

//////////////////////////////////////////////////////////////////////
// HIDDEN MARKS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes ranges of characters the way a regular expression lists them
 *
 * @param rangeList - the first and last code of each range
 * @returns the inside of a character class
 * @example
 * Input: hmClass([[0x200b, 0x200c]])
 * Output: "\\u{200b}-\\u{200c}"
 */
function hmClass(rangeList: readonly (readonly [number, number])[]): string {
  return rangeList
    .map(
      ([first, last]) => `\\u{${first.toString(16)}}-\\u{${last.toString(16)}}`,
    )
    .join("");
}

/**
 * - Builds the pattern of every character that gets a mark
 * - A joiner between two pictures, and a style sign after a symbol, belong to an emoji and get none
 *
 * @returns the pattern
 * @example
 * Input: "a\u202Eb".match(hmPattern())
 * Output: ["\u202E"]
 */
function hmPattern(): RegExp {
  const picture = "\\p{Extended_Pictographic}";
  return new RegExp(
    [
      `[${hmClass(HIDDEN_RANGE_LIST)}${hmClass(SPACE_RANGE_LIST)}]`,
      `(?<![${picture}\\u{fe0f}\\u{1f3fb}-\\u{1f3ff}])\\u{200d}`,
      `\\u{200d}(?!${picture})`,
      "(?<![\\p{Emoji}\\p{S}])[\\u{fe00}-\\u{fe0f}]",
      "(?<!\\p{Ideographic})[\\u{e0100}-\\u{e01ef}]",
    ].join("|"),
    "gu",
  );
}

/**
 * - Draws the mark of one character: a box with its code, or an outlined space
 *
 * @param code - the code of the character
 * @returns the mark, with its full name for the pointer and a screen reader
 * @example
 * Input: hmDraw(0x202e)
 * Output: a box "202E", named "Hidden character U+202E, right-to-left override"
 */
function hmDraw(code: number): HTMLElement {
  const isSpace = SPACE_RANGE_LIST.some(
    ([first, last]) => first <= code && code <= last,
  );
  const digits = code.toString(16).toUpperCase().padStart(4, "0");
  const name = CHARACTER_NAME_MAP[code];
  const fullName = `${isSpace ? "Unusual space" : "Hidden character"} U+${digits}${
    name === undefined ? "" : `, ${name}`
  }`;
  const mark = document.createElement("span");
  mark.className = isSpace ? "cm-hiddenSpace" : "cm-hiddenMark";
  mark.textContent = isSpace ? "\u00a0" : (CONTROL_NAME_LIST[code] ?? digits);
  mark.title = fullName;
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", fullName);
  return mark;
}

/**
 * - Shows each character that is invisible or turns the reading direction as a mark, and leaves the text as it is
 *
 * @returns the extension of the editor state
 * @example
 * Input: the text "if (a\u202E) {"
 * Output: the line shows "if (a", a box "202E", then ") {", in this order
 */
export function hiddenMarks(): Extension {
  return highlightSpecialChars({ render: hmDraw, specialChars: hmPattern() });
}
