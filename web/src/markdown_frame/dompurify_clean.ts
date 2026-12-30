//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import DOMPurify, { type Config } from "dompurify";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** What Markdown writes, and the raw HTML that documents use for layout. */
const PAGE_TAG_LIST = [
  "a",
  "abbr",
  "b",
  "blockquote",
  "br",
  "caption",
  "code",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
];

/** Layout and meaning only: no event, `style`, `srcset`, `target`, or form attribute. */
const PAGE_ATTRIBUTE_LIST = [
  "align",
  "alt",
  "checked",
  "class",
  "colspan",
  "data-diagram",
  "data-formula",
  "data-lang",
  "data-line",
  "disabled",
  "height",
  "href",
  "id",
  "lang",
  "open",
  "reversed",
  "rowspan",
  "src",
  "start",
  "title",
  "type",
  "width",
];

/** The class names that the renderer writes; a file cannot borrow any other. */
const PAGE_CLASS_SET = new Set([
  "align-center",
  "align-left",
  "align-right",
  "code-box",
  "code-lang",
  "diagram",
  "formula",
  "formula-box",
  "table-box",
  "task",
  "task-list",
  "title-band",
]);

/** The headings, the only elements that keep an id. */
const HEADING_TAG_SET = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);

/** The start of every id the renderer writes. */
const ID_PREFIX = "h-";

/**
 * - `http:`, `https:`, `mailto:`, or no scheme at all, such as `#part` or
 *   `notes/a.md`; every other address is removed from a link
 * - DOMPurify lets a `data:` picture through on `img` apart from this pattern
 */
const LINK_PATTERN =
  /^(?:(?:https?|mailto):|[^a-z]|[a-z0-9+.-]+(?:[^a-z0-9+.\-:]|$))/i;

/** The settings of the page cleaning. */
const PAGE_CONFIG = {
  ALLOWED_TAGS: PAGE_TAG_LIST,
  ALLOWED_ATTR: PAGE_ATTRIBUTE_LIST,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP: LINK_PATTERN,
  RETURN_DOM_FRAGMENT: true,
} as const satisfies Config;

/** The settings of a diagram: SVG, its `<style>`, and the HTML of a label. */
const DIAGRAM_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ADD_TAGS: ["foreignObject", "style"],
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP: LINK_PATTERN,
  RETURN_DOM_FRAGMENT: true,
} as const satisfies Config;

/** The settings of a formula: HTML, MathML, and the SVG of a root sign or a long arrow, with the sizes KaTeX writes as styles. */
const FORMULA_CONFIG = {
  USE_PROFILES: { html: true, mathMl: true, svg: true },
  ADD_TAGS: ["semantics", "annotation"],
  FORBID_TAGS: ["a", "img", "form", "input", "style"],
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP: LINK_PATTERN,
  RETURN_DOM_FRAGMENT: true,
} as const satisfies Config;

/** The settings of colored code: spans with a class, around text. */
const CODE_CONFIG = {
  ALLOWED_TAGS: ["span"],
  ALLOWED_ATTR: ["class"],
  RETURN_DOM_FRAGMENT: true,
} as const satisfies Config;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** One DOMPurify instance for each kind of cleaning, so their hooks never mix. */
const purifierOf = {
  page: null as ReturnType<typeof DOMPurify> | null,
  diagram: null as ReturnType<typeof DOMPurify> | null,
  formula: null as ReturnType<typeof DOMPurify> | null,
  code: null as ReturnType<typeof DOMPurify> | null,
};

/**
 * - Gives a fragment with nothing in it, for a text DOMPurify cannot parse
 *
 * @param fragment - the result of DOMPurify, or null
 * @returns the fragment, or an empty one
 * @example
 * Input: fragmentOrEmpty(null)
 * Output: an empty DocumentFragment
 */
function fragmentOrEmpty(fragment: DocumentFragment | null): DocumentFragment {
  return fragment ?? document.createDocumentFragment();
}

//////////////////////////////////////////////////////////////////////
// CLEAN PAGE HTML FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Checks one element after DOMPurify kept its attributes:
 *   - A `class` keeps only the names the renderer writes
 *   - An `id` stays only on a heading, and only when it starts with `h-`
 *   - A picture's `src` moves to `data-src`, so no picture loads before
 *     `page_images.ts` decides about it
 *   - An `input` stays only as a checkbox that is turned off
 *   - A `data-line` stays only as a whole number, which the scrolling reads
 *
 * @param node - an element DOMPurify kept
 * @example
 * Input: <img src="https://evil.test/a.png" class="code-box x">
 * Output: <img data-src="https://evil.test/a.png" class="code-box">
 */
