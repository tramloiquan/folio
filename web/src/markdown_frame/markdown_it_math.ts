//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { MarkdownIt, StateBlock, StateInline } from "markdown-it";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The character code of `$`. */
const DOLLAR = 0x24;

/** The character code of `\`. */
const BACKSLASH = 0x5c;

/** A character after which a closing `$` is money, not the end of a formula. */
const DIGIT_PATTERN = /\d/;

/** A space, a tab, or a line break. */
const SPACE_PATTERN = /\s/;

//////////////////////////////////////////////////////////////////////
// ADD MATH SYNTAX FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads a formula inside a line: `$x^2$`, or `$$x^2$$` as a formula on a
 *   line of its own inside the text
 * - The opening `$` has no space after it, and the closing `$` has no space
 *   before it and no digit after it, so `$5 and $10` stays money
 *
 * @param state - the inline state of markdown-it
 * @param isSilent - true when markdown-it only asks whether a formula starts here
 * @returns whether a formula was read
 * @example
 * Input: the text "area $\pi r^2$ here" with the position on "$"
 * Output: true, and a math_inline token whose content is "\pi r^2"
 */
function amsReadInline(state: StateInline, isSilent: boolean): boolean {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== DOLLAR) {
    return false;
  }
  const isDisplay = state.src.charCodeAt(start + 1) === DOLLAR;
  const marker = isDisplay ? "$$" : "$";
  const contentStart = start + marker.length;
  const firstChar = state.src.charAt(contentStart);
  if (firstChar === "" || (!isDisplay && SPACE_PATTERN.test(firstChar))) {
    return false;
  }
  let end = state.src.indexOf(marker, contentStart);
  while (end !== -1 && state.src.charCodeAt(end - 1) === BACKSLASH) {
    end = state.src.indexOf(marker, end + 1);
  }
  const content = end === -1 ? "" : state.src.slice(contentStart, end);
  const isClosed =
    end !== -1 &&
    end <= state.posMax &&
    content.trim() !== "" &&
    (isDisplay ||
      (!SPACE_PATTERN.test(content.charAt(content.length - 1)) &&
        !DIGIT_PATTERN.test(state.src.charAt(end + 1))));
  if (isClosed && !isSilent) {
    const token = state.push("math_inline", "span", 0);
    token.markup = marker;
    token.content = content.trim();
    token.meta = { isDisplay };
  }
  if (isClosed) {
    state.pos = end + marker.length;
  }
  return isClosed;
}

/**
 * - Reads a formula on lines of its own, from a line that starts with `$$`
 *   to a line that ends with `$$`, or one line such as `$$ x^2 $$`
 *
 * @param state - the block state of markdown-it
 * @param startLine - the line where the formula would start
 * @param endLine - the line after the last one markdown-it may read
 * @param isSilent - true when markdown-it only asks whether a formula starts here
 * @returns whether a formula was read
 * @example
 * Input: the lines "$$", "E = mc^2", "$$" with startLine on the first
 * Output: true, and a math_block token whose content is "E = mc^2"
 */
function amsReadBlock(
  state: StateBlock,
  startLine: number,
  endLine: number,
  isSilent: boolean,
): boolean {
  const lineStart =
    (state.bMarks[startLine] ?? 0) + (state.tShift[startLine] ?? 0);
  const lineEnd = state.eMarks[startLine] ?? 0;
  const isIndentedCode = (state.sCount[startLine] ?? 0) - state.blkIndent >= 4;
  const firstLine = state.src.slice(lineStart, lineEnd);
  if (isIndentedCode || !firstLine.startsWith("$$")) {
    return false;
  }
  if (isSilent) {
    return true;
  }
  const rest = firstLine.slice(2);
  const isOneLine = rest.trimEnd().endsWith("$$") && rest.trim().length > 2;
  let contentList = [isOneLine ? rest.trimEnd().slice(0, -2) : rest];
  let line = startLine;
  let isClosed = isOneLine;
  while (!isClosed && line + 1 < endLine) {
    line += 1;
    const text = state.src.slice(
      (state.bMarks[line] ?? 0) + (state.tShift[line] ?? 0),
      state.eMarks[line] ?? 0,
    );
    const isEnd = text.trimEnd().endsWith("$$");
    contentList = [...contentList, isEnd ? text.trimEnd().slice(0, -2) : text];
    isClosed = isEnd;
  }
  const token = state.push("math_block", "div", 0);
  token.block = true;
  token.markup = "$$";
  token.content = contentList.join("\n").trim();
  token.map = [startLine, line + 1];
  state.line = line + 1;
  return true;
}

/**
 * - Adds `$…$` and `$$…$$` to a markdown-it instance, each written as a
 *   formula holder whose text is the TeX source, which `katex_formulas.ts`
 *   draws later
 *
 * @param md - the markdown-it instance to extend
 * @example
 * Input: addMathSyntax(md); md.render("$x$")
 * Output: '<p><span class="formula" data-formula="inline">x</span></p>\n'
 */
export function addMathSyntax(md: MarkdownIt): void {
  md.inline.ruler.after("escape", "math_inline", amsReadInline);
  md.block.ruler.before("fence", "math_block", amsReadBlock, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });
  md.renderer.rules.math_inline = (tokens, index) => {
    const token = tokens[index];
    const kind = token?.meta?.isDisplay === true ? "block" : "inline";
    return `<span class="formula" data-formula="${kind}">${md.utils.escapeHtml(token?.content ?? "")}</span>`;
  };
  md.renderer.rules.math_block = (tokens, index) => {
    const token = tokens[index];
    const line = token?.attrGet("data-line");
    const lineAttribute =
      line === null || line === undefined ? "" : ` data-line="${String(line)}"`;
    return `<div class="formula-box"${lineAttribute}><span class="formula" data-formula="block">${md.utils.escapeHtml(token?.content ?? "")}</span></div>\n`;
  };
}
