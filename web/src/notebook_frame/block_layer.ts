//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type BlockHeight,
  type BlockPlace,
  MAX_HEADING_COUNT,
  MAX_OFFSET_PX,
  type NotebookBlockContent,
  type NotebookBoxState,
  type NotebookOutput,
} from "../frame_link";
import { clearMatches, listPageHeadings, markMatches } from "../markdown_frame";

import {
  appendOutput,
  estimateHeight,
  type FrameBlockContent,
  toBlockContent,
} from "./block_content";
import {
  applyBoxState,
  type BoxState,
  boxOf,
  countBoxLimit,
  fitBox,
  readBoxState,
  START_BOX_STATE,
} from "./output_box";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Blocks within this many view heights of the view are drawn. */
const DRAW_AHEAD_SCREENS = 1;

/** A drawn block farther than this many view heights from the view is emptied. */
const DROP_AFTER_SCREENS = 3;

/** The height of a line of output at the design size, in px. */
const START_LINE_HEIGHT_PX = 20;

/** A box state goes to the tab at most this often, in milliseconds. */
const BOX_REPORT_MS = 100;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the frame passes to start its layer of blocks. */
export interface BlockLayerOptions {
  /** The element that holds every block. */
  readonly root: HTMLElement;
  /** Draws what a block holds into its empty host, and settles once the parts that load later are drawn; `isCurrent` turns false when a newer content came. */
  readonly draw: (
    host: HTMLElement,
    content: FrameBlockContent,
    isCurrent: () => boolean,
  ) => Promise<void>;
  /** Takes the heights that changed, once per frame of the screen. */
  readonly onHeights: (heights: readonly BlockHeight[]) => void;
  /** Takes the state of an output box after it changed. */
  readonly onBox: (key: string, state: BoxState) => void;
}

/** The blocks of one notebook, their places, and which of them are drawn. */
export interface BlockLayer {
  /** Add a block or replace what it holds, and report its held height; `box` is taken for a new block only. */
  put(key: string, content: NotebookBlockContent, box?: NotebookBoxState): void;
  /** Add one output to a block of outputs. */
  append(key: string, output: NotebookOutput): void;
  /** Remove a block and its host. */
  remove(key: string): void;
  /** Move the listed blocks; a block not listed keeps its place. */
  place(places: readonly BlockPlace[]): void;
  /** Take the part of the scroll area on the screen, then draw and empty blocks to fit it. */
  setView(top: number, height: number): void;
  /** Take the height of a line after a font change, and report the new estimates. */
  setLineHeight(px: number): void;
  /** Mark a pattern in every drawn Markdown block, or take the marks away with null. */
  setMark(pattern: RegExp | null): void;
  /** Give the key of the block that holds a node, or null. */
  keyOf(node: Node): string | null;
  /** Give the key of the block whose output box or button holds a node, or null. */
  boxKeyOf(node: Node): string | null;
  /** Empty every block and stop measuring. */
  close(): void;
}

/** One block of the layer. */
interface BlockEntry {
  readonly key: string;
  content: FrameBlockContent;
  /** Null before the first `place_blocks` that names it. */
  place: BlockPlace | null;
  /** The height the tab leaves for the block, in whole px. */
  height: number;
  /** Whether the height was read from a drawing of the block. */
  isMeasured: boolean;
  /** Where the headings of the drawn Markdown stand under the top of the block, or null before a drawing. */
  headingTops: readonly number[] | null;
  /** The element on the page, or null while the block is not drawn. */
  host: HTMLElement | null;
  /** Grows with each drawing, so a late part of an old one is dropped. */
  drawCount: number;
  /** The outputs that came since the last frame of the screen. */
  readonly waitingOutputs: NotebookOutput[];
  /** The place of the output box of the block, kept while the block is not drawn. */
  box: BoxState;
  /** When the state of the box last went to the tab, in ms. */
  boxReportMs: number;
  /** The wait for the next report of the box, or null. */
  boxTimer: ReturnType<typeof setTimeout> | null;
}

//////////////////////////////////////////////////////////////////////
// CREATE BLOCK LAYER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the layer of blocks under a root: each block stands where the tab
 *   places it, only the ones near the view are drawn, and an emptied block
 *   keeps its height, so nothing under it moves
 *
 * @param options - the root, how a block is drawn, and who hears the heights
 * @returns the layer
 * @example
 * Input: createBlockLayer({ root, draw, onHeights }).put("a1", { type: "markdown", text: "# Hi", attachments: [] })
 * Output: onHeights receives [{ key: "a1", height: 28 }] at the next frame of the screen
 */
