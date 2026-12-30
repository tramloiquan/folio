//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The codes of the characters that give a JSON text its form. */
const QUOTE = 34;
const BACKSLASH = 92;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;
const COMMA = 44;
const COLON = 58;
const SPACE = 32;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A part of a text. */
export interface TextPlace {
  readonly from: number;
  readonly to: number;
}

/** A member of an object: its name, and where the name and the value sit. */
export interface MemberPlace extends TextPlace {
  readonly name: string;
  readonly nameFrom: number;
  readonly nameTo: number;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the end of a JSON string, jumping from quote to quote, since a
 *   notebook is mostly pictures in base64
 *
 * @param text - a text that JSON.parse has accepted
 * @param from - the place of the opening quote
 * @returns the place after the closing quote
 * @example
 * Input: findStringEnd('"a\\"b", 1', 0)
 * Output: 6
 */
function findStringEnd(text: string, from: number): number {
  let quoteAt = from;
  let isEscaped = true;
  while (isEscaped) {
    quoteAt = text.indexOf('"', quoteAt + 1);
    let slashCount = 0;
    while (text.charCodeAt(quoteAt - 1 - slashCount) === BACKSLASH) {
      slashCount += 1;
    }
    isEscaped = quoteAt !== -1 && slashCount % 2 === 1;
  }
  return quoteAt === -1 ? text.length : quoteAt + 1;
}

/**
 * - Finds the end of the JSON value that starts at a place
 *
 * @param text - a text that JSON.parse has accepted
 * @param from - the first character of the value
 * @returns the place after its last character
 * @example
 * Input: findValueEnd('{"a":[1]}', 0)
 * Output: 9
 */
function findValueEnd(text: string, from: number): number {
  let depth = 0;
  let at = from;
  do {
    const code = text.charCodeAt(at);
    if (code === QUOTE) {
      at = findStringEnd(text, at);
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth += 1;
      at += 1;
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth -= 1;
      at += 1;
    } else if (depth === 0) {
      // A number, true, false, or null ends before the next sign
      while (at < text.length && !isSign(text.charCodeAt(at))) {
        at += 1;
      }
    } else {
      at += 1;
    }
  } while (depth > 0 && at < text.length);
  return at;
}

/**
 * - Tells whether a character stands between values or ends their list
 *
 * @param code - the code of the character
 * @returns whether it is white space, a comma, a colon, or a closing bracket
 * @example
 * Input: isSign(",".charCodeAt(0))
 * Output: true
 */
function isSign(code: number): boolean {
  return (
    code <= SPACE ||
    code === COMMA ||
    code === COLON ||
    code === CLOSE_BRACE ||
    code === CLOSE_BRACKET
  );
}

/**
 * - Finds the next character that is no white space, comma, or colon
 *
 * @param text - the text
 * @param from - where to start
 * @returns its place
 * @example
 * Input: skipSigns('[ 1, 2]', 3)
 * Output: 5
 */
export function skipSigns(text: string, from: number): number {
  let at = from;
  let code = text.charCodeAt(at);
  while (code <= SPACE || code === COMMA || code === COLON) {
    at += 1;
    code = text.charCodeAt(at);
  }
  return at;
}

//////////////////////////////////////////////////////////////////////
// LIST MEMBERS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the members of the object that starts at a place
 * - A name that stands twice counts at its last place, as `JSON.parse` takes it
 *
 * @param text - a text that JSON.parse has accepted
 * @param from - the place of the opening brace
 * @returns the members in the order of the text
 * @example
 * Input: listMembers('{"a": 1}', 0)
 * Output: [{ name: "a", nameFrom: 1, nameTo: 4, from: 6, to: 7 }]
 */
export function listMembers(text: string, from: number): MemberPlace[] {
  const memberList: MemberPlace[] = [];
  let at = skipSigns(text, from + 1);
  while (at < text.length && text.charCodeAt(at) !== CLOSE_BRACE) {
    const nameTo = findStringEnd(text, at);
    const valueFrom = skipSigns(text, nameTo);
    const to = findValueEnd(text, valueFrom);
    // The text between two quotes is a JSON string, so the parse gives a string
    const name = JSON.parse(text.slice(at, nameTo)) as string;
    memberList.push({ name, nameFrom: at, nameTo, from: valueFrom, to });
    at = skipSigns(text, to);
  }
  return memberList.filter(
    ({ name }, index) =>
      memberList.findLastIndex((member) => member.name === name) === index,
  );
}

//////////////////////////////////////////////////////////////////////
// LIST ELEMENTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the places of the elements of the array that starts at a place
 *
 * @param text - a text that JSON.parse has accepted
 * @param from - the place of the opening bracket
 * @returns the places in order
 * @example
 * Input: listElements('[1, [2]]', 0)
 * Output: [{ from: 1, to: 2 }, { from: 4, to: 7 }]
 */
export function listElements(text: string, from: number): TextPlace[] {
  const placeList: TextPlace[] = [];
  let at = skipSigns(text, from + 1);
  while (at < text.length && text.charCodeAt(at) !== CLOSE_BRACKET) {
    const to = findValueEnd(text, at);
    placeList.push({ from: at, to });
    at = skipSigns(text, to);
  }
  return placeList;
}
