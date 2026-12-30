//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { formulaStyleText } from "./katex_formulas";
import { addPrintDiagrams, type DiagramMemory } from "./mermaid_diagrams";
import { buildFontRules } from "./page_fonts";
import type { ImageShelf } from "./page_images";
import { PAGE_STYLE_TEXT } from "./page_style";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The start of every heading id. */
const ID_PREFIX = "h-";

/** The addresses a link of the copy may have; any other would open a file of this computer. */
const COPY_LINK_PATTERN = /^(?:#|https?:|mailto:)/i;

/** Attributes that only the frame needs, which the copy leaves out. */
const FRAME_ONLY_ATTRIBUTE_LIST = ["data-source", "data-src"];

/** The sentence of a picture that had not arrived when the copy was made. */
const WAITING_REASON = "This picture was still loading.";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the copy needs from the frame beside the page itself. */
export interface PageBodyOptions {
  /** The pictures of the frame. */
  readonly shelf: ImageShelf;
  /** The light drawings of a dark page, which its print shows; null on the light page. */
  readonly printMemory: DiagramMemory | null;
  /** The contents of the page for the copy, from `page_contents.ts`; empty when the page has none. */
  readonly contentsHtml: string;
}

//////////////////////////////////////////////////////////////////////
// BUILD PAGE BODY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a copy of the page that needs nothing from the frame:
 *   - A picture's `blob:` address becomes a `data:` address, and a picture
 *     still waiting becomes a box that says so
 *   - Every find mark is removed
 *   - A link to a heading points at its `h-` id, so it works with no script
 *   - A link to a file loses its address, which would lead the browser out of the copy
 *   - Each diagram of a dark page also holds its light drawing for print
 * - The copy keeps the `data-page` of the page, so it shows the chosen mode
 *
 * @param root - the root of the page
 * @param options - the pictures of the frame, and the light drawings of a dark page
 * @returns the copy, which is in no document
 * @example
 * Input: await bpbCopyPage(root, { shelf, printMemory: null }) on a page with <img src="blob:..."> and <a href="#usage">
 * Output: a copy with <img src="data:image/png;base64,..."> and <a href="#h-usage">
 */
async function bpbCopyPage(
  root: HTMLElement,
  options: Readonly<PageBodyOptions>,
): Promise<HTMLElement> {
  const { shelf, printMemory } = options;
  const copy = root.cloneNode(true);
  if (!(copy instanceof HTMLElement)) {
    throw new TypeError("the copy of the page is not an element");
  }
  for (const mark of copy.querySelectorAll("mark.find-match")) {
    mark.replaceWith(...mark.childNodes);
  }
  copy.normalize();
  for (const link of copy.querySelectorAll("a[href^='#']")) {
    const anchor = link.getAttribute("href")?.slice(1) ?? "";
    link.setAttribute("href", `#${ID_PREFIX}${anchor}`);
  }
  for (const link of copy.querySelectorAll("a[href]")) {
    if (!COPY_LINK_PATTERN.test(link.getAttribute("href") ?? "")) {
      link.removeAttribute("href");
    }
  }
  if (printMemory !== null) {
    await addPrintDiagrams(copy, printMemory);
  }
  for (const name of FRAME_ONLY_ATTRIBUTE_LIST) {
    for (const element of copy.querySelectorAll(`[${name}]`)) {
      element.removeAttribute(name);
    }
  }
  const imageList = [...copy.querySelectorAll("img")];
  const addressList = await Promise.all(
    imageList.map((image) => shelf.dataAddressOf(image)),
  );
  for (const [index, image] of imageList.entries()) {
    const address = addressList[index] ?? null;
    if (address === null) {
      const box = document.createElement("span");
      box.className = "image-box";
      const alt = document.createElement("span");
      alt.className = "image-box-alt";
      alt.textContent = image.getAttribute("alt") ?? "Picture";
      const reason = document.createElement("span");
      reason.className = "image-box-reason";
      reason.textContent = WAITING_REASON;
      box.append(alt, reason);
      image.replaceWith(box);
    } else {
      image.setAttribute("src", address);
    }
  }
  return copy;
}

/**
 * - Gives the body of the browser copy: one `<style>` with the rules of the
 *   page, KaTeX's rules when a formula was drawn, and the faces the page used
 *   as `data:` addresses, then the copy of the page
 * - The body holds no script; its diagrams are SVG and its code is colored,
 *   so it looks the same in a browser that runs no script
 * - The contents follow the page: a column that the page rules set beside it
 *   when there is room, and a fold that a click opens with no script
 *
 * @param root - the root of the page
 * @param options - the pictures of the frame, the light drawings of a dark page, and the contents
 * @returns the body, which `core/browser_copies` puts under its head
 * @example
 * Input: await buildPageBody(root, { shelf, printMemory: null, contentsHtml: "" })
 * Output: '<style>@layer reset, tokens, base;...@font-face{...}</style><main class="folio-page" data-page="light">...</main>'
 */
export async function buildPageBody(
  root: HTMLElement,
  options: Readonly<PageBodyOptions>,
): Promise<string> {
  const [copy, fontRules] = await Promise.all([
    bpbCopyPage(root, options),
    buildFontRules(),
  ]);
  const style = document.createElement("style");
  // The chosen font of the settings, after the page rules so that it wins
  const chosen = document.documentElement.style.cssText.replaceAll(
    "<",
    "\\3C ",
  );
  const choice = chosen === "" ? "" : `\nhtml:root{${chosen}}`;
  style.textContent = `${PAGE_STYLE_TEXT}\n${formulaStyleText()}\n${fontRules}${choice}`;
  const contents =
    options.contentsHtml === "" ? "" : `\n${options.contentsHtml}`;
  return `${style.outerHTML}\n${copy.outerHTML}${contents}`;
}
