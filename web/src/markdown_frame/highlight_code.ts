//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CodeRun, CodeTone } from "../code_colors";
import { logger as rootLogger } from "../sysconf";

import { cleanCodeHtml } from "./dompurify_clean";

const logger = rootLogger.bind({ src: "src/markdown_frame/highlight_code.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A longer block stays plain, so coloring cannot freeze the page. */
const MAX_COLOR_CHARS = 200_000;

/** The fence names that take highlight.js, since CodeMirror has no GraphQL parser. */
const GRAPHQL_NAMES: ReadonlySet<string> = new Set(["graphql", "gql"]);

/** Each class highlight.js gives GraphQL, with the tone of its part. */
const GRAPHQL_TONE_MAP: Readonly<Record<string, CodeTone>> = {
  "hljs-keyword": "keyword",
  "hljs-type": "type",
  "hljs-string": "text",
  "hljs-comment": "comment",
  "hljs-number": "number",
  "hljs-literal": "keyword",
  "hljs-variable": "variable",
  "hljs-params": "variable",
  "hljs-meta": "function",
};

//////////////////////////////////////////////////////////////////////
// COLOR CODE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** The code colors of `web/code_colors`, once they have loaded. */
let colorsLoad: Promise<typeof import("../code_colors")> | null = null;

/**
 * - Loads the code colors once, when the first block of a page needs them
 *
 * @returns the module `web/code_colors`
 * @example
 * Input: await ccLoadColors() twice
 * Output: the same module, loaded one time
 */
function ccLoadColors(): Promise<typeof import("../code_colors")> {
  colorsLoad ??= import("../code_colors");
  return colorsLoad;
}

/**
 * - Writes the runs of a code box as spans of their classes, made with
 *   `createElement` and `textContent`, so no text of the block is read as markup
 *
 * @param code - the code box
 * @param text - its text
 * @param runs - the runs, which cover the text in order
 * @example
 * Input: ccWriteRuns(code, "import os", runs of colorText)
 * Output: <span class="cp-module-word ct-control">import</span> <span class="cp-module ct-type">os</span>
 */
function ccWriteRuns(
  code: HTMLElement,
  text: string,
  runs: readonly CodeRun[],
): void {
  const fragment = document.createDocumentFragment();
  for (const run of runs) {
    const piece = text.slice(run.from, run.to);
    if (run.className === "") {
      fragment.append(piece);
    } else {
      const span = document.createElement("span");
      span.className = run.className;
      span.textContent = piece;
      fragment.append(span);
    }
  }
  code.replaceChildren(fragment);
}

/**
 * - Colors a GraphQL box with highlight.js, cleans what it wrote, and gives
 *   each span the class of a tone, so it draws as every other block
 *
 * @param code - the code box
 * @param text - its text
 * @returns once the box is colored
 * @example
 * Input: await ccColorGraphql(code, "query { order }")
 * Output: <span class="ct-keyword">query</span> { order }
 */
async function ccColorGraphql(code: HTMLElement, text: string): Promise<void> {
  const colors = await ccLoadColors();
  const hljs = (await import("highlight.js/lib/core")).default;
  if (hljs.getLanguage("graphql") === undefined) {
    hljs.registerLanguage(
      "graphql",
      (await import("highlight.js/lib/languages/graphql")).default,
    );
  }
  const result = hljs.highlight(text, {
    language: "graphql",
    ignoreIllegals: true,
  });
  code.replaceChildren(cleanCodeHtml(result.value));
  for (const span of code.querySelectorAll<HTMLElement>("span")) {
    const tone = [...span.classList]
      .map((name) => GRAPHQL_TONE_MAP[name])
      .find((name) => name !== undefined);
    span.className = tone === undefined ? "" : colors.toneClass(tone);
  }
}

/**
 * - Colors each code box of the page that is not colored yet, with the
 *   parsers and the rules of the editor from `web/code_colors`, so each part
 *   looks as it does in the editor; `markdown_page.css` draws each class in
 *   the shades of the dark or the light page
 * - A GraphQL box takes highlight.js; a language Folio does not know, and a
 *   block over `MAX_COLOR_CHARS`, stay plain
 *
 * @param root - the root of the page
 * @returns once every new block is colored
 * @example
 * Input: await colorCode(root) on a page with <code data-lang="rust">fn main() {}</code>
 * Output: <code data-lang="rust" data-colored=""><span class="cp-keyword ct-keyword">fn</span> <span class="cp-definition ct-function">main</span>...</code>
 */
export async function colorCode(root: ParentNode): Promise<void> {
  const codeList = [
    ...root.querySelectorAll<HTMLElement>(
      "code[data-lang]:not([data-colored])",
    ),
  ];
  for (const code of codeList) {
    code.setAttribute("data-colored", "");
  }
  let coloredCount = 0;
  for (const code of codeList) {
    const text = code.textContent;
    const name = (code.getAttribute("data-lang") ?? "").toLowerCase();
    if (text.length > MAX_COLOR_CHARS) {
      continue;
    }
    if (GRAPHQL_NAMES.has(name)) {
      await ccColorGraphql(code, text);
      coloredCount += 1;
    } else {
      const runs = await (await ccLoadColors()).colorText(name, text);
      if (runs !== null && code.isConnected) {
        ccWriteRuns(code, text, runs);
        coloredCount += 1;
      }
    }
  }
  if (codeList.length > 0) {
    logger.info("code_colored", { count: codeList.length, coloredCount });
  }
}
