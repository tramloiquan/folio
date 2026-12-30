//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { KatexOptions } from "katex";

import { logger as rootLogger } from "../sysconf";

import { cleanFormulaHtml } from "./dompurify_clean";
import { addFormulaFonts } from "./page_fonts";

const logger = rootLogger.bind({ src: "src/markdown_frame/katex_formulas.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Formulas past this count show their source. */
const MAX_FORMULA_COUNT = 2_000;

/** A longer formula shows its source. */
const MAX_FORMULA_CHARS = 5_000;

/** No command that reaches outside, no endless macro, and an error the module can read. */
const KATEX_OPTIONS = {
  trust: false,
  strict: "ignore",
  maxSize: 20,
  maxExpand: 500,
  throwOnError: false,
  output: "htmlAndMathml",
} as const satisfies KatexOptions;

/** The typeface rules of KaTeX's stylesheet, which `page_fonts.ts` replaces. */
const FONT_FACE_PATTERN = /@font-face\s*\{[^}]*\}/g;

/** The holders of formulas on a page. */
const HOLDER_SELECTOR = "[data-formula]";

/** The drawn line of a formula on its own line, which holds the formula and its number. */
const DISPLAY_LINE_SELECTOR = ".katex-display > .katex > .katex-html";

/** The number of a formula, from `\tag` or an environment such as `align`. */
const TAG_CLASS = "katex-tag";

/** The part of a drawn line that is the formula itself, beside its number. */
const BODY_CLASS = "formula-body";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The drawings of the formulas of a page, which a new text reuses. */
export interface FormulaMemory {
  readonly bySource: Map<string, string>;
  readonly byPlace: Map<number, string>;
}

/** The part of KaTeX this module calls. */
interface KatexApi {
  renderToString(tex: string, options: KatexOptions): string;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** KaTeX's stylesheet with no typeface rules, once it has loaded. */
let styleText = "";

/** KaTeX, once it has loaded. */
let katexLoad: Promise<KatexApi> | null = null;

/**
 * - Writes the line under a drawing that names the problem, as plain text
 *
 * @param text - the problem, in KaTeX's or Mermaid's words
 * @param kind - "formula" or "diagram"
 * @returns the line
 * @example
 * Input: problemLine("Undefined control sequence: \\frak", "formula")
 * Output: <p class="draw-problem" role="note">This formula has a problem: Undefined control sequence: \frak</p>
 */
export function problemLine(
  text: string,
  kind: "formula" | "diagram",
): HTMLElement {
  const line = document.createElement("p");
  line.className = "draw-problem";
  line.setAttribute("role", "note");
  line.textContent = `This ${kind} has a problem: ${text}`;
  return line;
}

//////////////////////////////////////////////////////////////////////
// DRAW FORMULAS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Loads KaTeX and its stylesheet, once; the stylesheet goes into the page
 *   without its typeface rules, and `page_fonts.ts` adds the faces instead
 *
 * @returns KaTeX
 * @example
 * Input: await dfLoad()
 * Output: the KaTeX module, and one more <style> in the head
 */
function dfLoad(): Promise<KatexApi> {
  katexLoad ??= Promise.all([
    import("katex"),
    import("katex/dist/katex.min.css?raw"),
  ]).then(([katexModule, cssModule]) => {
    styleText = cssModule.default.replace(FONT_FACE_PATTERN, "");
    const style = document.createElement("style");
    style.textContent = styleText;
    document.head.append(style);
    addFormulaFonts();
    logger.info("katex_loaded", {});
    return katexModule.default;
  });
  return katexLoad;
}

/**
 * - Gathers every part of a drawn line but its number into one
 *   `formula-body`, so the page lays the formula and its number side by side
 *   in two columns that never overlap, as `markdown_page.css` sets out
 *
 * @param holder - the holder, with its drawing in it
 * @example
 * Input: dfSeatTag(holder) with <span class="katex-html"><span class="katex-base">x</span><span class="katex-tag">(1)</span></span>
 * Output: <span class="katex-html"><span class="formula-body"><span class="katex-base">x</span></span><span class="katex-tag">(1)</span></span>
 */
function dfSeatTag(holder: HTMLElement): void {
  const line = holder.querySelector(DISPLAY_LINE_SELECTOR);
  // No line, or a line whose parts are gathered already
  if (line?.querySelector(`:scope > .${BODY_CLASS}`) !== null) {
    return;
  }
  const body = document.createElement("span");
  body.className = BODY_CLASS;
  body.append(
    ...[...line.childNodes].filter(
      (node) =>
        !(node instanceof Element && node.classList.contains(TAG_CLASS)),
    ),
  );
  line.prepend(body);
}

/**
 * - Draws one formula: from the memory when its source was drawn before,
 *   or with KaTeX
 * - A formula that fails keeps the last good drawing of its place, or shows
 *   its source; a formula on its own line gets a line that names the problem,
 *   and one inside a line takes the problem as its title
 *
 * @param holder - the holder, whose text is the TeX source
 * @param place - its place among the formulas of the page, from 0
 * @param katex - KaTeX
 * @param memory - the drawings of this page
 * @example
 * Input: dfDrawOne(<span data-formula="inline">x^2</span>, 0, katex, memory)
 * Output: the holder holds the KaTeX drawing of x², and memory.byPlace has it at 0
 */
function dfDrawOne(
  holder: HTMLElement,
  place: number,
  katex: KatexApi,
  memory: FormulaMemory,
): void {
  const source = holder.textContent;
  const isDisplay = holder.getAttribute("data-formula") === "block";
  const key = `${isDisplay ? "block" : "inline"}:${source}`;
  let html = memory.bySource.get(key) ?? null;
  let problem: string | null = null;
  // The cleaned drawing of this call, so a new formula is not cleaned a second time
  let fresh: DocumentFragment | null = null;
  if (html === null && place >= MAX_FORMULA_COUNT) {
    problem = "the page has more than 2,000 formulas, so it is not drawn.";
  } else if (html === null && source.length > MAX_FORMULA_CHARS) {
    problem = "it is longer than 5,000 characters, so it is not drawn.";
  } else if (html === null) {
    const drawn = katex.renderToString(source, {
      ...KATEX_OPTIONS,
      displayMode: isDisplay,
    });
    fresh = cleanFormulaHtml(drawn);
    const error = fresh.querySelector(".katex-error");
    problem =
      error === null
        ? null
        : (error.getAttribute("title") ?? "it cannot be read.");
    html = error === null ? drawn : null;
    if (html !== null) {
      memory.bySource.set(key, html);
    }
  }
  const shown = html ?? memory.byPlace.get(place) ?? null;
  if (html !== null) {
    memory.byPlace.set(place, html);
  }
  holder.setAttribute("data-drawn", problem === null ? "" : "broken");
  if (shown === null) {
    const code = document.createElement("code");
    code.className = "formula-source";
    code.textContent = isDisplay ? source : `$${source}$`;
    holder.replaceChildren(code);
  } else {
    holder.replaceChildren(
      problem === null && fresh !== null ? fresh : cleanFormulaHtml(shown),
    );
    dfSeatTag(holder);
  }
  if (problem !== null && isDisplay) {
    holder.append(problemLine(problem, "formula"));
  } else if (problem !== null) {
    holder.title = `This formula has a problem: ${problem}`;
  }
}

/**
 * - Draws each formula holder of the page that is not drawn yet, loading
 *   KaTeX the first time a page has one
 * - The place of a formula counts every holder of the page, so a formula
 *   that breaks while the operator types keeps its last good drawing
 *
 * @param root - the root of the page
 * @param memory - the drawings of this page
 * @param keep - runs a change of the page and keeps the screen in place
 * @returns once every new formula is drawn
 * @example
 * Input: await drawFormulas(root, memory, keep) on a page with $E = mc^2$
 * Output: the holder holds the drawing, with its MathML for a screen reader
 */
export async function drawFormulas(
  root: ParentNode,
  memory: FormulaMemory,
  keep: (change: () => void) => void,
): Promise<void> {
  const holderList = [...root.querySelectorAll<HTMLElement>(HOLDER_SELECTOR)];
  const isWaiting = holderList.some(
    (holder) => !holder.hasAttribute("data-drawn"),
  );
  if (!isWaiting) {
    return;
  }
  const katex = await dfLoad();
  keep(() => {
    for (const [place, holder] of holderList.entries()) {
      if (holder.isConnected && !holder.hasAttribute("data-drawn")) {
        dfDrawOne(holder, place, katex, memory);
      }
    }
  });
}

//////////////////////////////////////////////////////////////////////
// CREATE FORMULA MEMORY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the empty memory of a page's formulas
 *
 * @returns the memory
 * @example
 * Input: createFormulaMemory()
 * Output: { bySource: Map(0), byPlace: Map(0) }
 */
export function createFormulaMemory(): FormulaMemory {
  return { bySource: new Map(), byPlace: new Map() };
}

//////////////////////////////////////////////////////////////////////
// FORMULA STYLE TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives KaTeX's stylesheet with no typeface rules, for the browser copy,
 *   or an empty text when no formula has loaded KaTeX
 *
 * @returns the rules
 * @example
 * Input: formulaStyleText() after a formula was drawn
 * Output: ".katex{font:normal 1.21em KaTeX_Main,Times New Roman,serif;..."
 */
export function formulaStyleText(): string {
  return styleText;
}