function cphCheckElement(node: Element): void {
  const classList = (node.getAttribute("class") ?? "")
    .split(/\s+/)
    .filter((name) => PAGE_CLASS_SET.has(name));
  if (classList.length === 0) {
    node.removeAttribute("class");
  } else {
    node.setAttribute("class", classList.join(" "));
  }
  const id = node.getAttribute("id");
  if (
    id !== null &&
    (!HEADING_TAG_SET.has(node.tagName) || !id.startsWith(ID_PREFIX))
  ) {
    node.removeAttribute("id");
  }
  if (!/^\d{1,9}$/.test(node.getAttribute("data-line") ?? "0")) {
    node.removeAttribute("data-line");
  }
  const source = node.getAttribute("src");
  if (node.tagName === "IMG" && source !== null) {
    node.setAttribute("data-src", source);
  }
  node.removeAttribute("src");
  if (node.tagName === "INPUT") {
    node.setAttribute("type", "checkbox");
    node.setAttribute("disabled", "");
  }
}

/**
 * - Puts each table that has no box of the renderer into one, so a table
 *   written as raw HTML lines up and scrolls as every other; a table inside
 *   another stays as it is
 *
 * @param fragment - the clean fragment, which this changes
 * @example
 * Input: <table><tr><td>1</td></tr></table>
 * Output: <div class="table-box"> around the table
 */
function cphBoxTables(fragment: DocumentFragment): void {
  for (const table of fragment.querySelectorAll("table")) {
    if (table.closest(".table-box") === null) {
      const box = document.createElement("div");
      box.className = "table-box";
      table.replaceWith(box);
      box.append(table);
    }
  }
}

/**
 * - Cleans the page HTML of a text into a fragment of this document, with
 *   the fixed lists of tags and attributes
 * - No script, style, link, meta, base, frame, form, SVG, or event attribute
 *   passes, and no picture starts to load
 *
 * @param html - the page HTML from `renderMarkdown`, which holds the file's raw HTML
 * @returns the clean fragment
 * @example
 * Input: cleanPageHtml('<p onclick="x()">Hi<script>alert(1)</script></p>')
 * Output: a fragment holding <p>Hi</p>
 */
export function cleanPageHtml(html: string): DocumentFragment {
  if (purifierOf.page === null) {
    const purifier = DOMPurify(window);
    purifier.addHook("afterSanitizeAttributes", cphCheckElement);
    purifierOf.page = purifier;
  }
  const fragment = fragmentOrEmpty(purifierOf.page.sanitize(html, PAGE_CONFIG));
  cphBoxTables(fragment);
  return fragment;
}

//////////////////////////////////////////////////////////////////////
// CLEAN DIAGRAM SVG FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Cleans the drawing of a diagram, which Mermaid made in its strict mode,
 *   once more with DOMPurify's SVG lists, so a bug in Mermaid is not enough
 *   for a script to run
 *
 * @param svg - the SVG text that Mermaid returned
 * @returns the clean fragment, holding the `svg` element
 * @example
 * Input: cleanDiagramSvg('<svg onload="x()"><g><text>A</text></g></svg>')
 * Output: a fragment holding <svg><g><text>A</text></g></svg>
 */
export function cleanDiagramSvg(svg: string): DocumentFragment {
  purifierOf.diagram ??= DOMPurify(window);
  return fragmentOrEmpty(purifierOf.diagram.sanitize(svg, DIAGRAM_CONFIG));
}

//////////////////////////////////////////////////////////////////////
// CLEAN FORMULA HTML FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Cleans the drawing of a formula, which KaTeX made with `trust` off, with
 *   DOMPurify's HTML and MathML lists; the `style` attribute stays, since
 *   KaTeX writes the sizes of a formula with it
 *
 * @param html - the HTML text that KaTeX returned
 * @returns the clean fragment
 * @example
 * Input: cleanFormulaHtml('<span class="katex"><img src=x onerror="y()"></span>')
 * Output: a fragment holding <span class="katex"></span>
 */
export function cleanFormulaHtml(html: string): DocumentFragment {
  purifierOf.formula ??= DOMPurify(window);
  return fragmentOrEmpty(purifierOf.formula.sanitize(html, FORMULA_CONFIG));
}

//////////////////////////////////////////////////////////////////////
// CLEAN CODE HTML FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Cleans the colored code that highlight.js wrote: only `span` elements
 *   with a class pass, around the text
 *
 * @param html - the HTML text of one code block
 * @returns the clean fragment
 * @example
 * Input: cleanCodeHtml('<span class="hljs-keyword">fn</span> main')
 * Output: a fragment holding the same span and text
 */
export function cleanCodeHtml(html: string): DocumentFragment {
  purifierOf.code ??= DOMPurify(window);
  return fragmentOrEmpty(purifierOf.code.sanitize(html, CODE_CONFIG));
}
