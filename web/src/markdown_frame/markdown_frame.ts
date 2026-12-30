//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  createModeKeyReader,
  type FromFrame,
  MAX_BODY_CHARS,
  openFrameEnd,
  readFrameKey,
  type ToFrame,
} from "../frame_link";
import { logger as rootLogger } from "../sysconf";

import { cleanPageHtml } from "./dompurify_clean";
import { colorCode } from "./highlight_code";
import { createFormulaMemory, drawFormulas } from "./katex_formulas";
import { type RenderedMarkdown, renderMarkdown } from "./markdown_it_render";
import {
  createDiagramMemories,
  drawDiagrams,
  redrawDiagrams,
} from "./mermaid_diagrams";
import { buildPageBody } from "./page_body";
import { createPageContents } from "./page_contents";
import { createPageFind } from "./page_find";
import { addPageFonts } from "./page_fonts";
import { createPageGrowth } from "./page_growth";
import { createImageShelf } from "./page_images";
import { readTopLine, scrollToHeading, scrollToLine } from "./page_scroll";
import { PAGE_STYLE_TEXT } from "./page_style";
import { bringIntoView, keepInPlace, patchPage } from "./page_update";

const logger = rootLogger.bind({ src: "src/markdown_frame/markdown_frame.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The font size at which the page is drawn as designed. */
const DESIGN_SIZE_PX = 14;

/** The shortest pause between two drawings while the operator types; a slower drawing waits as long as it took. */
const MIN_DRAW_GAP_MS = 30;

/** The one sentence of a failure, which `web/frame_link` allows up to 500 characters. */
const MAX_FAILURE_CHARS = 300;

/** On a block that stays out of sight until the diagram above it is drawn; the stylesheet reads it. */
const HELD_ATTRIBUTE = "data-held";

/** The holder of a diagram. */
const DIAGRAM_SELECTOR = "[data-diagram]";

/** The longest wait for the first screen to be painted. */
const MAX_PAINT_WAIT_MS = 100;

/** How long the text below a diagram waits for it out of sight, so a slow diagram hides no text for long. */
const MAX_DIAGRAM_HOLD_MS = 500;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the entry or a test passes to start the frame. */
export interface StartMarkdownFrameOptions {
  /** The root element of the page. */
  readonly root: HTMLElement;
  /** Another origin of the window page, for a test only. */
  readonly windowOrigin?: string | undefined;
}

/** A running frame. */
export interface MarkdownFrame {
  /** Stop listening and let go of the pictures. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Waits for a time, so the frame does not draw at every key while a large
 *   page is slow to draw
 *
 * @param ms - the wait in milliseconds
 * @returns once the time has passed
 * @example
 * Input: await pause(30)
 * Output: 30 ms later
 */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * - Waits until the web view has painted what is in the page, so no further work
 *   holds it back
 * - A frame that nobody sees paints nothing, so the wait ends after a while
 *
 * @returns once the page is painted, or the wait is over
 * @example
 * Input: afterPaint() with the first screen in the page
 * Output: a promise that settles one frame of the screen later
 */
function afterPaint(): Promise<void> {
  const painted = new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      setTimeout(resolve, 0);
    });
  });
  return Promise.race([painted, pause(MAX_PAINT_WAIT_MS)]);
}

/**
 * - Writes the one sentence of a failure for the window page, cut to its
 *   size limit
 *
 * @param error - what was thrown
 * @returns the sentence
 * @example
 * Input: failureOf(new Error("boom"))
 * Output: "The page could not be drawn: boom"
 */
function failureOf(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `The page could not be drawn: ${reason}`.slice(0, MAX_FAILURE_CHARS);
}

//////////////////////////////////////////////////////////////////////
// START MARKDOWN FRAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts the look and the typefaces on the page, opens the frame end, and
 *   answers each message of the window page
 * - Draws only the newest text that waits, so typing never builds a queue
 * - Reports the target of a link under the pointer or the focus, keeps a
 *   click on a link inside the frame and reports its target, and reports the
 *   first visible line as the page scrolls
 *
 * @param options - the root of the page, and the origin of a test window page
 * @returns a handle that stops the frame
 * @throws an `Error` from `openFrameEnd` when the page is not inside a frame
 * @example
 * Input: startMarkdownFrame({ root: document.querySelector("main") })
 * Output: a MarkdownFrame, and the window page receives { kind: "ready" }
 */
