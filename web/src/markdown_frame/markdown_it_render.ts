//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import markdownIt, {
  type MarkdownIt,
  type StateCore,
  type Token,
} from "markdown-it";

import { addMathSyntax } from "./markdown_it_math";
import {
  breakLongWords,
  findLanguage,
  type PageLanguage,
} from "./page_language";
import { listPieces } from "./page_pieces";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Deeper Markdown is damage or an attack, and stays text. */
const MAX_NESTING = 40;

/** The language name of a diagram block. */
const DIAGRAM_LANGUAGE = "mermaid";

/** The language name of a formula block. */
const MATH_LANGUAGE = "math";

/** The name of a language after a fence; anything else is not a name. */
const LANGUAGE_PATTERN = /^[\w+#.-]{1,32}$/;

/** The box at the start of a task: `[ ]`, `[x]`, or `[X]`, then a space. */
const TASK_PATTERN = /^\[([ xX])\][ \t]/;

/** What an anchor keeps: letters and marks of every script, digits, `_`, `-`, and spaces. */
const ANCHOR_DROP_PATTERN = /[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu;

/** The alignment that markdown-it writes as a style on a table cell. */
const ALIGN_PATTERN = /^text-align:(left|center|right)$/;

/** Blocks with no opening and closing pair that still get a line number. */
const SINGLE_BLOCK_TYPE_SET = new Set([
  "fence",
  "code_block",
  "math_block",
  "hr",
]);

/** Tokens whose text an anchor reads. */
const ANCHOR_TEXT_TYPE_SET = new Set(["text", "code_inline", "math_inline"]);

/** Where a long word may go on in the next line. */
const BREAK_HTML = "<wbr>";

/** What a piece of the page starts with when it is a heading, or the title in its band. */
const HEADING_START_SET = new Set(["heading_open", "title_band_open"]);

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The page HTML of a text, before cleaning, and the kinds of content it holds. */
export interface RenderedMarkdown {
  readonly html: string;
  /** The same HTML in pieces that can be cleaned and drawn one after another. */
  readonly pieces: readonly string[];
  /** The headings alone, which the contents show before the whole page is drawn. */
  readonly headingHtml: string;
  readonly hasCode: boolean;
  readonly hasDiagram: boolean;
  readonly hasFormula: boolean;
  /** The language of the text, for the root of the page. */
  readonly language: PageLanguage;
}

/** How a text is drawn: as a page, or as a cell of a notebook. */
export interface RenderMarkdownOptions {
  /** A notebook cell: no title band, and a diagram block stays code. */
  readonly isCell: boolean;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the language name written after a fence, in lower case, or an
 *   empty text when the info is not a language name
 *
 * @param info - the info string of a fence, such as "rust title=main.rs"
 * @returns the language name
 * @example
 * Input: languageOf("Rust title=main.rs")
 * Output: "rust"
 */
function languageOf(info: string): string {
  const name = info.trim().split(/\s+/)[0] ?? "";
  return LANGUAGE_PATTERN.test(name) ? name.toLowerCase() : "";
}

//////////////////////////////////////////////////////////////////////
// RENDER MARKDOWN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the anchor of a heading in the way GitHub does: lower case,
 *   punctuation dropped, each space a `-`, letters of every script kept
 * - A repeated anchor gets `-1`, `-2`, and so on, so each is unique on the page
 *
 * @param text - the plain text of the heading
 * @param usedAnchors - how often each anchor was made on this page so far
 * @returns the anchor, with no `#`
 * @example
 * Input: rmAnchorOf("Tiếng Việt & bảng", new Map())
 * Output: "tiếng-việt--bảng"
 */
function rmAnchorOf(text: string, usedAnchors: Map<string, number>): string {
  const base = text
    .trim()
    .toLowerCase()
    .replace(ANCHOR_DROP_PATTERN, "")
    .replace(/ /g, "-");
  const count = usedAnchors.get(base) ?? 0;
  usedAnchors.set(base, count + 1);
  return count === 0 ? base : `${base}-${String(count)}`;
}

/**
 * - Gives each block its first line of the source, counted from 1, as
 *   `data-line`, which the scroll report and the live page read
 * - Gives each heading the id `h-` and its anchor
 * - Puts a heading 1 that opens the text on the title band, except in a
 *   notebook cell
 *
 * @param state - the core state of markdown-it, after the inline rules
 * @example
 * Input: the tokens of "# Title\n\nText"
 * Output: a header title-band around the heading, which has id="h-title" and data-line="1", and the paragraph data-line="3"
 */
function rmMarkBlocks(state: StateCore): void {
  const isCell = state.env.isCell === true;
  const usedAnchors = new Map<string, number>();
  for (const [index, token] of state.tokens.entries()) {
    const isBlock =
      token.map !== null &&
      (token.nesting === 1 || SINGLE_BLOCK_TYPE_SET.has(token.type));
    if (isBlock && token.map !== null) {
      token.attrSet("data-line", String(token.map[0] + 1));
    }
    if (token.type === "heading_open") {
      const text = (state.tokens[index + 1]?.children ?? [])
        .filter((child) => ANCHOR_TEXT_TYPE_SET.has(child.type))
        .map((child) => child.content)
        .join("");
      token.attrSet("id", `h-${rmAnchorOf(text, usedAnchors)}`);
    }
  }
  const first = state.tokens[0];
  const closeIndex = state.tokens.findIndex(
    (token) => token.type === "heading_close",
  );
  const hasBand =
    !isCell && first?.type === "heading_open" && first.tag === "h1";
  if (hasBand && closeIndex > 0) {
    const bandOpen = new state.Token("title_band_open", "header", 1);
    bandOpen.block = true;
    bandOpen.attrSet("class", "title-band");
    bandOpen.attrSet("data-line", first.attrGet("data-line") ?? "1");
    const bandClose = new state.Token("title_band_close", "header", -1);
    bandClose.block = true;
    state.tokens.splice(closeIndex + 1, 0, bandClose);
    state.tokens.unshift(bandOpen);
  }
}

/**
 * - Turns a list item whose text starts with `[ ]` or `[x]` into a task: the
 *   box becomes a checkbox that cannot be clicked, the item gets the class
 *   `task`, and its list the class `task-list`
 *
 * @param state - the core state of markdown-it, after the inline rules
 * @example
 * Input: the tokens of "- [x] done"
 * Output: <ul class="task-list"><li class="task"><p><input type="checkbox" disabled checked>done
 */
function rmMarkTasks(state: StateCore): void {
  const tokens = state.tokens;
  for (const [index, token] of tokens.entries()) {
    const itemOpen = tokens[index - 2];
    const firstChild = token.children?.[0];
    const match =
      firstChild?.type === "text"
        ? TASK_PATTERN.exec(firstChild.content)
        : null;
    const isTask =
      token.type === "inline" &&
      tokens[index - 1]?.type === "paragraph_open" &&
      itemOpen?.type === "list_item_open" &&
      firstChild !== undefined &&
      match !== null;
    if (isTask) {
      firstChild.content = firstChild.content.slice(match[0].length);
      const box = new state.Token("html_inline", "", 0);
      const isDone = match[1] !== " ";
      box.content = `<input type="checkbox" disabled${isDone ? " checked" : ""}>`;
      token.children?.unshift(box);
      itemOpen.attrJoin("class", "task");
      const listOpen = tokens
        .slice(0, index - 2)
        .findLast(
          (candidate) =>
            candidate.level === itemOpen.level - 1 &&
            (candidate.type === "bullet_list_open" ||
              candidate.type === "ordered_list_open"),
        );
      if (listOpen?.attrGet("class") === null) {
        listOpen.attrSet("class", "task-list");
      }
    }
  }
}

/**
 * - Gives the words of the paragraph or of the tight list item that a token
 *   opens, with no code, whose words are of no language
 *
 * @param tokens - the tokens of the text
 * @param index - the place of the opening token
 * @returns the words
 * @example
 * Input: the tokens of "- use `ls` now", 1
 * Output: "use   now"
 */
function rmWordsOf(tokens: Token[], index: number): string {
  const isItem = tokens[index]?.type === "list_item_open";
  const paragraph = tokens[isItem ? index + 1 : index];
  const inline = tokens[isItem ? index + 2 : index + 1];
  const isRead =
    paragraph?.type === "paragraph_open" && (!isItem || paragraph.hidden);
  return isRead
    ? (inline?.children ?? [])
        .map((child) => (child.type === "text" ? child.content : " "))
        .join("")
    : "";
}

/**
 * - Gives each paragraph and list item a `lang` when its language is another
 *   one than that of what it stands in, so a Vietnamese item of an English
 *   page is not cut by English rules
 * - A web address that is its own link text gets the empty `lang`, since a
 *   hyphen would read as a part of it
 *
 * @param tokens - the tokens of the text, which this changes
 * @param pageLanguage - the language of the whole text
 * @example
 * Input: the tokens of "- The one\n- Lãi suất điều hành", "en"
 * Output: the second item has lang="vi"
 */
function rmMarkLanguages(tokens: Token[], pageLanguage: PageLanguage): void {
  const aroundList: PageLanguage[] = [pageLanguage];
  for (const link of tokens.flatMap((token) => token.children ?? [])) {
    if (link.type === "link_open" && link.info === "auto") {
      link.attrSet("lang", "");
    }
  }
  for (const [index, token] of tokens.entries()) {
    const around = aroundList.at(-1) ?? pageLanguage;
    if (token.type === "list_item_open" || token.type === "paragraph_open") {
      const own = token.hidden
        ? around
        : findLanguage(rmWordsOf(tokens, index), around);
      if (own !== around) {
        token.attrSet("lang", own);
      }
      aroundList.push(own);
    } else if (
      token.type === "list_item_close" ||
      token.type === "paragraph_close"
    ) {
      aroundList.pop();
    }
  }
}

/**
 * - Writes a fenced or indented block: a `mermaid` block as a diagram
 *   holder, a `math` block as a formula holder, and any other as a code box
 *   with its language name above the code
 * - Each holder keeps its source as escaped text, which the drawing reads
 * - In a notebook cell a `mermaid` block is a code box too
 *
 * @param tokens - the tokens of the text
 * @param index - the place of the block among them
 * @param isCell - whether the text is a cell of a notebook
 * @returns the HTML of the block
 * @example
 * Input: the tokens of "```rust\nfn main() {}\n```", 0, false
 * Output: '<div class="code-box" data-line="1"><div class="code-lang">rust</div><pre><code data-lang="rust">fn main() {}</code></pre></div>\n'
 */
function rmRenderFence(
  tokens: Token[],
  index: number,
  isCell: boolean,
): string {
  const token = tokens[index];
  const language = token?.type === "fence" ? languageOf(token.info) : "";
  const source = escapeHtml((token?.content ?? "").replace(/\n$/, ""));
  const line = token?.attrGet("data-line");
  const lineAttribute =
    line === null || line === undefined ? "" : ` data-line="${String(line)}"`;
  const label =
    language === ""
      ? ""
      : `<div class="code-lang">${escapeHtml(language)}</div>`;
  const languageAttribute =
    language === "" ? "" : ` data-lang="${escapeHtml(language)}"`;
  let html = `<div class="code-box"${lineAttribute}>${label}<pre><code${languageAttribute}>${source}</code></pre></div>\n`;
  if (language === DIAGRAM_LANGUAGE && !isCell) {
    html = `<div class="diagram"${lineAttribute} data-diagram="">${source}</div>\n`;
  } else if (language === MATH_LANGUAGE) {
    html = `<div class="formula-box"${lineAttribute}><span class="formula" data-formula="block">${source}</span></div>\n`;
  }
  return html;
}

/**
 * - Writes the alignment of a table cell as the class `align-left`,
 *   `align-center`, or `align-right`, since no `style` attribute passes the
 *   cleaning
 * - Wraps each table in a `table-box` that scrolls sideways
 *
 * @param md - the markdown-it instance to change
 * @example
 * Input: rmRenderTableParts(md); md.render("| a |\n|--:|\n| 1 |")
 * Output: '<div class="table-box" data-line="1"><table>...<th class="align-right">a</th>...'
 */
function rmRenderTableParts(md: MarkdownIt): void {
  md.renderer.rules.table_open = (tokens, index) => {
    const line = tokens[index]?.attrGet("data-line");
    const lineAttribute =
      line === null || line === undefined ? "" : ` data-line="${String(line)}"`;
    return `<div class="table-box"${lineAttribute}><table>\n`;
  };
  md.renderer.rules.table_close = () => "</table></div>\n";
  const renderCell: NonNullable<typeof md.renderer.rules.th_open> = (
    tokens,
    index,
    options,
    _env,
    renderer,
  ) => {
    const token = tokens[index];
    const style = token?.attrGet("style");
    const align = typeof style === "string" ? ALIGN_PATTERN.exec(style) : null;
    if (token?.attrs) {
      token.attrs = token.attrs.filter(([name]) => name !== "style");
    }
    if (align?.[1] !== undefined) {
      token?.attrJoin("class", `align-${align[1]}`);
    }
    return renderer.renderToken(tokens, index, options);
  };
  md.renderer.rules.th_open = renderCell;
  md.renderer.rules.td_open = renderCell;
}

/** The one markdown-it instance of the frame, set up on first use. */
let markdown: MarkdownIt | null = null;

/**
 * - Escapes a text for HTML with the function of markdown-it
 *
 * @param text - the text to escape
 * @returns the escaped text
 * @example
 * Input: escapeHtml("a < b")
 * Output: "a &lt; b"
 */
function escapeHtml(text: string): string {
  return renderer().utils.escapeHtml(text);
}

/**
 * - Gives the markdown-it instance of the frame, setting it up on first use
 *
 * @returns the instance, with tables, strikethrough, links in plain text,
 *   raw HTML, formulas, tasks, anchors, and line numbers
 * @example
 * Input: renderer()
 * Output: the same MarkdownIt each time
 */
function renderer(): MarkdownIt {
  if (markdown === null) {
    const md = markdownIt("default", {
      html: true,
      linkify: true,
      typographer: false,
      maxNesting: MAX_NESTING,
    });
    addMathSyntax(md);
    md.core.ruler.push("folio_tasks", (state) => {
      rmMarkTasks(state);
    });
    md.core.ruler.push("folio_blocks", (state) => {
      rmMarkBlocks(state);
    });
    const renderFence: NonNullable<typeof md.renderer.rules.fence> = (
      tokens,
      index,
      _options,
      env,
    ) => rmRenderFence(tokens, index, env?.isCell === true);
    md.renderer.rules.fence = renderFence;
    md.renderer.rules.code_block = renderFence;
    rmRenderTableParts(md);
    md.renderer.rules.text = (tokens, index) =>
      breakLongWords(tokens[index]?.content ?? "", "text")
        .map((piece) => md.utils.escapeHtml(piece))
        .join(BREAK_HTML);
    md.renderer.rules.code_inline = (tokens, index) => {
      const pieces = breakLongWords(tokens[index]?.content ?? "", "code");
      return `<code>${pieces.map((piece) => md.utils.escapeHtml(piece)).join(BREAK_HTML)}</code>`;
    };
    markdown = md;
  }
  return markdown;
}

/**
 * - Turns a Markdown text into page HTML, before cleaning
 * - Tells which kinds of content the text holds, so the frame loads only the
 *   libraries the page needs
 * - A notebook cell gets no title band, and a diagram block stays code
 *
 * @param text - the whole text of the file or of the cell
 * @param options - whether the text is a cell of a notebook; a page when left out
 * @returns the HTML, whole and in pieces, and the kinds of content
 * @example
 * Input: renderMarkdown("# Notes\n\n```mermaid\nflowchart LR\n  A-->B\n```")
 * Output: { html: '<header class="title-band" data-line="1"><h1 data-line="1" id="h-notes">Notes</h1>\n</header>\n<div class="diagram" data-line="3" data-diagram="">flowchart LR\n  A--&gt;B</div>\n', hasCode: false, hasDiagram: true, hasFormula: false, language: "" }
 */
export function renderMarkdown(
  text: string,
  options: Readonly<RenderMarkdownOptions> = { isCell: false },
): RenderedMarkdown {
  const md = renderer();
  const { isCell } = options;
  const env = { isCell };
  const tokens = md.parse(text, env);
  const language = findLanguage(
    tokens
      .flatMap((token) => token.children ?? [])
      .filter((child) => child.type === "text")
      .map((child) => child.content)
      .join(" "),
    "",
  );
  rmMarkLanguages(tokens, language);
  let hasCode = false;
  let hasDiagram = false;
  let hasFormula = false;
  for (const token of tokens) {
    const codeLanguage =
      token.type === "fence"
        ? languageOf(token.info)
        : token.type === "code_block"
          ? ""
          : null;
    const isDiagram = !isCell && codeLanguage === DIAGRAM_LANGUAGE;
    hasDiagram ||= isDiagram;
    hasFormula ||=
      codeLanguage === MATH_LANGUAGE ||
      token.type === "math_block" ||
      (token.children ?? []).some((child) => child.type === "math_inline");
    hasCode ||=
      codeLanguage !== null &&
      codeLanguage !== "" &&
      !isDiagram &&
      codeLanguage !== MATH_LANGUAGE;
  }
  const pieceList = listPieces(tokens).map((piece) => ({
    isHeading: HEADING_START_SET.has(piece[0]?.type ?? ""),
    html: md.renderer.render(piece, md.options, env),
  }));
  return {
    html: pieceList.map(({ html }) => html).join(""),
    pieces: pieceList.map(({ html }) => html),
    headingHtml: pieceList
      .filter(({ isHeading }) => isHeading)
      .map(({ html }) => html)
      .join(""),
    hasCode,
    hasDiagram,
    hasFormula,
    language,
  };
}
