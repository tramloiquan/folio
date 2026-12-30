//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { NotebookAttachment } from "../frame_link";
import {
  cleanPageHtml,
  colorCode,
  drawFormulas,
  type FormulaMemory,
  type ImageShelf,
  type PageLanguage,
  renderMarkdown,
} from "../markdown_frame";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How markdown-it and raw HTML write the address of an attached picture; no text of a page holds a bare quote mark. */
const ATTACHMENT_SOURCE_PATTERN = /(\ssrc=["'])attachment:/gi;

/** Half of a two-part character with no other half, which no address can hold. */
export const LONE_HALF_PATTERN = /\p{Surrogate}/gu;

/** The same address as an anchor, which passes the cleaning and never loads. */
const PARKED_PREFIX = "#attachment:";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What every drawing of a block shares: the pictures, the formulas, and whether the drawing is still wanted. */
export interface DrawTools {
  /** The picture shelf of the frame, from web/markdown_frame. */
  readonly shelf: ImageShelf;
  /** The formula drawings of the frame, from web/markdown_frame. */
  readonly formulas: FormulaMemory;
  /** False once a newer content of the block came, so late work stops. */
  readonly isCurrent: () => boolean;
}

//////////////////////////////////////////////////////////////////////
// MAKE PAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the element that gives its content the look of a cell of the dark
 *   Markdown page
 *
 * @param content - the cleaned content
 * @param language - the language of a Markdown text, which its justified lines need; left out for the HTML of an output
 * @returns the element, not yet on the page
 * @example
 * Input: makePage(cleanPageHtml("<p>Hi</p>"), "en")
 * Output: <div class="folio-page" data-page="dark" data-layout="cell" lang="en"><p>Hi</p></div>
 */
export function makePage(
  content: DocumentFragment,
  language?: PageLanguage,
): HTMLElement {
  const page = document.createElement("div");
  page.className = "folio-page";
  page.setAttribute("data-page", "dark");
  page.setAttribute("data-layout", "cell");
  if (language !== undefined) {
    page.lang = language;
  }
  page.append(content);
  return page;
}

//////////////////////////////////////////////////////////////////////
// DRAW MARKDOWN BLOCK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives each `attachment:` picture of a drawing the data address of its
 *   attachment; one with no attachment keeps its name, and the shelf draws
 *   the box of a missing picture
 *
 * @param root - the cleaned drawing, whose pictures wait in `data-src`
 * @param attachments - the pictures of the cell
 * @example
 * Input: an <img data-src="#attachment:map.png">, and the attachment map.png
 * Output: <img data-src="data:image/png;base64,iVBORw0KGgo=">
 */
function dmbPlaceAttachments(
  root: HTMLElement,
  attachments: readonly NotebookAttachment[],
): void {
  for (const image of root.querySelectorAll("img[data-src]")) {
    const source = image.getAttribute("data-src") ?? "";
    if (source.startsWith(PARKED_PREFIX)) {
      const name = source.slice(PARKED_PREFIX.length);
      const found = attachments.find(
        (attachment) =>
          attachment.name === name ||
          encodeURI(attachment.name.replace(LONE_HALF_PATTERN, "\uFFFD")) ===
            name,
      );
      if (found !== undefined) {
        image.setAttribute(
          "data-src",
          `data:${found.mediaType};base64,${found.data.replace(/\s+/g, "")}`,
        );
      }
    }
  }
}

/**
 * - Draws a Markdown text as a cell of the dark page, with its pictures, code
 *   colors, and formulas
 * - The text stands at once, and what loads later is drawn into it
 *
 * @param host - an element on the page, which gets the drawing
 * @param text - the Markdown text
 * @param attachments - the pictures of the cell
 * @param tools - the pictures and formulas of the frame
 * @returns once the code and the formulas are drawn
 * @example
 * Input: await drawMarkdownBlock(host, "# Prices", [], tools)
 * Output: the host holds a heading 1 "Prices" with no title band
 */
export async function drawMarkdownBlock(
  host: HTMLElement,
  text: string,
  attachments: readonly NotebookAttachment[],
  tools: Readonly<DrawTools>,
): Promise<void> {
  const rendered = renderMarkdown(text, { isCell: true });
  const page = makePage(
    cleanPageHtml(
      rendered.html.replace(ATTACHMENT_SOURCE_PATTERN, `$1${PARKED_PREFIX}`),
    ),
    rendered.language,
  );
  dmbPlaceAttachments(page, attachments);
  host.append(page);
  tools.shelf.place(page);
  await Promise.all([
    rendered.hasCode ? colorCode(page) : Promise.resolve(),
    rendered.hasFormula
      ? drawFormulas(
          page,
          // A place counts within one cell, so a broken formula never shows the drawing of another cell
          { bySource: tools.formulas.bySource, byPlace: new Map() },
          (change) => {
            if (tools.isCurrent()) {
              change();
            }
          },
        )
      : Promise.resolve(),
  ]);
}
