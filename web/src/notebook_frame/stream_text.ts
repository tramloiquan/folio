//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The last lines of a text output that show; earlier ones are counted. */
export const MAX_SHOWN_LINES = 5_000;

/** A longer line is cut on screen; the file keeps it whole. */
const MAX_LINE_CHARS = 100_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The shown part of one text: its last lines and how many came before them. */
export interface StreamText {
  /** The kept lines; the last one is open and may grow. */
  readonly lines: readonly string[];
  /** How many earlier lines are not kept. */
  readonly hiddenCount: number;
}

/** A line as the screen shows it, and how many characters were cut from its end. */
export interface ShownLine {
  readonly text: string;
  readonly cutCount: number;
}

/** The start of every stream: no line and no hidden line. */
export const EMPTY_STREAM: StreamText = { lines: [], hiddenCount: 0 };

//////////////////////////////////////////////////////////////////////
// APPEND STREAM TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Takes a line back to the text after its last carriage return, as a shell
 *   does, so a progress bar shows its last state
 * - A return that ends the line stays, since the text that overwrites the
 *   line may still come
 *
 * @param line - one line with no line end
 * @returns what is left of the line
 * @example
 * Input: astApplyReturn("10%\r55%\r100%")
 * Output: "100%"
 */
function astApplyReturn(line: string): string {
  const end = line.endsWith("\r") ? line.length - 1 : line.length;
  return line.slice(line.lastIndexOf("\r", end - 1) + 1);
}

/**
 * - Keeps the last lines of a list, and adds the rest to the hidden count
 * - An empty last line is only the place where the next text goes, so it
 *   does not count as a shown line
 *
 * @param lines - every line there is now
 * @param hiddenCount - the lines dropped before
 * @returns the shown part
 * @example
 * Input: astKeepLast(6000 lines and an empty last one, 10)
 * Output: the last 5,001 of them, and a hiddenCount of 1010
 */
function astKeepLast(
  lines: readonly string[],
  hiddenCount: number,
): StreamText {
  const keptCount = MAX_SHOWN_LINES + (lines.at(-1) === "" ? 1 : 0);
  const dropCount = Math.max(0, lines.length - keptCount);
  return {
    lines: dropCount === 0 ? lines : lines.slice(dropCount),
    hiddenCount: hiddenCount + dropCount,
  };
}

/**
 * - Adds text to a stream, joining its first piece to the open last line
 *
 * @param stream - what the stream shows so far
 * @param text - the text that came
 * @returns the stream with the text, cut to its last lines
 * @example
 * Input: appendStreamText({ lines: ["a", "b"], hiddenCount: 0 }, "c\nd\n")
 * Output: { lines: ["a", "bc", "d", ""], hiddenCount: 0 }
 */
export function appendStreamText(stream: StreamText, text: string): StreamText {
  const [first = "", ...rest] = text.split("\n");
  const joined = [(stream.lines.at(-1) ?? "") + first, ...rest];
  const kept = astKeepLast(
    stream.lines.slice(0, -1).concat(joined),
    stream.hiddenCount,
  );
  const changedFrom = kept.lines.length - joined.length;
  return {
    lines: kept.lines.map((line, index) =>
      index >= changedFrom && line.includes("\r") ? astApplyReturn(line) : line,
    ),
    hiddenCount: kept.hiddenCount,
  };
}

//////////////////////////////////////////////////////////////////////
// CUT LONG LINE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a line as the screen shows it, cut at the longest length shown,
 *   and without a carriage return that ends it
 *
 * @param line - one kept line
 * @returns its shown text, and how many characters were cut
 * @example
 * Input: cutLongLine("x".repeat(250_000))
 * Output: a text of 100,000 characters and a cutCount of 150,000
 */
export function cutLongLine(line: string): ShownLine {
  const whole = line.endsWith("\r") ? line.slice(0, -1) : line;
  const text = whole.slice(0, MAX_LINE_CHARS);
  return { text, cutCount: whole.length - text.length };
}
