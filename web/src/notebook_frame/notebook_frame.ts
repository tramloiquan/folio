//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type FromFrame,
  openFrameEnd,
  readFrameKey,
  type ToFrame,
} from "../frame_link";
import {
  addPageFonts,
  createFormulaMemory,
  createImageShelf,
  PAGE_STYLE_TEXT,
} from "../markdown_frame";
import { logger as rootLogger } from "../sysconf";

import type { FrameBlockContent } from "./block_content";
import { createBlockLayer } from "./block_layer";
import { drawMarkdownBlock } from "./cell_markdown";
import notebookStyleText from "./notebook_page.css?inline";
import { drawOutputs } from "./output_drawing";
import { boxOf } from "./output_box";

const logger = rootLogger.bind({ src: "src/notebook_frame/notebook_frame.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The one sentence of a failure, which `web/frame_link` allows up to 500 characters. */
const MAX_FAILURE_CHARS = 300;

/** The font size at which the page is drawn as designed. */
const DESIGN_SIZE_PX = 14;

/** The height of a line of output at the design size, in px. */
const DESIGN_LINE_PX = 20;

/** Characters that mean something in a regular expression. */
const SPECIAL_PATTERN = /[\\^$.*+?()[\]{}|/]/g;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a test or the entry passes to start the frame. */
export interface StartNotebookFrameOptions {
  /** The element that holds every block. */
  readonly root: HTMLElement;
  /** Another origin of the window page, for a test only. */
  readonly windowOrigin?: string | undefined;
}

/** A running frame. */
export interface NotebookFrame {
  /** Stop listening, empty every block, and let go of the pictures. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the one sentence of a failure for the window page, cut to its
 *   size limit
 *
 * @param error - what was thrown
 * @returns the sentence
 * @example
 * Input: failureOf(new Error("boom"))
 * Output: "A part of the notebook could not be drawn: boom"
 */
function failureOf(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `A part of the notebook could not be drawn: ${reason}`.slice(
    0,
    MAX_FAILURE_CHARS,
  );
}

//////////////////////////////////////////////////////////////////////
// START NOTEBOOK FRAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts the look and the typefaces on the page, opens the frame end, and
 *   passes each message of the window page to the blocks, the pictures, or
 *   the font
 * - Reports the block a click fell in, the target of a link under the
 *   pointer or the focus and of a clicked link, and the shortcut of the
 *   recent tabs; no message of it can run a cell
 *
 * @param options - the root of the page, and the origin of a test window page
 * @returns a handle that stops the frame
 * @throws an `Error` from `openFrameEnd` when the page is not inside a frame
 * @example
 * Input: startNotebookFrame({ root: document.querySelector("main") })
 * Output: a NotebookFrame, and the window page receives { kind: "ready" }
 */
export function startNotebookFrame(
  options: Readonly<StartNotebookFrameOptions>,
): NotebookFrame {
  const { root } = options;
  const style = document.createElement("style");
  style.textContent = `${PAGE_STYLE_TEXT}\n${notebookStyleText}`;
  document.head.append(style);
  addPageFonts();

  const formulas = createFormulaMemory();
  let hoveredTarget: string | null = null;

  /** Send a message to the window page, which `end` takes once it is open. */
  function nfSend(message: FromFrame<"notebook">): void {
    end.send(message);
  }

  /** Log a failure and report it, so a crafted output cannot leave the frame silent. */
  function nfFail(event: string, error: unknown): void {
    logger.error(event, { message: failureOf(error) });
    nfSend({ kind: "failed", message: failureOf(error) });
  }

  const shelf = createImageShelf(
    (id, path) => {
      nfSend({ kind: "image_wanted", id, path });
    },
    (change) => {
      change();
    },
  );

  /** Draw what one block holds into its host, as a Markdown block or as outputs. */
  async function nfDrawBlock(
    host: HTMLElement,
    content: FrameBlockContent,
    isCurrent: () => boolean,
  ): Promise<void> {
    const tools = { shelf, formulas, isCurrent };
    try {
      if (content.type === "markdown") {
        await drawMarkdownBlock(host, content.text, content.attachments, tools);
      } else {
        await drawOutputs(host, content, tools);
      }
    } catch (error: unknown) {
      const note = document.createElement("p");
      note.className = "nb-note";
      note.setAttribute("data-icon", "info");
      note.textContent = failureOf(error);
      host.append(note);
      nfFail("block_not_drawn", error);
    }
  }

  const layer = createBlockLayer({
    root,
    draw: nfDrawBlock,
    onHeights: (heights) => {
      nfSend({ kind: "block_heights", heights: [...heights] });
    },
    onBox: (key, state) => {
      nfSend({ kind: "box_changed", key, ...state });
    },
  });

  /** Make the pattern of what Find looks for, or null when there is nothing to mark. */
  function nfPatternOf(
    request: Extract<ToFrame<"notebook">, { readonly kind: "mark_text" }>,
  ): RegExp | null {
    const { query, isMatchCase, isRegex } = request;
    const source = isRegex ? query : query.replace(SPECIAL_PATTERN, "\\$&");
    return query === ""
      ? null
      : new RegExp(source, isMatchCase ? "gmu" : "gimu");
  }

  /** Answer one message of the window page. */
  function nfHandleMessage(message: ToFrame<"notebook">): void {
    try {
      switch (message.kind) {
        case "put_block":
          layer.put(message.key, message.content, message.box);
          break;
        case "append_output":
          layer.append(message.key, message.output);
          break;
        case "remove_block":
          layer.remove(message.key);
          break;
        case "place_blocks":
          layer.place(message.places);
          break;
        case "set_view":
          layer.setView(message.top, message.height);
          break;
        case "mark_text":
          layer.setMark(nfPatternOf(message));
          break;
        case "set_font": {
          const { style: rootStyle } = document.documentElement;
          const scale = message.size_px / DESIGN_SIZE_PX;
          rootStyle.setProperty("--font-code", message.family);
          // Every size of the page is in rem, so the root size scales it
          rootStyle.fontSize = `${String(scale * 100)}%`;
          layer.setLineHeight(DESIGN_LINE_PX * scale);
          break;
        }
        case "show_image":
          void shelf.receive(message.id, message.mediaType, message.bytes);
          break;
        case "image_missing":
          shelf.markMissing(message.id);
          break;
      }
    } catch (error: unknown) {
      nfFail("message_not_handled", error);
    }
  }

  /** Give the link that an event of the page fell on, or null. */
  function nfLinkOf(event: Event): Element | null {
    return event.target instanceof Element ? event.target.closest("a") : null;
  }

  /** Tell whether a click fell on the button of an output box, or in a box that scrolls, where the focus stays for the keys of the box. */
  function nfIsInKeyBox(event: MouseEvent): boolean {
    const box =
      event.target instanceof Node && layer.boxKeyOf(event.target) !== null
        ? boxOf(event.target)
        : null;
    return (
      box !== null &&
      (box.hasAttribute("tabindex") || box.classList.contains("nb-box-button"))
    );
  }

  /** Report the block a click or a double click fell in, and whether text is selected. */
  function nfHandleClick(event: MouseEvent): void {
    const key =
      event.target instanceof Node && nfLinkOf(event) === null
        ? layer.keyOf(event.target)
        : null;
    if (key !== null) {
      nfSend({
        kind: "cell_clicked",
        key,
        isDouble: event.type === "dblclick",
        hasSelection: getSelection()?.isCollapsed === false,
        isInBox: nfIsInKeyBox(event),
      });
    }
  }

  /** Report the target of a link under the pointer or the focus, or that it left. */
  function nfHandleLinkHover(event: Event): void {
    const isLeaving = event.type === "focusout" || event.type === "mouseleave";
    const target = isLeaving
      ? null
      : (nfLinkOf(event)?.getAttribute("href") ?? null);
    if (target !== hoveredTarget) {
      hoveredTarget = target;
      nfSend({ kind: "link_hovered", target });
    }
  }

  /** Keep a click on a link inside the frame, and report its target. */
  function nfHandleLinkClick(event: MouseEvent): void {
    const link = nfLinkOf(event);
    if (link !== null) {
      event.preventDefault();
      const target = link.getAttribute("href");
      if (target !== null && event.type === "click") {
        nfSend({ kind: "link_clicked", target });
      }
    }
  }

  /** Report a step through the recent tabs or a command of Ubuntu, since the window page never sees a key of this page, and `Escape` in an output box. */
  function nfHandleKeyDown(event: KeyboardEvent): void {
    const isMac = navigator.platform.startsWith("Mac");
    const tabKey = readFrameKey(event, isMac);
    if (tabKey !== null) {
      event.preventDefault();
      nfSend({ kind: "tab_key", key: tabKey });
    } else if (event.key === "Escape" && event.target instanceof Node) {
      const boxKey = layer.boxKeyOf(event.target);
      if (boxKey !== null) {
        event.preventDefault();
        nfSend({ kind: "box_escaped", key: boxKey });
      }
    }
  }

  const stopper = new AbortController();
  const { signal } = stopper;
  root.addEventListener("click", nfHandleClick, { signal });
  root.addEventListener("dblclick", nfHandleClick, { signal });
  root.addEventListener("mouseover", nfHandleLinkHover, { signal });
  root.addEventListener("focusin", nfHandleLinkHover, { signal });
  root.addEventListener("focusout", nfHandleLinkHover, { signal });
  root.addEventListener("mouseleave", nfHandleLinkHover, { signal });
  root.addEventListener("click", nfHandleLinkClick, { signal });
  root.addEventListener("auxclick", nfHandleLinkClick, { signal });
  window.addEventListener("keydown", nfHandleKeyDown, { signal });
  const end = openFrameEnd({
    viewer: "notebook",
    onMessage: nfHandleMessage,
    ...(options.windowOrigin === undefined
      ? {}
      : { windowOrigin: options.windowOrigin }),
  });
  logger.info("frame_started", {});

  return {
    close: () => {
      stopper.abort();
      end.close();
      layer.close();
      shelf.close();
    },
  };
}
