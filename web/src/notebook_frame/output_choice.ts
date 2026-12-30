//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { NotebookDataItem } from "../frame_link";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The kinds Folio draws, in the order in which Jupyter prefers them. */
const DRAWN_KIND_ORDER = [
  "text/html",
  "text/markdown",
  "text/latex",
  "image/svg+xml",
  "image/png",
  "image/jpeg",
  "text/plain",
] as const;

/** The picture that stands in for an output that needs a script. */
const SCRIPT_PICTURE_ORDER = ["image/png", "image/jpeg"] as const;

/** The kinds that Jupyter draws through a script. */
const SCRIPT_KIND_PATTERN =
  /^(?:application|text)\/(?:x-)?javascript$|^application\/vnd\.(?:jupyter\.widget|plotly|bokehjs|holoviews|vega|vegalite)[.-]/i;

/** HTML that holds a `script` element was made for its script. */
const SCRIPT_TAG_PATTERN = /<script[\s>/]/i;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What shows for an output of data: one of its kinds, or a line that says why none does. */
export type DataChoice =
  | { readonly status: "draw"; readonly item: NotebookDataItem }
  | { readonly status: "needs_script"; readonly mediaType: string }
  | { readonly status: "not_drawn"; readonly mediaType: string };

//////////////////////////////////////////////////////////////////////
// CHOOSE DATA KIND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the first kind of an output that needs a script, or null
 *
 * @param items - the kinds of the output
 * @returns its media type
 * @example
 * Input: cdkScriptKindOf([{ mediaType: "text/html", value: "<script>x()</script>" }])
 * Output: "text/html"
 */
function cdkScriptKindOf(items: readonly NotebookDataItem[]): string | null {
  const found = items.find(
    (item) =>
      SCRIPT_KIND_PATTERN.test(item.mediaType) ||
      (item.mediaType === "text/html" && SCRIPT_TAG_PATTERN.test(item.value)),
  );
  return found?.mediaType ?? null;
}

/**
 * - Gives the item whose kind stands earliest in an order, or null
 *
 * @param items - the kinds of the output
 * @param order - the kinds, the best first
 * @returns the item
 * @example
 * Input: cdkFirstOf([plain, html], ["text/html", "text/plain"])
 * Output: html
 */
function cdkFirstOf(
  items: readonly NotebookDataItem[],
  order: readonly string[],
): NotebookDataItem | null {
  const kind = order.find((name) =>
    items.some((item) => item.mediaType === name),
  );
  return items.find((item) => item.mediaType === kind) ?? null;
}

/**
 * - Chooses what shows for an output that holds several kinds:
 *   1. When a kind needs a script, its picture, or the line that says so
 *   2. The first kind that Folio draws, in Jupyter's order
 *   3. The line that says that Folio does not draw the kind
 *
 * @param items - the kinds of the output, at least one
 * @returns the kind to draw, or the line to show
 * @example
 * Input: chooseDataKind([{ mediaType: "application/vnd.plotly.v1+json", value: "" }, png])
 * Output: { status: "draw", item: png }
 */
export function chooseDataKind(items: readonly NotebookDataItem[]): DataChoice {
  const scriptKind = cdkScriptKindOf(items);
  const item = cdkFirstOf(
    items,
    scriptKind === null ? DRAWN_KIND_ORDER : SCRIPT_PICTURE_ORDER,
  );
  let choice: DataChoice;
  if (item !== null) {
    choice = { status: "draw", item };
  } else if (scriptKind !== null) {
    choice = { status: "needs_script", mediaType: scriptKind };
  } else {
    choice = { status: "not_drawn", mediaType: items[0]?.mediaType ?? "" };
  }
  return choice;
}
