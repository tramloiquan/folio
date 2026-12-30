//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { PageColumn } from "./page_column";
import type { PageLetters } from "./page_text";
import type { PageTexts } from "./page_texts";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The class of the letters while a selection runs through them, which `pdf_page.css` reads. */
const SELECTING_CLASS = "is-selecting";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the selection needs. */
export interface PageSelectionOptions {
  readonly root: HTMLElement;
  readonly pageCount: number;
  readonly column: PageColumn;
  readonly texts: PageTexts;
  /** Give the letters that are on the page now. */
  readonly readLetters: () => ReadonlyMap<number, PageLetters>;
  /** Called after a copy, with whether the text of every selected page was read. */
  readonly onCopied: (isWhole: boolean) => void;
}

/** The selection of text across the pages of a PDF. */
export interface PageSelection {
  /** Tell whether a selection starts or ends in the letters of a page. */
  endsIn(letters: PageLetters): boolean;
  /** Stop listening. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the selection of the page as a range
 *
 * @returns the range, or null when nothing is selected
 * @example
 * Input: readRange() after a drag over a word
 * Output: the Range of the word
 */
function readRange(): Range | null {
  const selection = document.getSelection();
  return selection === null || selection.rangeCount === 0
    ? null
    : selection.getRangeAt(0);
}

/**
 * - Makes an end of the text that is always there, so Select All reaches the
 *   pages that are not drawn
 *
 * @returns the element, which nobody sees
 * @example
 * Input: buildEdge()
 * Output: a span with one space of no width
 */
function buildEdge(): HTMLElement {
  const edge = document.createElement("span");
  edge.className = "pdf-edge";
  edge.setAttribute("aria-hidden", "true");
  edge.textContent = "\u200b";
  return edge;
}

//////////////////////////////////////////////////////////////////////
// CREATE PAGE SELECTION FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lets the operator select text over several pages and copy it
 * - Keeps a drag over an empty place from selecting the whole page: the end
 *   mark of the letters covers the empty places and stands right beside the
 *   run where the drag is
 * - Writes the copied text itself, from the text of the pages, so a page that
 *   is not drawn is copied too
 *
 * @param options - the pages, their texts, and who hears of a copy
 * @returns the selection
 * @example
 * Input: a drag from page 2 to page 3, then the copy shortcut
 * Output: the clipboard holds the rest of page 2 and the start of page 3
 */
export function createPageSelection(
  options: Readonly<PageSelectionOptions>,
): PageSelection {
  const { root, column, texts, pageCount } = options;
  const listening = new AbortController();
  const edges = [buildEdge(), buildEdge()] as const;
  let lastRange: Range | null = null;
  let isPointerDown = false;

  /** Give the pages that a range runs through, by halving, since they stand in order. */
  function cpsPagesOf(range: Range): number[] {
    const pages: number[] = [];
    let low = 1;
    let high = pageCount + 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (range.comparePoint(column.holderOf(middle), 0) < 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    // The page before may hold the start of the range inside it
    for (let page = Math.max(1, low - 1); page <= pageCount; page += 1) {
      if (range.intersectsNode(column.holderOf(page))) {
        pages.push(page);
      } else if (page >= low) {
        break;
      }
    }
    return pages;
  }

  /** Put the end mark of each page back to its own end. */
  function cpsReset(): void {
    options.readLetters().forEach(({ element }) => {
      const end = element.querySelector(".pdf-letters-end");
      if (end !== null && element.lastChild !== end) {
        element.append(end);
      }
      element.classList.remove(SELECTING_CLASS);
    });
    lastRange = null;
  }

  /** Move the end mark beside the run where the drag is, so an empty place under the pointer stays near it. */
  function cpsFollow(range: Range): void {
    const isStartMoving =
      lastRange !== null &&
      (range.compareBoundaryPoints(Range.END_TO_END, lastRange) === 0 ||
        range.compareBoundaryPoints(Range.START_TO_END, lastRange) === 0);
    const moving = isStartMoving ? range.startContainer : range.endContainer;
    const run =
      moving instanceof Text
        ? moving.parentElement
        : moving instanceof Element
          ? moving
          : null;
    const letters = run?.parentElement?.closest(".pdf-letters") ?? null;
    const end = letters?.querySelector(".pdf-letters-end") ?? null;
    if (run !== null && end !== null && run !== end) {
      run[isStartMoving ? "before" : "after"](end);
    }
    lastRange = range.cloneRange();
  }

  /** Follow a selection: mark the pages it runs through, and read the ones that are not drawn. */
  function cpsHandleChange(): void {
    const range = readRange();
    if (range === null || range.collapsed) {
      if (!isPointerDown) {
        cpsReset();
      }
      return;
    }
    const lettersMap = options.readLetters();
    lettersMap.forEach(({ element }) => {
      element.classList.toggle(SELECTING_CLASS, range.intersectsNode(element));
    });
    if (isPointerDown) {
      cpsFollow(range);
    }
    const pages = cpsPagesOf(range);
    if (pages.some((page) => !lettersMap.has(page))) {
      texts.readAll(pages[0] ?? 1);
    }
  }

  /** Put the selected text on the clipboard. */
  function cpsHandleCopy(event: ClipboardEvent): void {
    const range = readRange();
    if (range === null || range.collapsed || event.clipboardData === null) {
      return;
    }
    const lettersMap = options.readLetters();
    let isWhole = true;
    const parts = cpsPagesOf(range).map((page) => {
      const text =
        lettersMap.get(page)?.readSelected(range) ?? texts.textOf(page);
      isWhole &&= text !== null;
      return (text ?? "").replaceAll("\0", "").trimEnd();
    });
    event.preventDefault();
    event.clipboardData.setData("text/plain", parts.join("\n").trimEnd());
    options.onCopied(isWhole);
  }

  const { signal } = listening;
  document.addEventListener("selectionchange", cpsHandleChange, { signal });
  document.addEventListener("copy", cpsHandleCopy, { signal });
  root.addEventListener(
    "pointerdown",
    (event) => {
      isPointerDown = true;
      const letters =
        event.target instanceof Element
          ? event.target.closest(".pdf-letters")
          : null;
      letters?.classList.add(SELECTING_CLASS);
    },
    { signal },
  );
  for (const [target, name] of [
    [window, "pointerup"],
    [window, "pointercancel"],
    [window, "blur"],
  ] as const) {
    target.addEventListener(
      name,
      () => {
        isPointerDown = false;
        cpsReset();
      },
      { signal },
    );
  }
  root.prepend(edges[0]);
  root.append(edges[1]);

  return {
    endsIn: (letters) => {
      const range = readRange();
      return (
        range !== null &&
        !range.collapsed &&
        (letters.element.contains(range.startContainer) ||
          letters.element.contains(range.endContainer))
      );
    },
    close: () => {
      listening.abort();
      edges.forEach((edge) => {
        edge.remove();
      });
    },
  };
}
