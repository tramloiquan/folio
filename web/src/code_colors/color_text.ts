//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Tree } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";

import {
  type CodeLanguage,
  findFenceLanguage,
  loadedHighlighters,
} from "./code_languages";
import { type CodePart, partClass } from "./code_parts";
import { splitTones, toneClass } from "./code_tones";
import { findPartMarks, type TextRead } from "./part_rules";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A run of code: where it starts and ends, and the classes of its part and its tone, or "" for plain text. */
export interface CodeRun {
  readonly from: number;
  readonly to: number;
  readonly className: string;
}

/** The parts a parser gives a token, the outer one first, and the language they belong to. */
interface TokenParts {
  readonly id: string;
  readonly partList: readonly CodePart[];
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The parts of Markdown whose signs, as `#` and `**`, take the color of the words they hold. */
const HOLDING_PART_LIST: readonly CodePart[] = [
  "heading",
  "strong",
  "emphasis",
  "strike",
];

//////////////////////////////////////////////////////////////////////
// COLOR RUNS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the classes that the highlighters of `partHighlighter` give a token
 *
 * @param classes - the classes, one for each part around the token
 * @returns the language and the parts
 * @example
 * Input: crReadParts("markdown/heading markdown/punctuation")
 * Output: { id: "markdown", partList: ["heading", "punctuation"] }
 */
function crReadParts(classes: string): TokenParts {
  const pairList = classes.split(" ").map((name) => name.split("/"));
  return {
    id: pairList.at(-1)?.[0] ?? "",
    // The highlighters write nothing but the names of parts after the slash
    partList: pairList.map(([, part]) => part as CodePart),
  };
}

/**
 * - Gives the runs of one token: its parts carry the weight and the slant,
 *   and the innermost one the color; a sign inside a heading or a strong
 *   word takes the color of what holds it
 *
 * @param parts - the language and the parts of the token
 * @param from - the start of the token
 * @param text - its text
 * @returns the runs, which cover the token in order
 * @example
 * Input: crTokenRuns({ id: "yaml", partList: ["call"] }, 4, "*defaults")
 * Output: [{ from: 4, to: 5, className: "cp-call ct-control" }, { from: 5, to: 13, className: "cp-call ct-variable" }]
 */
function crTokenRuns(parts: TokenParts, from: number, text: string): CodeRun[] {
  const { id, partList } = parts;
  const inner = partList.at(-1) ?? "punctuation";
  const holder = partList.findLast((part) => HOLDING_PART_LIST.includes(part));
  const colored = inner === "punctuation" ? (holder ?? inner) : inner;
  const partNames = partList.map(partClass).join(" ");
  return splitTones(id, colored, text).map((piece) => ({
    from: from + piece.from,
    to: from + piece.to,
    className: `${partNames} ${toneClass(piece.tone)}`,
  }));
}

/**
 * - Colors a range of code for the editor and the page alike: the part of
 *   each token from its parser, the marks of the rules of the language over
 *   them, and the tone of each part from the theme of VS Code
 * - Code of another language inside, such as a script in HTML and a fence in
 *   Markdown, takes the tones of its own language
 *
 * @param language - the language of the file or the block, already loaded
 * @param tree - the syntax tree, whole or as far as it is parsed
 * @param read - reads the text of the code
 * @param from - the start of the range, at the start of a line
 * @param to - the end of the range, at the end of a line
 * @returns the runs with a class, in order; a gap between two runs is plain text
 * @example
 * Input: colorRuns(python, tree, read, 0, 9) on "import os"
 * Output: [{ from: 0, to: 6, className: "cp-module-word ct-control" }, { from: 7, to: 9, className: "cp-module ct-type" }]
 */
export function colorRuns(
  language: CodeLanguage,
  tree: Tree,
  read: TextRead,
  from: number,
  to: number,
): CodeRun[] {
  const markList = findPartMarks(language.partRules, tree, read, from, to);
  const runList: CodeRun[] = [];
  let next = 0;
  /** Adds the pieces of a token that no mark covers. */
  const addToken = (start: number, end: number, classes: string): void => {
    const parts = crReadParts(classes);
    let at = start;
    while ((markList[next]?.to ?? to) <= at && next < markList.length) {
      next += 1;
    }
    for (let index = next; at < end; index += 1) {
      const mark = markList[index];
      const stop = Math.min(end, mark?.from ?? end);
      if (stop > at) {
        runList.push(...crTokenRuns(parts, at, read(at, stop)));
      }
      at = mark === undefined ? end : Math.max(at, mark.to);
    }
  };
  highlightTree(tree, loadedHighlighters(), addToken, from, to);
  for (const mark of markList) {
    const parts = { id: language.id, partList: [mark.part] };
    runList.push(...crTokenRuns(parts, mark.from, read(mark.from, mark.to)));
  }
  return runList.sort((a, b) => a.from - b.from);
}

//////////////////////////////////////////////////////////////////////
// COLOR TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Colors a whole piece of code for the page, with the runs of `colorRuns`,
 *   so a part looks the same in the editor and on the page
 * - Plain text between two colored runs is a run of its own with no class
 *
 * @param fenceName - the words after the fence of the block
 * @param text - the code
 * @returns the runs, which cover the whole text in order, or null for a language Folio does not know
 * @example
 * Input: await colorText("py", "import os")
 * Output: [{ from: 0, to: 6, className: "cp-module-word ct-control" }, { from: 6, to: 7, className: "" }, { from: 7, to: 9, className: "cp-module ct-type" }]
 */
export async function colorText(
  fenceName: string,
  text: string,
): Promise<CodeRun[] | null> {
  const language = findFenceLanguage(fenceName);
  if (language === null) {
    return null;
  }
  const tree = (await language.load()).parser.parse(text);
  const read = (from: number, to: number): string => text.slice(from, to);
  const runList: CodeRun[] = [];
  let at = 0;
  for (const run of colorRuns(language, tree, read, 0, text.length)) {
    if (run.from > at) {
      runList.push({ from: at, to: run.from, className: "" });
    }
    runList.push(run);
    at = run.to;
  }
  if (text.length > at) {
    runList.push({ from: at, to: text.length, className: "" });
  }
  return runList;
}
