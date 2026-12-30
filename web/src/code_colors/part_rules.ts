//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { SyntaxNode, Tree } from "@lezer/common";

import type { CodePart } from "./code_parts";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Reads the text of the code between two places. */
export type TextRead = (from: number, to: number) => string;

/** A range of code and the part a rule found there. */
export interface PartMark {
  readonly from: number;
  readonly to: number;
  readonly part: CodePart;
}

/** A part found on the text of a line: each match of the global pattern is the part, outside comments and text values. */
export interface PartPattern {
  readonly pattern: RegExp;
  readonly part: CodePart;
}

/** The escapes of a text value, for a parser that gives the whole text one node. */
export interface EscapeRule {
  /** The names of the nodes that hold a text value. */
  readonly nodeList: readonly string[];
  /** The start of a text that knows no escape, such as one between backticks in Go, or null when each text has them. */
  readonly rawPattern: RegExp | null;
}

/** The letters before the first quote of a text value that change how it is read, as the `f` of `f"{total}"`. */
export interface PrefixRule {
  /** The names of the nodes that hold a text value. */
  readonly nodeList: readonly string[];
  /** The letters, at the start of the node. */
  readonly pattern: RegExp;
}

/** What one language adds to its parser. */
export interface PartRules {
  /** The part of a node, or null to look inside it; a part claims the whole node. */
  readonly nodePart?: (node: SyntaxNode, read: TextRead) => CodePart | null;
  readonly patternList?: readonly PartPattern[];
  readonly escapeRule?: EscapeRule;
  readonly prefixRule?: PrefixRule;
  /** Whether a comment that starts with two stars holds tags, as `@param rate`. */
  readonly hasDocTags?: boolean;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The words inside a comment that ask for work, which Python draws in the color of a keyword. */
const TODO_PATTERN = /\b(?:TODO|FIXME|XXX|HACK|NOTE)\b/g;

/** A tag at the start of a line of a documentation comment, with the name that a parameter tag gives after its type. */
const DOC_TAG_PATTERN =
  /(?<=^[ \t]*(?:\/\*\*+|\*)[ \t]*)(@[A-Za-z]+)(?:([ \t]+(?:\{[^}\n]*\}[ \t]+)?)(\$?[\w.]+))?/gm;

/** The tags of a documentation comment that a name of the code follows. */
const DOC_NAME_PATTERN = /^@(?:arg|argument|param|property|prop|typeParam)$/;

/** A name of capitals, digits, and `_`, with at least two letters or digits, such as `TAX_RATE`. */
const CONSTANT_NAME_PATTERN = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;

/** A name in capitals with small letters, such as `OrderBook`. */
const PASCAL_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/;