export function createBlockLayer(
  options: Readonly<BlockLayerOptions>,
): BlockLayer {
  const { root, draw, onHeights, onBox } = options;
  const entryMap = new Map<string, BlockEntry>();
  const entryOfHost = new WeakMap<Element, BlockEntry>();
  const changedSet = new Set<BlockEntry>();
  const appendedSet = new Set<BlockEntry>();
  const stopper = new AbortController();
  let lineHeightPx = START_LINE_HEIGHT_PX;
  let viewTop = 0;
  let viewHeight = 0;
  let limitPx = countBoxLimit(START_LINE_HEIGHT_PX, 0);
  let frameRequest: number | null = null;
  let markPattern: RegExp | null = null;

  const observer = new ResizeObserver((records) => {
    for (const record of records) {
      const entry = entryOfHost.get(record.target);
      if (entry?.host === record.target) {
        entry.isMeasured = true;
        cblNoteHeight(entry, record.borderBoxSize[0]?.blockSize ?? 0);
        if (
          entry.content.type === "outputs" &&
          record.target instanceof HTMLElement
        ) {
          fitBox(record.target, limitPx);
        }
        cblNoteHeadings(entry);
      }
    }
  });

  root.addEventListener("scroll", cblHandleScroll, {
    capture: true,
    signal: stopper.signal,
  });
  root.addEventListener("click", cblHandleButton, { signal: stopper.signal });
  cblWriteLimit();

  /** Ask for one round of work at the next frame of the screen. */
  function cblAskFrame(): void {
    frameRequest ??= requestAnimationFrame(cblFlushFrame);
  }

  /** Note a height that changed, and ask for one report at the next frame of the screen. */
  function cblNoteHeight(entry: BlockEntry, height: number): void {
    const whole = Math.min(MAX_OFFSET_PX, Math.ceil(height));
    if (whole !== entry.height) {
      entry.height = whole;
      changedSet.add(entry);
      cblAskFrame();
    }
  }

  /** Read where the headings of a drawn Markdown block stand, and report a change of them with the height. */
  function cblNoteHeadings(entry: BlockEntry): void {
    const page = entry.host?.querySelector<HTMLElement>(":scope > .folio-page");
    if (
      entry.host == null ||
      page == null ||
      entry.content.type !== "markdown"
    ) {
      return;
    }
    const { top } = entry.host.getBoundingClientRect();
    const tops = listPageHeadings(page)
      .slice(0, MAX_HEADING_COUNT)
      .map((heading) =>
        Math.max(0, Math.round(heading.getBoundingClientRect().top - top)),
      );
    if (tops.join() !== entry.headingTops?.join()) {
      entry.headingTops = tops;
      changedSet.add(entry);
      cblAskFrame();
    }
  }

  /** Put the marks of Find on a drawn Markdown block, in place of those of an older pattern. */
  function cblMark(entry: BlockEntry): void {
    if (entry.host !== null && entry.content.type === "markdown") {
      clearMatches(entry.host);
      if (markPattern !== null) {
        markMatches(entry.host, markPattern);
      }
    }
  }

  /** Put the element of a block at the place of the block. */
  function cblPlaceHost(host: HTMLElement, place: BlockPlace): void {
    host.style.setProperty("top", `${String(place.top)}px`);
    host.style.setProperty("left", `${String(place.left)}px`);
    host.style.setProperty("width", `${String(place.width)}px`);
  }

  /** Draw one block into a new host, which takes the place of the old one in the same moment; the outputs of a block that has a box draw into its host, so the box keeps its place. */
  function cblDrawOne(entry: BlockEntry, place: BlockPlace): void {
    entry.drawCount += 1;
    const current = entry.drawCount;
    const isCurrent = (): boolean => entry.drawCount === current;
    const before = entry.host;
    if (
      before !== null &&
      entry.content.type === "outputs" &&
      before.hasAttribute("data-box")
    ) {
      cblPlaceHost(before, place);
      void draw(before, entry.content, isCurrent).then(() => {
        if (isCurrent()) {
          cblSettleBox(entry);
        }
      });
      cblSettleBox(entry);
    } else {
      const host = document.createElement("div");
      host.className = "nb-block";
      host.setAttribute("data-key", entry.key);
      cblPlaceHost(host, place);
      entry.host = host;
      entryOfHost.set(host, entry);
      root.append(host);
      void draw(host, entry.content, isCurrent).then(() => {
        if (isCurrent()) {
          cblSettleBox(entry);
          // The colors of code come late, and write its text anew
          cblMark(entry);
        }
      });
      cblMark(entry);
      cblSettleBox(entry);
      if (before !== null) {
        observer.unobserve(before);
        before.replaceWith(host);
      }
      observer.observe(host);
    }
  }

  /** Put the box state of a block on its box, and set whether the box scrolls. */
  function cblSettleBox(entry: BlockEntry): void {
    if (entry.host !== null && entry.content.type === "outputs") {
      applyBoxState(entry.host, entry.box);
      fitBox(entry.host, limitPx);
    }
  }

  /** Tell the tab the state of a box: at once when none went for a while, else after the wait. */
  function cblReportBox(entry: BlockEntry, isNow: boolean): void {
    const nowMs = performance.now();
    if (isNow || nowMs - entry.boxReportMs >= BOX_REPORT_MS) {
      if (entry.boxTimer !== null) {
        clearTimeout(entry.boxTimer);
        entry.boxTimer = null;
      }
      entry.boxReportMs = nowMs;
      onBox(entry.key, entry.box);
    } else {
      entry.boxTimer ??= setTimeout(() => {
        entry.boxTimer = null;
        entry.boxReportMs = performance.now();
        onBox(entry.key, entry.box);
      }, BOX_REPORT_MS);
    }
  }

  /** Give the entry whose host an element is, while that host is drawn. */
  function cblEntryOfBox(element: Element): BlockEntry | null {
    const host = element.parentElement;
    const entry = host === null ? undefined : entryOfHost.get(host);
    return host !== null && entry?.host === host ? entry : null;
  }

  /** Take a scroll of a box into the state of its block, and report it. */
  function cblHandleScroll(event: Event): void {
    const { target } = event;
    if (target instanceof HTMLElement && target.classList.contains("nb-box")) {
      const entry = cblEntryOfBox(target);
      if (entry?.host != null && !entry.box.isExpanded) {
        entry.box = readBoxState(entry.host);
        cblReportBox(entry, false);
      }
    }
  }

  /** Switch a block between its height limit and its whole output. */
  function cblHandleButton(event: MouseEvent): void {
    const button =
      event.target instanceof Element
        ? event.target.closest(".nb-box-button")
        : null;
    const entry = button === null ? null : cblEntryOfBox(button);
    if (entry?.host != null) {
      entry.box = { ...entry.box, isExpanded: !entry.box.isExpanded };
      cblSettleBox(entry);
      cblReportBox(entry, true);
    }
  }

  /** Set the height limit of the page and of the blocks held, after a new line height or view height. */
  function cblSetLimit(): void {
    const next = countBoxLimit(lineHeightPx, viewHeight);
    if (next !== limitPx) {
      limitPx = next;
      cblWriteLimit();
      for (const entry of entryMap.values()) {
        if (entry.content.type === "outputs") {
          if (entry.host === null) {
            if (!entry.isMeasured) {
              cblNoteHeight(entry, cblEstimate(entry));
            }
          } else {
            fitBox(entry.host, limitPx);
          }
        }
      }
    }
  }

  /** Put the height limit on the page, where the style of the box reads it. */
  function cblWriteLimit(): void {
    root.ownerDocument.documentElement.style.setProperty(
      "--nb-box-max",
      `${String(limitPx)}px`,
    );
  }

  /** Give the height a block is held at before it is drawn: its lines, and for outputs no more than the box. */
  function cblEstimate(entry: BlockEntry): number {
    const height = estimateHeight(entry.content, lineHeightPx);
    return entry.content.type === "outputs" && !entry.box.isExpanded
      ? Math.min(height, limitPx)
      : height;
  }

  /** Take a block off the page; its height stays held. */
  function cblEmptyOne(entry: BlockEntry): void {
    if (entry.host !== null) {
      entry.drawCount += 1;
      observer.unobserve(entry.host);
      entry.host.remove();
      entry.host = null;
    }
  }

  /** Draw each block near the view that is not drawn, and empty each drawn block far from it. */
  function cblFitView(): void {
    for (const entry of entryMap.values()) {
      const { place } = entry;
      if (place !== null) {
        const distance = Math.max(
          place.top - (viewTop + viewHeight),
          viewTop - (place.top + entry.height),
        );
        if (
          entry.host === null &&
          viewHeight > 0 &&
          distance <= viewHeight * DRAW_AHEAD_SCREENS
        ) {
          cblDrawOne(entry, place);
        } else if (distance > viewHeight * DROP_AFTER_SCREENS) {
          cblEmptyOne(entry);
        }
      }
    }
  }

  /** Take in the outputs that waited, then report the heights that changed. */
  function cblFlushFrame(): void {
    frameRequest = null;
    for (const entry of appendedSet) {
      cblTakeOutputs(entry);
      cblShowContent(entry);
    }
    appendedSet.clear();
    if (changedSet.size > 0) {
      const heights = [...changedSet].map(({ key, height, headingTops }) => ({
        key,
        height,
        ...(headingTops === null ? {} : { headingTops: [...headingTops] }),
      }));
      changedSet.clear();
      onHeights(heights);
    }
  }

  /** Add the outputs that waited to what the block holds. */
  function cblTakeOutputs(entry: BlockEntry): void {
    entry.content = entry.waitingOutputs.reduce(appendOutput, entry.content);
    entry.waitingOutputs.length = 0;
  }

  /** Show a new content: draw a drawn block again, and estimate the height of any other. */
  function cblShowContent(entry: BlockEntry): void {
    if (entry.host !== null && entry.place !== null) {
      cblDrawOne(entry, entry.place);
    } else {
      entry.isMeasured = false;
      cblNoteHeight(entry, cblEstimate(entry));
    }
  }

  return {
    put: (key, content, box) => {
      const kept = toBlockContent(content);
      let entry = entryMap.get(key);
      if (entry === undefined) {
        entry = {
          key,
          content: kept,
          place: null,
          height: 0,
          isMeasured: false,
          headingTops: null,
          host: null,
          drawCount: 0,
          waitingOutputs: [],
          box: box ?? START_BOX_STATE,
          boxReportMs: Number.NEGATIVE_INFINITY,
          boxTimer: null,
        };
        entryMap.set(key, entry);
      } else {
        entry.content = kept;
        entry.waitingOutputs.length = 0;
        appendedSet.delete(entry);
      }
      cblShowContent(entry);
    },
    append: (key, output) => {
      const entry = entryMap.get(key);
      if (entry !== undefined) {
        entry.waitingOutputs.push(output);
        appendedSet.add(entry);
        cblAskFrame();
      }
    },
    remove: (key) => {
      const entry = entryMap.get(key);
      if (entry !== undefined) {
        cblEmptyOne(entry);
        if (entry.boxTimer !== null) {
          clearTimeout(entry.boxTimer);
        }
        entryMap.delete(key);
        changedSet.delete(entry);
        appendedSet.delete(entry);
      }
    },
    place: (places) => {
      for (const place of places) {
        const entry = entryMap.get(place.key);
        if (entry !== undefined) {
          entry.place = place;
          if (entry.host !== null) {
            cblPlaceHost(entry.host, place);
          }
        }
      }
      cblFitView();
    },
    setView: (top, height) => {
      viewTop = top;
      viewHeight = height;
      cblSetLimit();
      cblFitView();
    },
    setLineHeight: (px) => {
      lineHeightPx = px;
      limitPx = countBoxLimit(lineHeightPx, viewHeight);
      cblWriteLimit();
      for (const entry of entryMap.values()) {
        if (!entry.isMeasured) {
          cblNoteHeight(entry, cblEstimate(entry));
        } else if (entry.host !== null) {
          cblSettleBox(entry);
        }
      }
    },
    setMark: (pattern) => {
      markPattern = pattern;
      for (const entry of entryMap.values()) {
        cblMark(entry);
      }
    },
    keyOf: (node) => {
      const element = node instanceof Element ? node : node.parentElement;
      const host = element?.closest(".nb-block") ?? null;
      return host === null ? null : (entryOfHost.get(host)?.key ?? null);
    },
    boxKeyOf: (node) => {
      const element = boxOf(node);
      return element === null ? null : (cblEntryOfBox(element)?.key ?? null);
    },
    close: () => {
      stopper.abort();
      if (frameRequest !== null) {
        cancelAnimationFrame(frameRequest);
      }
      observer.disconnect();
      for (const entry of entryMap.values()) {
        if (entry.boxTimer !== null) {
          clearTimeout(entry.boxTimer);
        }
        cblEmptyOne(entry);
      }
      entryMap.clear();
    },
  };
}
