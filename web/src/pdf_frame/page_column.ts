//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A browser cannot scroll further than about 33 million pixels, so the zoom stops before that. */
const MAX_COLUMN_HEIGHT = 30_000_000;

/** The space beside and between pages, which `pdf_page.css` draws, in pixels. */
export const PAGE_GAP = 16;

/** The size of a page whose own size makes no sense: US Letter, as PDF.js takes it. */
const FALLBACK_SIZE: PageSize = { width: 612, height: 792 };

/** A page larger than this many points on a side is damage or an attack; the format itself stops at 14,400 units. */
const MAX_PAGE_SIDE = 200_000;

/** The scroll position may differ this much from the one that was set, since a browser rounds it. */
const SCROLL_SLACK = 1;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The size of a page in points, after its own rotation. */
export interface PageSize {
  readonly width: number;
  readonly height: number;
}

/** A part of a page or of the screen, in pixels. */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** The pages on the screen, and the one that the page field names. */
export interface VisiblePages {
  readonly first: number;
  readonly last: number;
  readonly current: number;
}

/** The column of pages: a holder for each page, their sizes, and the place of the screen in them. */
export interface PageColumn {
  /** Give the holder of a page, counted from 1. */
  holderOf(pageNumber: number): HTMLElement;
  /** Set the sizes of some pages, and keep what is on the screen in its place. */
  setSizes(sizes: ReadonlyMap<number, PageSize>): void;
  /** Set how many pixels one point takes, and keep what is on the screen in its place. */
  setScale(scale: number): void;
  /** Give the largest scale at which the browser can still scroll to the last page. */
  readMaxScale(): number;
  /** Give the scale at which a page fills the width of the screen. */
  readFitScale(pageNumber: number): number;
  /** Tell which pages are on the screen. */
  readVisible(): VisiblePages;
  /** Give the part of a page that is on the screen, in pixels from the corner of the page. */
  readVisiblePart(pageNumber: number): Box;
  /** Show the top of a page. */
  showPage(pageNumber: number): void;
  /** Bring a part of a page to the middle of the screen, unless all of it is in view. */
  showPart(pageNumber: number, part: Box): void;
  /** Take the column off the page. */
  remove(): void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Keeps the size of a page inside what a browser can lay out
 *
 * @param size - the size that the PDF claims
 * @returns the size, or that of US Letter when it is no size
 * @example
 * Input: soundSize({ width: Infinity, height: 0 })
 * Output: { width: 612, height: 792 }
 */
function soundSize(size: PageSize): PageSize {
  const isSound = [size.width, size.height].every(
    (side) => side > 0 && side <= MAX_PAGE_SIDE,
  );
  return isSound ? size : FALLBACK_SIZE;
}

//////////////////////////////////////////////////////////////////////
// CREATE PAGE COLUMN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the column of pages: one empty holder for each page, all with the
 *   size of the first one until `setSizes` gives their own
 *
 * @param root - the root of the page, which receives the column
 * @param pageCount - how many pages the PDF has
 * @param firstSize - the size of the first page
 * @returns the column
 * @example
 * Input: createPageColumn(root, 300, { width: 595, height: 842 })
 * Output: a PageColumn with 300 holders of A4
 */
export function createPageColumn(
  root: HTMLElement,
  pageCount: number,
  firstSize: PageSize,
): PageColumn {
  const column = document.createElement("div");
  column.className = "pdf-column";
  const holders: HTMLElement[] = [];
  const sizes: PageSize[] = [];
  let scale = 1;
  let pointsTall = 0;
  let pinnedPage: number | null = null;
  let pinnedTop = 0;

  /** Write the size of a page on its holder, in points; the scale stands on the column. */
  function cpcSetSize(pageNumber: number, claimed: PageSize): void {
    const size = soundSize(claimed);
    const index = pageNumber - 1;
    const holder = holders[index];
    pointsTall += size.height - (sizes[index]?.height ?? 0);
    sizes[index] = size;
    holder?.style.setProperty("--page-width", String(size.width));
    holder?.style.setProperty("--page-height", String(size.height));
  }

  /** Give the first page whose lower edge is under a line of the screen, by halving. */
  function cpcFirstBelow(line: number): number {
    let low = 0;
    let high = holders.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const bottom = holders[middle]?.getBoundingClientRect().bottom ?? 0;
      if (bottom > line) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    return low + 1;
  }

  /** Give the holder of a page. */
  function cpcHolderOf(pageNumber: number): HTMLElement {
    const holder = holders[pageNumber - 1];
    if (holder === undefined) {
      throw new RangeError("the PDF has no such page");
    }
    return holder;
  }

  /** Make a change that moves pages, and keep the point at the top middle of the screen there. */
  function cpcKeepPlace(change: () => void): void {
    const holder = cpcHolderOf(cpcFirstBelow(0));
    const before = holder.getBoundingClientRect();
    const middle = document.documentElement.clientWidth / 2;
    // Above the page there is only a gap, which does not grow with the zoom
    const isInGap = before.top >= 0;
    const down = isInGap ? 0 : -before.top / before.height;
    const across = (middle - before.left) / before.width;
    change();
    const after = holder.getBoundingClientRect();
    window.scrollBy(
      after.left + across * after.width - middle,
      isInGap ? after.top - before.top : after.top + down * after.height,
    );
    pinnedTop = window.scrollY;
  }

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const holder = document.createElement("section");
    holder.className = "pdf-page";
    holder.setAttribute("aria-label", `Page ${String(pageNumber)}`);
    holders.push(holder);
    cpcSetSize(pageNumber, firstSize);
  }
  column.append(...holders);
  root.append(column);