/** An escape inside a text value, such as `\n`, `\x41`, and `\u00e9`. */
const ESCAPE_PATTERN =
  /\\(?:u\{[0-9A-Fa-f]+\}|u+[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{1,2}|[0-7]{1,3}|.)/g;

/** The names of nodes that hold a comment or a text value, inside which no pattern matches. */
const QUOTED_NODE_PATTERN = /comment|string/i;

/** The rules of a language whose parser marks every part. */
export const NO_RULES: PartRules = {};

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part a name takes by its form, for a language whose habits
 *   are firm: a name of capitals is a constant, and a name in capitals with
 *   small letters a type
 * - A name of capitals right before `.` or `(` takes no part, since it is an
 *   object used as a namespace, as `JSON.parse`, or a macro
 *
 * @param name - the name
 * @param after - the text right after it, on its line
 * @returns the part, or null for a plain name
 * @example
 * Input: nameByForm("TAX_RATE", ")"); nameByForm("OrderBook", "("); nameByForm("JSON", ".parse")
 * Output: "constant"; "type"; null
 */
export function nameByForm(name: string, after: string): CodePart | null {
  let part: CodePart | null = null;
  if (PASCAL_NAME_PATTERN.test(name)) {
    part = "type";
  } else if (CONSTANT_NAME_PATTERN.test(name) && !/^\s*[.(]/.test(after)) {
    part = "constant";
  }
  return part;
}

/**
 * - Tells whether a node lies inside a node of one of the given names,
 *   looking up no further than a node of a stop name
 *
 * @param node - the node
 * @param nameList - the names of the node to find
 * @param stopList - the names that end the search
 * @returns true when such a node holds it
 * @example
 * Input: isInside(nodeOf("int"), ["TypeDef"], ["Body"]) in "def f(x: list[int]):"
 * Output: true
 */
export function isInside(
  node: SyntaxNode,
  nameList: readonly string[],
  stopList: readonly string[],
): boolean {
  let found = false;
  for (
    let above = node.parent;
    above !== null && !found && !stopList.includes(above.name);
    above = above.parent
  ) {
    found = nameList.includes(above.name);
  }
  return found;
}

//////////////////////////////////////////////////////////////////////
// FIND PART MARKS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Splits the range of a comment around each word that asks for work, each
 *   tag of a documentation comment, and the name a parameter tag gives
 *
 * @param from - the start of the comment
 * @param text - its text
 * @param part - the part of the comment, or null when its parser already gives it
 * @param hasDocTags - whether a comment that starts with two stars holds tags
 * @returns the marks, with the pieces between them when a part is given
 * @example
 * Input: fpCommentMarks(10, "# TODO: sum", null, false); fpCommentMarks(0, "/** @param rate - a share", null, true)
 * Output: [{ from: 12, to: 16, part: "todo" }]; [{ from: 4, to: 10, part: "docTag" }, { from: 11, to: 15, part: "variable" }]
 */
function fpCommentMarks(
  from: number,
  text: string,
  part: CodePart | null,
  hasDocTags: boolean,
): PartMark[] {
  const foundList: PartMark[] = [...text.matchAll(TODO_PATTERN)].map(
    (match) => ({
      from: from + match.index,
      to: from + match.index + match[0].length,
      part: "todo",
    }),
  );
  if (hasDocTags && text.startsWith("/**")) {
    for (const match of text.matchAll(DOC_TAG_PATTERN)) {
      const [, tag = "", space = "", name = ""] = match;
      const start = from + match.index;
      const nameStart = start + tag.length + space.length;
      foundList.push({ from: start, to: start + tag.length, part: "docTag" });
      if (DOC_NAME_PATTERN.test(tag) && name !== "") {
        foundList.push({
          from: nameStart,
          to: nameStart + name.length,
          part: "variable",
        });
      }
    }
  }
  const markList: PartMark[] = [];
  let pieceStart = from;
  for (const mark of foundList.sort((a, b) => a.from - b.from)) {
    // A word such as NOTE right after a parameter tag is a name, and is found twice
    if (mark.from >= pieceStart) {
      if (part !== null && mark.from > pieceStart) {
        markList.push({ from: pieceStart, to: mark.from, part });
      }
      markList.push(mark);
      pieceStart = mark.to;
    }
  }
  const end = from + text.length;
  if (part !== null && end > pieceStart) {
    markList.push({ from: pieceStart, to: end, part });
  }
  return markList;
}

/**
 * - Finds each match of the patterns of a language on the lines of a range,
 *   outside a comment and a text value
 *
 * @param patternList - the patterns of the language
 * @param tree - the syntax tree
 * @param read - reads the text
 * @param from - the start of the range, at the start of a line
 * @param to - the end of the range, at the end of a line
 * @returns the marks, in order
 * @example
 * Input: fpPatternMarks([SQL definition], tree, read, 0, 30) on "CREATE TABLE orders (id INT);"
 * Output: [{ from: 13, to: 19, part: "definition" }]
 */
function fpPatternMarks(
  patternList: readonly PartPattern[],
  tree: Tree,
  read: TextRead,
  from: number,
  to: number,
): PartMark[] {
  const markList: PartMark[] = [];
  let lineStart = from;
  for (const line of read(from, to).split("\n")) {
    for (const { pattern, part } of patternList) {
      for (const match of line.matchAll(pattern)) {
        const start = lineStart + match.index;
        const end = start + match[0].length;
        const node = tree.resolveInner(start, 1);
        const isTaken = markList.some(
          (mark) => mark.from < end && start < mark.to,
        );
        if (end > start && !isTaken && !QUOTED_NODE_PATTERN.test(node.name)) {
          markList.push(
            ...(part === "comment"
              ? fpCommentMarks(start, match[0], part, false)
              : [{ from: start, to: end, part }]),
          );
        }
      }
    }
    lineStart += line.length + 1;
  }
  return markList.sort((a, b) => a.from - b.from);
}

/**
 * - Finds each escape of a text value
 *
 * @param from - the start of the text value
 * @param text - the text value with its quotes
 * @param rawPattern - the start of a text that knows no escape, or null
 * @returns the marks of the escapes
 * @example
 * Input: fpEscapeMarks(10, '"tea\\n"', null)
 * Output: [{ from: 14, to: 16, part: "constant" }]
 */
function fpEscapeMarks(
  from: number,
  text: string,
  rawPattern: RegExp | null,
): PartMark[] {
  const isRaw = rawPattern?.test(text) === true;
  return [...(isRaw ? [] : text.matchAll(ESCAPE_PATTERN))].map((match) => ({
    from: from + match.index,
    to: from + match.index + match[0].length,
    part: "constant",
  }));
}

/**
 * - Finds the parts that the rules of a language name over a range of code:
 *   first each pattern on each line, then each node the language claims,
 *   then each escape inside a text value and each word that asks for work
 *   inside a comment
 * - A mark never covers a range an earlier mark holds, so the marks come in
 *   order and never overlap
 *
 * @param rules - the rules of the language
 * @param tree - the syntax tree of the code, whole or as far as it is parsed
 * @param read - reads the text of the code
 * @param from - the start of the range, at the start of a line
 * @param to - the end of the range, at the end of a line
 * @returns the marks
 * @example
 * Input: findPartMarks(PYTHON_RULES, tree, read, 0, 25) on "import os\nx: int = os.sep"
 * Output: [{ from: 7, to: 9, part: "type" }, { from: 13, to: 16, part: "type" }]
 */
export function findPartMarks(
  rules: PartRules,
  tree: Tree,
  read: TextRead,
  from: number,
  to: number,
): PartMark[] {
  const patternMarkList =
    rules.patternList === undefined
      ? []
      : fpPatternMarks(rules.patternList, tree, read, from, to);
  const nodeMarkList: PartMark[] = [];
  const nodePart = rules.nodePart;
  tree.iterate({
    from,
    to,
    enter: (ref) => {
      const node = ref.node;
      const part = nodePart === undefined ? null : nodePart(node, read);
      const isComment =
        part === "comment" ||
        (part === null &&
          /comment/i.test(ref.name) &&
          node.firstChild === null);
      if (isComment) {
        nodeMarkList.push(
          ...fpCommentMarks(
            ref.from,
            read(ref.from, ref.to),
            part,
            rules.hasDocTags === true,
          ),
        );
      } else if (part !== null) {
        nodeMarkList.push({ from: ref.from, to: ref.to, part });
      } else if (rules.escapeRule?.nodeList.includes(ref.name) === true) {
        nodeMarkList.push(
          ...fpEscapeMarks(
            ref.from,
            read(ref.from, ref.to),
            rules.escapeRule.rawPattern,
          ),
        );
      }
      if (part === null && rules.prefixRule?.nodeList.includes(ref.name)) {
        const prefix = rules.prefixRule.pattern.exec(
          read(ref.from, Math.min(ref.to, ref.from + 4)),
        );
        if (prefix !== null) {
          nodeMarkList.push({
            from: ref.from,
            to: ref.from + prefix[0].length,
            part: "textPrefix",
          });
        }
      }
      return part === null;
    },
  });
  const markList = [...patternMarkList];
  for (const mark of nodeMarkList) {
    const isTaken = patternMarkList.some(
      (held) => held.from < mark.to && mark.from < held.to,
    );
    if (!isTaken && mark.to > mark.from) {
      markList.push(mark);
    }
  }
  return markList.sort((a, b) => a.from - b.from);
}