export function startMarkdownFrame(
  options: Readonly<StartMarkdownFrameOptions>,
): MarkdownFrame {
  const { root } = options;
  const style = document.createElement("style");
  style.textContent = PAGE_STYLE_TEXT;
  document.head.append(style);
  addPageFonts();

  const diagramMemories = createDiagramMemories();
  const formulaMemory = createFormulaMemory();
  const finder = createPageFind(root);
  // Reports only after the first drawing, once the frame end below is open
  const contents = createPageContents({
    root,
    onChange: (state) => {
      mfSend({ kind: "contents_changed", ...state });
    },
    onOpenChange: (idList) => {
      mfSend({ kind: "open_entries_changed", idList: [...idList] });
    },
    onHeadingWanted: () => {
      growth.drawAll();
    },
  });
  const keep = (change: () => void): void => {
    keepInPlace(root, change);
  };
  let waitingText: string | null = null;
  let drawing: Promise<void> | null = null;
  let generation = 0;
  let hoveredTarget: string | null = null;
  let reportedLine: number | null = null;
  let isScrollQueued = false;
  let isLight = false;
  let turnTimer: ReturnType<typeof setTimeout> | null = null;
  root.setAttribute("data-page", "dark");

  /** Send a message to the window page, which `end` takes once it is open. */
  function mfSend(message: FromFrame<"markdown">): void {
    end.send(message);
  }

  const shelf = createImageShelf((id, path) => {
    mfSend({ kind: "image_wanted", id, path });
  }, keep);

  const growth = createPageGrowth({
    root,
    onAppended: () => {
      shelf.place(root);
    },
  });

  /** Draw the formulas and color the code of the blocks that are in the page. */
  async function mfFinishBlocks(
    rendered: RenderedMarkdown,
    change: (work: () => void) => void,
  ): Promise<void> {
    await Promise.all([
      rendered.hasFormula
        ? drawFormulas(root, formulaMemory, change)
        : Promise.resolve(),
      rendered.hasCode ? colorCode(root) : Promise.resolve(),
    ]);
  }

  /** Draw the diagrams of the blocks that are in the page, as long as the text and the mode stay. */
  async function mfDrawDiagrams(rendered: RenderedMarkdown): Promise<void> {
    const current = generation;
    if (rendered.hasDiagram) {
      await drawDiagrams(
        root,
        isLight ? diagramMemories.light : diagramMemories.dark,
        {
          keep,
          isCurrent: () => current === generation && waitingText === null,
          isLight,
        },
      );
    }
  }

  /** Show the top of a page in its last look: with its formulas, colors, typefaces, and contents. */
  async function mfDrawTop(rendered: RenderedMarkdown): Promise<void> {
    // With the contents beside the page, which are a part of its first look
    document.body.style.visibility = "hidden";
    try {
      growth.start(rendered.pieces);
      growth.drawTop();
      if (!growth.isWhole()) {
        const headings = document.createElement("div");
        headings.append(cleanPageHtml(rendered.headingHtml));
        await drawFormulas(headings, createFormulaMemory(), (work) => {
          work();
        });
        contents.refresh(headings);
      }
      await mfFinishBlocks(rendered, keep);
      if (growth.isWhole()) {
        contents.refresh();
      }
      mfHoldBlocks();
      // The layout asks for the typefaces, and the text waits for them out of sight
      root.getBoundingClientRect();
      await document.fonts.ready;
    } finally {
      document.body.style.removeProperty("visibility");
    }
  }

  /**
   * Draw the diagrams of the top before the rest is there: each one makes the web view work out the look of the page
   * again, which is quick while the page is short. The text below them shows once they stand, so nothing moves.
   */
  async function mfDrawTopDiagrams(rendered: RenderedMarkdown): Promise<void> {
    const release = setTimeout(mfReleaseBlocks, MAX_DIAGRAM_HOLD_MS);
    try {
      await mfDrawDiagrams(rendered);
    } finally {
      clearTimeout(release);
      mfReleaseBlocks();
    }
  }

  /** Keep the blocks below the first diagram out of sight, since it takes its height only once it is drawn. */
  function mfHoldBlocks(): void {
    const blocks = [...root.children];
    const first = blocks.findIndex(
      (block) =>
        block.matches(DIAGRAM_SELECTOR) ||
        block.querySelector(DIAGRAM_SELECTOR) !== null,
    );
    for (const block of first === -1 ? [] : blocks.slice(first + 1)) {
      block.setAttribute(HELD_ATTRIBUTE, "");
    }
  }

  /** Show the blocks that waited for a diagram. */
  function mfReleaseBlocks(): void {
    for (const block of root.querySelectorAll(`[${HELD_ATTRIBUTE}]`)) {
      block.removeAttribute(HELD_ATTRIBUTE);
    }
  }

  /** Draw the rest of a page below its top, in slices that let the window answer between them. */
  async function mfDrawRest(rendered: RenderedMarkdown): Promise<void> {
    while (!growth.isWhole() && waitingText === null) {
      await pause(0);
      if (!growth.isWhole()) {
        growth.drawSlice();
        await mfFinishBlocks(rendered, (work) => {
          work();
        });
      }
    }
    // Also what a jump into the page has drawn meanwhile
    await mfFinishBlocks(rendered, keep);
  }

  /** Draw a text for the first time, from the top on, or patch the page that is there. */
  async function mfDrawOne(text: string): Promise<void> {
    generation += 1;
    const isFirst = root.childElementCount === 0;
    const rendered = renderMarkdown(text);
    root.lang = rendered.language;
    if (isFirst) {
      await mfDrawTop(rendered);
      await afterPaint();
      await mfDrawTopDiagrams(rendered);
      await mfDrawRest(rendered);
    } else {
      // A page that was still growing is replaced as a whole
      growth.start([]);
      const result = patchPage(root, cleanPageHtml(rendered.html));
      shelf.place(root);
      contents.refresh();
      if (result.firstChanged !== null) {
        bringIntoView(result.firstChanged);
      }
      await mfFinishBlocks(rendered, keep);
    }
    // Again once the formulas are drawn, so an entry shows the drawing of a formula in its heading
    contents.refresh();
    const found = finder.refresh();
    // Also when none is left, so the bar does not keep the old count
    if (finder.isActive()) {
      mfSend({ kind: "find_result", ...found });
    }
    await mfDrawDiagrams(rendered);
  }

  /** Draw the newest text that waits, until none waits. */
  async function mfDrawWaiting(): Promise<void> {
    while (waitingText !== null) {
      const text = waitingText;
      waitingText = null;
      const started = performance.now();
      try {
        await mfDrawOne(text);
      } catch (error: unknown) {
        // The text of the page shows all the same, as far as it can be drawn
        growth.drawAll();
        logger.error("page_not_drawn", { message: failureOf(error) });
        mfSend({ kind: "failed", message: failureOf(error) });
      }
      await pause(Math.max(MIN_DRAW_GAP_MS, performance.now() - started));
    }
    drawing = null;
  }

  /** Give the body for the browser copy, once the newest text and its pictures are drawn. */
  async function mfSendBody(): Promise<void> {
    try {
      do {
        await drawing;
        await shelf.settle();
      } while (drawing !== null);
      const html = await buildPageBody(root, {
        shelf,
        printMemory: isLight ? null : diagramMemories.light,
        contentsHtml: contents.copyHtml(),
      });
      if (html.length > MAX_BODY_CHARS) {
        throw new RangeError("the page is larger than a browser copy may be");
      }
      mfSend({ kind: "body", html });
    } catch (error: unknown) {
      logger.error("body_not_built", { message: failureOf(error) });
      mfSend({ kind: "failed", message: failureOf(error) });
    }
  }

  /**
   * Show the light or the dark page: only colors change, so no block is drawn
   * again and the reading place stays; the colors cross-fade over
   * `motion-panel`, and each diagram is drawn again in the new colors.
   */
  function mfSetPageLight(isNowLight: boolean): void {
    if (isNowLight === isLight) {
      return;
    }
    isLight = isNowLight;
    generation += 1;
    const current = generation;
    const turnMs = parseFloat(
      getComputedStyle(root).getPropertyValue("--motion-panel"),
    );
    if (turnTimer !== null) {
      clearTimeout(turnTimer);
    }
    root.setAttribute("data-turning", "");
    // The sheet has its own margin, so the first line on the screen is held in place
    keep(() => {
      root.setAttribute("data-page", isLight ? "light" : "dark");
    });
    turnTimer = setTimeout(
      () => {
        turnTimer = null;
        root.removeAttribute("data-turning");
      },
      Number.isNaN(turnMs) ? 0 : turnMs,
    );
    void redrawDiagrams(root, diagramMemories, isLight, {
      keep,
      isCurrent: () => current === generation && waitingText === null,
      isLight,
    }).catch((error: unknown) => {
      logger.error("diagrams_not_redrawn", { message: failureOf(error) });
    });
  }

  /** Answer one message of the window page. */
  function mfHandleMessage(message: ToFrame<"markdown">): void {
    switch (message.kind) {
      case "show_markdown":
        waitingText = message.text;
        drawing ??= mfDrawWaiting();
        break;
      case "show_image":
        void shelf.receive(message.id, message.mediaType, message.bytes);
        break;
      case "image_missing":
        shelf.markMissing(message.id);
        break;
      case "scroll_to_line":
        growth.drawToLine(message.line);
        scrollToLine(root, message.line);
        reportedLine = readTopLine(root);
        break;
      case "scroll_to_heading":
        growth.drawAll();
        scrollToHeading(root, message.anchor);
        break;
      case "set_font": {
        const { style } = document.documentElement;
        style.setProperty("--font-code", message.family);
        // Every size of the page is in rem, so the root size scales it
        style.fontSize = `${String((message.size_px / DESIGN_SIZE_PX) * 100)}%`;
        break;
      }
      case "set_page_light":
        mfSetPageLight(message.isLight);
        break;
      case "set_contents":
        contents.setShown(message.isShown);
        break;
      case "toggle_contents":
        contents.toggleOpen();
        break;
      case "set_open_entries":
        contents.setOpenEntries(message.idList);
        break;
      case "find_text":
        growth.drawAll();
        mfSend({
          kind: "find_result",
          ...finder.find(message.query, message.direction),
        });
        break;
      case "get_body":
        void mfSendBody();
        break;
    }
  }

  /** Report the target of a link under the pointer or the focus, or that it left. */
  function mfHandleLinkHover(event: Event): void {
    const isLeaving = event.type === "focusout" || event.type === "mouseleave";
    const link =
      !isLeaving && event.target instanceof Element
        ? event.target.closest("a[href]")
        : null;
    const target = link === null ? null : link.getAttribute("href");
    if (target !== hoveredTarget) {
      hoveredTarget = target;
      mfSend({ kind: "link_hovered", target });
    }
  }

  /** Keep a click on a link inside the frame, and report its target. */
  function mfHandleLinkClick(event: MouseEvent): void {
    const link =
      event.target instanceof Element ? event.target.closest("a") : null;
    if (link !== null) {
      event.preventDefault();
      const target = link.getAttribute("href");
      if (target !== null && event.type === "click") {
        mfSend({ kind: "link_clicked", target });
      }
    }
  }

  const isMac = navigator.platform.startsWith("Mac");
  const readModeKey = createModeKeyReader(isMac);

  /** Report a mode or tab shortcut, since the window page never sees a key of this page. */
  function mfHandleKeyDown(event: KeyboardEvent): void {
    const tabKey = readFrameKey(event, isMac);
    if (tabKey !== null) {
      event.preventDefault();
      mfSend({ kind: "tab_key", key: tabKey });
    }
    const verdict = readModeKey(event, performance.now());
    if (verdict.isUsed) {
      event.preventDefault();
    }
    if (verdict.key !== null) {
      mfSend({ kind: "mode_key", key: verdict.key });
    }
  }

  /** Report the first visible line once per frame of the screen. */
  function mfHandleScroll(): void {
    if (isScrollQueued) {
      return;
    }
    isScrollQueued = true;
    requestAnimationFrame(() => {
      isScrollQueued = false;
      contents.noteScroll();
      const line = readTopLine(root);
      if (line !== null && line !== reportedLine) {
        reportedLine = line;
        mfSend({ kind: "scrolled", line });
      }
    });
  }

  root.addEventListener("mouseover", mfHandleLinkHover);
  root.addEventListener("focusin", mfHandleLinkHover);
  root.addEventListener("focusout", mfHandleLinkHover);
  root.addEventListener("mouseleave", mfHandleLinkHover);
  root.addEventListener("click", mfHandleLinkClick);
  root.addEventListener("auxclick", mfHandleLinkClick);
  window.addEventListener("scroll", mfHandleScroll, { passive: true });
  window.addEventListener("keydown", mfHandleKeyDown);
  const end = openFrameEnd({
    viewer: "markdown",
    onMessage: mfHandleMessage,
    ...(options.windowOrigin === undefined
      ? {}
      : { windowOrigin: options.windowOrigin }),
  });
  logger.info("frame_started", {});

  return {
    close: () => {
      root.removeEventListener("mouseover", mfHandleLinkHover);
      root.removeEventListener("focusin", mfHandleLinkHover);
      root.removeEventListener("focusout", mfHandleLinkHover);
      root.removeEventListener("mouseleave", mfHandleLinkHover);
      root.removeEventListener("click", mfHandleLinkClick);
      root.removeEventListener("auxclick", mfHandleLinkClick);
      window.removeEventListener("scroll", mfHandleScroll);
      window.removeEventListener("keydown", mfHandleKeyDown);
      end.close();
      shelf.close();
      contents.close();
    },
  };
}
