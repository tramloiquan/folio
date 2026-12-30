//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { StreamParser } from "@codemirror/language";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A piece of a text value: where it ends on the line, and its token name. */
export interface TextPiece {
  readonly end: number;
  readonly role: string | null;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Every escape a text between double quotes may hold, such as `\n`, `\x41`, and `\u{1F600}`. */
export const TEXT_ESCAPE_PATTERN =
  /\\(?:u\{[0-9A-Fa-f ]+\}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{1,2}|[0-7]{1,3}|.)/g;

//////////////////////////////////////////////////////////////////////
// COPY INNER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Copies the state of an old parser one level deep, with each list in it,
 *   as CodeMirror copies the state of a parser that brings no copy of its own
 *
 * @param parser - the old parser
 * @param inner - its state
 * @returns the copy
 * @example
 * Input: copyInner(swift, { tokenize: [read] })
 * Output: a new object with a new list that holds the same reader
 */
export function copyInner(
  parser: StreamParser<unknown>,
  inner: unknown,
): unknown {
  return parser.copyState !== undefined
    ? parser.copyState(inner)
    : Object.fromEntries(
        Object.entries(inner as object).map(
          ([key, value]: [string, unknown]) => [
            key,
            Array.isArray(value) ? [...(value as unknown[])] : value,
          ],
        ),
      );
}

//////////////////////////////////////////////////////////////////////
// FIND HOLE END FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the end of the code in a hole of a text, past the brackets and the
 *   quoted texts inside it
 *
 * @param text - the text
 * @param from - the start of the code
 * @param canFormat - true when a `:` ends the code and starts its format, as in C#
 * @returns the place of the `}` or of the `:`, or the end of the text
 * @example
 * Input: findHoleEnd("{sum:N2}", 1, true); findHoleEnd("${a.map { it }}", 2, false)
 * Output: 4; 14
 */
export function findHoleEnd(
  text: string,
  from: number,
  canFormat: boolean,
): number {
  let depth = 0;
  let quote = "";
  let at = from;
  for (let isOpen = true; isOpen && at < text.length; at += isOpen ? 1 : 0) {
    const sign = text[at] ?? "";
    if (quote !== "") {
      quote = sign === quote ? "" : quote;
    } else if (sign === '"' || sign === "'") {
      quote = sign;
    } else if (depth === 0 && (sign === "}" || (canFormat && sign === ":"))) {
      isOpen = false;
    } else if (/[([{]/.test(sign)) {
      depth += 1;
    } else if (/[)\]}]/.test(sign)) {
      depth -= 1;
    }
  }
  return at;
}

//////////////////////////////////////////////////////////////////////
// CUT ESCAPES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Cuts a text value into its escapes and the text between them
 *
 * @param text - the text value
 * @param from - where it starts on the line
 * @param role - the token name of the text
 * @param escapePattern - the escapes, as a global pattern, or null when the text knows none
 * @returns the pieces, in order, which cover the whole text
 * @example
 * Input: cutEscapes('"a\\n"', 4, "string", TEXT_ESCAPE_PATTERN)
 * Output: [{ end: 6, role: "string" }, { end: 8, role: "escape" }, { end: 9, role: "string" }]
 */
export function cutEscapes(
  text: string,
  from: number,
  role: string,
  escapePattern: RegExp | null,
): TextPiece[] {
  const pieceList: TextPiece[] = [];
  let done = 0;
  for (const match of escapePattern === null
    ? []
    : text.matchAll(escapePattern)) {
    if (match.index > done) {
      pieceList.push({ end: from + match.index, role });
    }
    done = match.index + match[0].length;
    pieceList.push({ end: from + done, role: "escape" });
  }
  if (text.length > done) {
    pieceList.push({ end: from + text.length, role });
  }
  return pieceList;
}