  return {
    holderOf: cpcHolderOf,
    setSizes: (newSizes) => {
      cpcKeepPlace(() => {
        newSizes.forEach((size, pageNumber) => {
          cpcSetSize(pageNumber, size);
        });
      });
    },
    setScale: (newScale) => {
      cpcKeepPlace(() => {
        scale = newScale;
        column.style.setProperty("--page-scale", String(scale));
      });
    },
    readMaxScale: () =>
      (MAX_COLUMN_HEIGHT - PAGE_GAP * (pageCount + 1)) / pointsTall,
    readFitScale: (pageNumber) => {
      const room = document.documentElement.clientWidth - 2 * PAGE_GAP;
      const width = sizes[pageNumber - 1]?.width ?? FALLBACK_SIZE.width;
      return Math.max(1, room) / width;
    },
    readVisible: () => {
      const screenHeight = document.documentElement.clientHeight;
      const first = cpcFirstBelow(0);
      let last = first;
      let current = first;
      let bestShare = 0;
      for (
        let pageNumber = first;
        pageNumber <= holders.length;
        pageNumber += 1
      ) {
        const place = cpcHolderOf(pageNumber).getBoundingClientRect();
        if (place.top >= screenHeight) {
          break;
        }
        last = pageNumber;
        const seen =
          Math.min(place.bottom, screenHeight) - Math.max(place.top, 0);
        const share = seen / place.height;
        if (share > bestShare + Number.EPSILON) {
          bestShare = share;
          current = pageNumber;
        }
      }
      const isStillPinned =
        pinnedPage !== null &&
        pinnedPage >= first &&
        pinnedPage <= last &&
        Math.abs(window.scrollY - pinnedTop) <= SCROLL_SLACK;
      if (!isStillPinned) {
        pinnedPage = null;
      }
      return { first, last, current: pinnedPage ?? current };
    },
    readVisiblePart: (pageNumber) => {
      const { clientWidth, clientHeight } = document.documentElement;
      const place = cpcHolderOf(pageNumber).getBoundingClientRect();
      const left = Math.max(0, -place.left);
      const top = Math.max(0, -place.top);
      return {
        left,
        top,
        width:
          Math.max(0, Math.min(place.right, clientWidth) - place.left) - left,
        height:
          Math.max(0, Math.min(place.bottom, clientHeight) - place.top) - top,
      };
    },
    showPage: (pageNumber) => {
      const { clientWidth } = document.documentElement;
      const place = cpcHolderOf(pageNumber).getBoundingClientRect();
      const isCutOff = place.left < 0 || place.right > clientWidth;
      // A page beside a wider one can stand off the screen; one that is wider than the screen keeps its place
      const across =
        isCutOff && place.width <= clientWidth
          ? place.left + place.width / 2 - clientWidth / 2
          : 0;
      window.scrollBy(across, place.top - PAGE_GAP);
      // The last pages may not reach the top, and the page field names them all the same
      pinnedPage = pageNumber;
      pinnedTop = window.scrollY;
    },
    showPart: (pageNumber, part) => {
      const { clientWidth, clientHeight } = document.documentElement;
      const place = cpcHolderOf(pageNumber).getBoundingClientRect();
      const left = place.left + part.left;
      const top = place.top + part.top;
      const isInView =
        top >= PAGE_GAP &&
        left >= 0 &&
        top + part.height <= clientHeight - PAGE_GAP &&
        left + part.width <= clientWidth;
      if (!isInView) {
        window.scrollBy(
          left + part.width / 2 - clientWidth / 2,
          top + part.height / 2 - clientHeight / 2,
        );
      }
    },
    remove: () => {
      column.remove();
    },
  };
}
