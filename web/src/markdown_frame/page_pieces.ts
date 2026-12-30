//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Token } from "markdown-it";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** An HTML tag, with its slash and its name; a text in quotes may hold a `>`. */
const TAG_PATTERN = /<(\/?)([a-z][a-z0-9-]*)(?:"[^"]*"|'[^']*'|[^'">])*>/gi;

const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;

/** The elements that have no end tag, so none waits for one. */
const VOID_TAG_SET = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

/** A heading written as HTML, which the contents of the page have to know before it is drawn. */
const HTML_HEADING_PATTERN = /<h[1-6]\b/i;

//////////////////////////////////////////////////////////////////////
// LIST PIECES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the HTML that the author of the text wrote in one block
 *
 * @param token - the block, whose words are its children
 * @returns the HTML, or an empty text
 * @example
 * Input: the paragraph `Press <kbd>Esc</kbd>`
 * Output: "<kbd></kbd>"
 */
function lpReadHtml(token: Token): string {
  const written = token.type === "html_block" ? [token] : [];
  const inline = (token.children ?? []).filter(
    (child) => child.type === "html_inline",
  );
  return [...written, ...inline].map(({ content }) => content).join("");
}

/**
 * - Follows the elements that a piece of HTML opens and closes
 *
 * @param openTags - the elements that are open before it, the outermost first;
 *   the piece adds and takes away its own
 * @param html - the piece
 * @returns whether each end tag closes the element opened last, and nothing is
 *   left that only a browser can make sense of
 * @example
 * Input: ["details"] and "</details><p>"
 * Output: true, with openTags as ["p"]
 */
function lpFollowTags(openTags: string[], html: string): boolean {
  const text = html.replace(COMMENT_PATTERN, "");
  let isClear = !text.replace(TAG_PATTERN, "").includes("<");
  for (const [, slash, name = ""] of text.matchAll(TAG_PATTERN)) {
    const tag = name.toLowerCase();
    if (slash === "/") {
      isClear &&= openTags.pop() === tag;
    } else if (!VOID_TAG_SET.has(tag)) {
      openTags.push(tag);
    }
  }
  return isClear;
}

/**
 * - Splits a page into pieces that can be cleaned and drawn one after another
 * - A piece is one block of the page with all that is inside it; blocks between
 *   an HTML element and its end tag stay in one piece, since a browser would
 *   close the element at the end of the piece
 * - HTML that does not add up, or that holds a heading, leaves the whole page in
 *   one piece
 *
 * @param tokens - the page as markdown-it reads it
 * @returns the pieces, in order, which hold every token
 * @example
 * Input: a heading, a paragraph, and a list of three items
 * Output: three pieces
 */
export function listPieces(tokens: readonly Token[]): Token[][] {
  const pieces: Token[][] = [];
  const openTags: string[] = [];
  let piece: Token[] = [];
  let depth = 0;
  let isClear = true;
  for (const token of tokens) {
    const html = lpReadHtml(token);
    isClear &&=
      !HTML_HEADING_PATTERN.test(html) && lpFollowTags(openTags, html);
    piece.push(token);
    depth += token.nesting;
    if (depth === 0 && openTags.length === 0) {
      pieces.push(piece);
      piece = [];
    }
  }
  const isWhole = !isClear || piece.length > 0;
  return isWhole ? [[...tokens]] : pieces;
}
