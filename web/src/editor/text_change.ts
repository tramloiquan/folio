//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How much of a text is read to find its indent. */
const INDENT_SAMPLE_CHARS = 20_000;

/** The indent of a text that has none yet. */
const DEFAULT_INDENT = "    ";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One change that turns a text into another. */
export interface TextChange {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

//////////////////////////////////////////////////////////////////////
// SMALLEST CHANGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the one change between two texts, by leaving out the same start and the same end
 * - A smaller change keeps the cursor and the reading position where they are
 *
 * @param before - the text as it is
 * @param after - the text it should become
 * @returns the change, or null when the texts are the same
 * @example
 * Input: smallestChange("a red box", "a blue box")
 * Output: { from: 2, to: 5, insert: "blue" }
 */
export function smallestChange(
  before: string,
  after: string,
): TextChange | null {
  if (before === after) {
    return null;
  }
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (
    start < shorter &&
    before.charCodeAt(start) === after.charCodeAt(start)
  ) {
    start += 1;
  }
  let end = 0;
  while (
    end < shorter - start &&
    before.charCodeAt(before.length - 1 - end) ===
      after.charCodeAt(after.length - 1 - end)
  ) {
    end += 1;
  }
  return {
    from: start,
    to: before.length - end,
    insert: after.slice(start, after.length - end),
  };
}

//////////////////////////////////////////////////////////////////////
// FIND INDENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the indent that a text already uses, from its first lines
 *
 * @param text - the text of a file
 * @returns a tab, or the smallest indent of 2 to 8 spaces, or 4 spaces when nothing is indented
 * @example
 * Input: findIndent("a:\n  b: 1\n")
 * Output: "  "
 */
export function findIndent(text: string): string {
  const indents = Array.from(
    text.slice(0, INDENT_SAMPLE_CHARS).matchAll(/^(\t| {2,8})(?=\S)/gm),
    (match) => match[0],
  );
  const spaces = indents
    .filter((indent) => indent !== "\t")
    .sort((one, other) => one.length - other.length);
  return indents[0] === "\t" ? "\t" : (spaces[0] ?? DEFAULT_INDENT);
}
