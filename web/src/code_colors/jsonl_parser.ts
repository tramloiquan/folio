//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type Language,
  StreamLanguage,
  type StreamParser,
  type StringStream,
} from "@codemirror/language";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

// Each pattern is sticky and reads the line in place, since a copy of the rest
// of a long line for every token makes a key wait

/** A text value from its first quote to its last one, or to the end of the line when it has none. */
const STRING_PATTERN = /"(?:[^"\\]|\\.)*(?:"|\\?$)/y;

/** What makes a text value before it a key. */
const COLON_PATTERN = /\s*:/y;

/** The white space between two tokens. */
const SPACE_PATTERN = /\s+/y;

/** Each word of JSON and each run of other letters, with its token name. */
const WORD_LIST: readonly (readonly [RegExp, string | null])[] = [
  [/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y, "number"],
  [/(?:true|false)\b/y, "bool"],
  [/null\b/y, "null"],
  [/\w+/y, null],
];

/** Each sign of JSON with the token name of its tag. */
const SIGN_TOKEN_MAP: Readonly<Record<string, string>> = {
  "{": "brace",
  "}": "brace",
  "[": "squareBracket",
  "]": "squareBracket",
  ",": "separator",
  ":": "punctuation",
};

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Moves the stream past a sticky pattern that matches at its place
 *
 * @param stream - the line
 * @param pattern - the pattern, with the sticky flag
 * @returns whether it matched
 * @example
 * Input: eat(stream at "12, 3", /\d+/y)
 * Output: true, and the stream stands before ","
 */
function eat(stream: StringStream, pattern: RegExp): boolean {
  pattern.lastIndex = stream.pos;
  const isMatch = pattern.test(stream.string);
  if (isMatch) {
    stream.pos = pattern.lastIndex;
  }
  return isMatch;
}

//////////////////////////////////////////////////////////////////////
// LOAD JSONL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads one token of a line; nothing is kept for the next line, so a line
 *   that is not valid JSON ends where it ends
 *
 * @param stream - the line, at the start of the token
 * @returns the name of the token, or null for plain text
 * @example
 * Input: ljReadToken at the quote of {"id": 1}
 * Output: "propertyName", and the stream stands before the ":"
 */
function ljReadToken(stream: StringStream): string | null {
  let token: string | null;
  if (eat(stream, SPACE_PATTERN)) {
    token = null;
  } else if (eat(stream, STRING_PATTERN)) {
    COLON_PATTERN.lastIndex = stream.pos;
    token = COLON_PATTERN.test(stream.string) ? "propertyName" : "string";
  } else if (
    stream.string.startsWith("//", stream.pos) &&
    stream.pos === stream.string.search(/\S/)
  ) {
    // A comment on a line of its own, as a `tsconfig.json` has them
    stream.skipToEnd();
    token = "comment";
  } else {
    const word = WORD_LIST.find(([pattern]) => eat(stream, pattern));
    token =
      word === undefined
        ? (SIGN_TOKEN_MAP[stream.next() ?? ""] ?? null)
        : word[1];
  }
  return token;
}

/**
 * - Loads JSON Lines, which holds one JSON value on each line, with the tags
 *   of the JSON parser
 * - CodeMirror reads it only up to the screen, and at most 10,000 characters
 *   of a line, so a large file opens at once
 *
 * @returns the language
 * @example
 * Input: loadJsonl() on '{"id": 1\n{"id": 2}'
 * Output: "id" is a key on both lines, though the first one is not closed
 */
export function loadJsonl(): Language {
  const jsonl: StreamParser<unknown> = {
    name: "jsonl",
    token: ljReadToken,
    // Each sign is a token of its own, as the JSON parser reads it
    mergeTokens: false,
  };
  return StreamLanguage.define(jsonl);
}
