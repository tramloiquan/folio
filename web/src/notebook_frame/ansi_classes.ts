//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/**
 * Every CSI sequence, every OSC sequence, and every two-character code; the
 * first two groups hold the numbers and the last letter of a CSI sequence
 */
const ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex -- the escape codes are what it finds
  /\x1b\[([0-?]*)[ -/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -~]?/g;

/** The eight colors of a shell, in the order of their codes. */
const COLOR_LIST = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
] as const;

/** Each code of a text color with its class. */
const CLASS_OF_CODE: ReadonlyMap<number, string> = new Map(
  COLOR_LIST.flatMap((color, index) => [
    [30 + index, `ansi-${color}`] as const,
    [90 + index, `ansi-bright-${color}`] as const,
  ]),
);

/** The class of bold text. */
const BOLD_CLASS = "ansi-bold";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A piece of text and the class names that hold for it. */
export interface AnsiRun {
  readonly text: string;
  readonly classNames: readonly string[];
}

/** The colors that hold from one code to the next. */
interface AnsiState {
  readonly colorClass: string | null;
  readonly isBold: boolean;
}

//////////////////////////////////////////////////////////////////////
// SPLIT ANSI FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Changes the color state by the numbers of one color code
 * - A 256-color or an RGB code takes its own numbers with it and gives plain
 *   text, and a background or any other number changes nothing
 *
 * @param numbers - the numbers of the code, in order
 * @param state - the state before the code
 * @returns the state after it
 * @example
 * Input: saReadCodes([1, 31], { colorClass: null, isBold: false })
 * Output: { colorClass: "ansi-red", isBold: true }
 */
function saReadCodes(numbers: readonly number[], state: AnsiState): AnsiState {
  let { colorClass, isBold } = state;
  let index = 0;
  while (index < numbers.length) {
    const code = numbers[index] ?? 0;
    if (code === 0) {
      colorClass = null;
      isBold = false;
    } else if (code === 1) {
      isBold = true;
    } else if (code === 22) {
      isBold = false;
    } else if (code === 38 || code === 48) {
      colorClass = code === 38 ? null : colorClass;
      index += numbers[index + 1] === 2 ? 4 : 2;
    } else if (code === 39) {
      colorClass = null;
    } else {
      colorClass = CLASS_OF_CODE.get(code) ?? colorClass;
    }
    index += 1;
  }
  return { colorClass, isBold };
}

/**
 * - Splits a text into runs with their class names, with every escape code
 *   dropped, so no color of a file becomes a raw style
 *
 * @param text - a text of an output, such as a traceback
 * @returns the runs, in order, with no empty one
 * @example
 * Input: splitAnsi("\x1b[1;31mKeyError\x1b[0m: 'x'")
 * Output: [{ text: "KeyError", classNames: ["ansi-red", "ansi-bold"] }, { text: ": 'x'", classNames: [] }]
 */
export function splitAnsi(text: string): AnsiRun[] {
  const runList: AnsiRun[] = [];
  let state: AnsiState = { colorClass: null, isBold: false };
  let from = 0;

  /** Keep the text since the last code under the colors that hold now. */
  const keepRun = (to: number): void => {
    if (to > from) {
      const classNames = [
        ...(state.colorClass === null ? [] : [state.colorClass]),
        ...(state.isBold ? [BOLD_CLASS] : []),
      ];
      runList.push({ text: text.slice(from, to), classNames });
    }
  };

  for (const match of text.matchAll(ESCAPE_PATTERN)) {
    keepRun(match.index);
    from = match.index + match[0].length;
    if (match[2] === "m") {
      state = saReadCodes((match[1] ?? "").split(/[;:]/).map(Number), state);
    }
  }
  keepRun(text.length);
  return runList;
}
