//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The elements that carry the first line of their source. */
const LINE_SELECTOR = "[data-line]";

/** The start of every heading id. */
const ID_PREFIX = "h-";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the elements of the page that carry a line, each with its line,
 *   in the order of the page, where both the lines and the tops run downwards
 *
 * @param root - the root of the page
 * @returns the elements and their lines
 * @example
 * Input: lineMarks(root) on a page of <h1 data-line="1"> and <p data-line="3">
 * Output: [{ element: h1, line: 1 }, { element: p, line: 3 }]
 */
function lineMarks(root: HTMLElement): { element: Element; line: number }[] {
  return [...root.querySelectorAll(LINE_SELECTOR)].map((element) => ({
    element,
    line: Number(element.getAttribute("data-line")),
  }));
}

/**
 * - Gives the place of the last item for which a test holds, by halving,
 *   since the test holds for a first run of the items and then never again
 *
 * @param count - the number of items
 * @param holds - the test for the item at a place
 * @returns the place, or -1 when the test holds for none
 * @example
 * Input: lastWhere(5, (place) => place < 3)
 * Output: 2
 */
function lastWhere(count: number, holds: (place: number) => boolean): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (holds(middle)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low - 1;
}

/**
 * - Decodes the percent signs of an anchor as UTF-8; a sequence that is not
 *   UTF-8 becomes a replacement character instead of failing
 *
 * @param anchor - an anchor as a link wrote it
 * @returns the anchor with its letters
 * @example
 * Input: decodeAnchor("ti%E1%BA%BFng")
 * Output: "tiếng"
 */
function decodeAnchor(anchor: string): string {
  const encoder = new TextEncoder();
  const bytes = anchor
    .split(/(%[0-9a-f]{2})/i)
    .flatMap((part) =>
      /^%[0-9a-f]{2}$/i.test(part)
        ? [Number.parseInt(part.slice(1), 16)]
        : [...encoder.encode(part)],
    );
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

//////////////////////////////////////////////////////////////////////
// SCROLL TO LINE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Shows the part of the page that holds a line of the text at the top of
 *   the screen
 * - A line between the first lines of two blocks lands between them, in
 *   proportion, so Side by side moves smoothly
 * - Line 1 shows the very top of the page
 *
 * @param root - the root of the page
 * @param line - a line of the text, from 1
 * @example
 * Input: scrollToLine(root, 40) with a block at line 30 and the next at line 50
 * Output: the page shows the point halfway between the two blocks at the top
 */
export function scrollToLine(root: HTMLElement, line: number): void {
  // The space above the first block belongs to line 1 too
  if (line <= 1) {
    window.scrollTo(0, 0);
    return;
  }
  const marks = lineMarks(root);
  const place = Math.max(
    0,
    lastWhere(marks.length, (index) => (marks[index]?.line ?? 0) <= line),
  );
  const mark = marks[place];
  if (mark === undefined) {
    return;
  }
  const next = marks
    .slice(place + 1)
    .find((candidate) => candidate.line > mark.line);
  const top = mark.element.getBoundingClientRect().top;
  const nextTop = next?.element.getBoundingClientRect().top ?? top;
  const share =
    next === undefined
      ? 0
      : Math.min(1, Math.max(0, (line - mark.line) / (next.line - mark.line)));
  window.scrollBy(0, top + share * (nextTop - top));
}

//////////////////////////////////////////////////////////////////////
// SCROLL TO HEADING FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Shows a heading at the top of the screen, found by its anchor as written
 *   or with its percent signs decoded
 *
 * @param root - the root of the page
 * @param anchor - the anchor, with no `#`
 * @returns whether the heading exists
 * @example
 * Input: scrollToHeading(root, "ti%E1%BA%BFng-vi%E1%BB%87t")
 * Output: true, and the heading "Tiếng Việt" is at the top
 */
export function scrollToHeading(root: HTMLElement, anchor: string): boolean {
  const heading =
    root.querySelector(`#${CSS.escape(ID_PREFIX + anchor)}`) ??
    root.querySelector(`#${CSS.escape(ID_PREFIX + decodeAnchor(anchor))}`);
  heading?.scrollIntoView({ block: "start" });
  return heading !== null;
}

//////////////////////////////////////////////////////////////////////
// READ TOP LINE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the line of the text at the top of the screen: the line of the
 *   last block that starts above it, plus its share of the way to the next
 *
 * @param root - the root of the page
 * @returns the line, from 1, or null on an empty page
 * @example
 * Input: readTopLine(root) with a block of lines 10 to 20 cut halfway by the top of the screen
 * Output: 15
 */
export function readTopLine(root: HTMLElement): number | null {
  const marks = lineMarks(root);
  if (marks.length === 0) {
    return null;
  }
  const place = lastWhere(
    marks.length,
    (index) => (marks[index]?.element.getBoundingClientRect().top ?? 0) <= 1,
  );
  const mark = marks[Math.max(0, place)];
  const next = marks
    .slice(Math.max(0, place) + 1)
    .find((candidate) => candidate.line > (mark?.line ?? 0));
  let line = mark?.line ?? 1;
  if (place >= 0 && mark !== undefined && next !== undefined) {
    const top = mark.element.getBoundingClientRect().top;
    const nextTop = next.element.getBoundingClientRect().top;
    const share = nextTop > top ? Math.min(1, -top / (nextTop - top)) : 0;
    line = mark.line + Math.floor(share * (next.line - mark.line));
  }
  return Math.max(1, line);
}
