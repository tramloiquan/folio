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
  cleanPageHtml,
  createFormulaMemory,
  createPageContents,
  drawFormulas,
  listPageHeadings,
  PAGE_STYLE_TEXT,
  renderMarkdown,
} from "../markdown_frame";
import { logger as rootLogger } from "../sysconf";

import contentsStyleText from "./contents_page.css?inline";

const logger = rootLogger.bind({ src: "src/notebook_frame/contents_frame.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The one sentence of a failure, which `web/frame_link` allows up to 500 characters. */
const MAX_FAILURE_CHARS = 300;

/** The font size at which the list is drawn as designed. */
const DESIGN_SIZE_PX = 14;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a test or the entry passes to start the contents. */
export interface StartContentsFrameOptions {
  /** The hidden element that holds the headings. */
  readonly root: HTMLElement;
  /** Another origin of the window page, for a test only. */
  readonly windowOrigin?: string | undefined;
}

/** The running contents. */
export interface ContentsFrame {
  /** Stop listening. */
  close(): void;
}

/** The headings of one cell, made from this text. */
interface CellHeadings {
  readonly text: string;
  readonly headings: readonly HTMLElement[];
}

/** Which heading an element of the root is. */
interface HeadingPlace {
  /** The place of its cell among the Markdown cells. */
  readonly cellIndex: number;
  readonly key: string;
  /** Its place among the headings of the cell. */
  readonly index: number;
  /** Its line in the source of the cell, counted from 1. */
  readonly line: number;
}

//////////////////////////////////////////////////////////////////////
// START CONTENTS FRAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the one sentence of a failure for the window page, cut to its
 *   size limit
 *
 * @param error - what was thrown
 * @returns the sentence
 * @example
 * Input: scfFailureOf(new Error("boom"))
 * Output: "The contents could not be drawn: boom"
 */
function scfFailureOf(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `The contents could not be drawn: ${reason}`.slice(
    0,
    MAX_FAILURE_CHARS,
  );
}

/**
 * - Shows the contents of a notebook: the headings of its Markdown cells go
 *   into a hidden root, as if they were the run of one page, and the list of
 *   the Markdown page stands over them
 * - The window page tells the room, where the operator reads, and which cells
 *   there are, and hears which heading was chosen
 *
 * @param options - the hidden root, and the origin of a test window page
 * @returns a handle that stops the frame
 * @throws an `Error` from `openFrameEnd` when the page is not inside a frame
 * @example
 * Input: startContentsFrame({ root: document.querySelector("main") })
 * Output: a ContentsFrame, and the window page receives { kind: "ready" }
 */
export function startContentsFrame(
  options: Readonly<StartContentsFrameOptions>,
): ContentsFrame {
  const { root } = options;
  const style = document.createElement("style");
  style.textContent = `${PAGE_STYLE_TEXT}\n${contentsStyleText}`;
  document.head.append(style);
  addPageFonts();

  const formulas = createFormulaMemory();
  // Formulas are drawn in the page only, so the headings of a changed cell wait here for theirs
  const stage = document.createElement("div");
  stage.hidden = true;
  document.body.append(stage);
  let cellMap: ReadonlyMap<string, CellHeadings> = new Map();
  let placeMap = new Map<HTMLElement, HeadingPlace>();
  let waiting: ToFrame<"contents"> | null = null;
  let isDrawing = false;
  let hasRoom = false;
  // Held until the first cells are drawn, since a count of 0 before that says nothing
  let heldState: FromFrame<"contents"> | null = null;
  let hasDrawn = false;
  let reading: Extract<
    ToFrame<"contents">,
    { readonly kind: "mark_heading" }
  > | null = null;

  /** Send a message to the window page, which `end` takes once it is open. */
  function scfSend(message: FromFrame<"contents">): void {
    end.send(message);
  }

  /** Read the headings of one cell, each with an id of its own, its pictures as words, and its formulas drawn. */
  async function scfReadCell(key: string, text: string): Promise<CellHeadings> {
    const cell = document.createElement("div");
    cell.append(cleanPageHtml(renderMarkdown(text, { isCell: true }).html));
    const headings = listPageHeadings(cell);
    for (const [index, heading] of headings.entries()) {
      const anchor = heading.id === "" ? `h${String(index)}` : heading.id;
      // The same heading may stand in two cells, and an entry stays open by its id when its cell moves
      heading.id = `${key}:${anchor}`;
      for (const image of heading.querySelectorAll("img")) {
        image.replaceWith(image.alt);
      }
    }
    if (headings.some((one) => one.querySelector("[data-formula]") !== null)) {
      const holder = document.createElement("div");
      holder.append(...headings);
      stage.append(holder);
      await drawFormulas(
        holder,
        { bySource: formulas.bySource, byPlace: new Map() },
        (change) => {
          change();
        },
      );
      holder.remove();
    }
    return { text, headings };
  }

  /** Read the cells whose text changed, and put the headings of all of them into the root in their order. */
  async function scfDrawCells(
    cells: readonly { readonly key: string; readonly text: string }[],
  ): Promise<void> {
    const before = cellMap;
    const list = await Promise.all(
      cells.map(async ({ key, text }) => {
        const known = before.get(key);
        const cell =
          known?.text === text ? known : await scfReadCell(key, text);
        return [key, cell] as const;
      }),
    );
    cellMap = new Map(list);
    placeMap = new Map();
    for (const [cellIndex, [key, { headings }]] of list.entries()) {
      for (const [index, heading] of headings.entries()) {
        const line = Number(heading.getAttribute("data-line") ?? 1);
        placeMap.set(heading, { cellIndex, key, index, line });
      }
    }
    // With no title band, so the list holds every heading 1
    root.replaceChildren(...placeMap.keys());
    contents.refresh();
    if (!hasDrawn && heldState !== null) {
      scfSend(heldState);
    }
    hasDrawn = true;
  }

  /** Show the newest cells that wait, until none waits; the entry point of the drawing. */
  async function scfDrawWaiting(): Promise<void> {
    isDrawing = true;
    while (waiting?.kind === "show_cells") {
      const { cells } = waiting;
      waiting = null;
      try {
        await scfDrawCells(cells);
      } catch (error: unknown) {
        logger.error("contents_not_drawn", { message: scfFailureOf(error) });
        scfSend({ kind: "failed", message: scfFailureOf(error) });
      }
    }
    isDrawing = false;
  }

  /** Give the last heading that the operator has read past, or null above the first one. */
  function scfReadCurrent(): HTMLElement | null {
    const { key, count, line } = reading ?? { key: null, count: 0, line: null };
    const cellIndex = key === null ? -1 : [...cellMap.keys()].indexOf(key);
    let current: HTMLElement | null = null;
    for (const [heading, place] of placeMap) {
      const isPassed =
        place.cellIndex < cellIndex ||
        (place.cellIndex === cellIndex &&
          (line === null ? place.index < count : place.line <= line));
      current = isPassed ? heading : current;
    }
    return current;
  }

  /** Answer one message of the window page. */
  function scfHandleMessage(message: ToFrame<"contents">): void {
    switch (message.kind) {
      case "show_cells":
        waiting = message;
        if (!isDrawing) {
          void scfDrawWaiting();
        }
        break;
      case "set_contents":
        contents.setShown(message.isShown);
        break;
      case "set_room":
        hasRoom = message.hasRoom;
        contents.noteRoom();
        break;
      case "toggle_contents":
        contents.toggleOpen();
        break;
      case "set_open_entries":
        contents.setOpenEntries(message.idList);
        break;
      case "mark_heading":
        reading = message;
        contents.noteScroll();
        break;
      case "set_font": {
        const { style: rootStyle } = document.documentElement;
        rootStyle.setProperty("--font-code", message.family);
        // Every size of the list is in rem, so the root size scales it
        rootStyle.fontSize = `${String((message.size_px / DESIGN_SIZE_PX) * 100)}%`;
        break;
      }
    }
  }

  /** Report a step through the recent tabs or a command of Ubuntu, since the window page never sees a key of this page. */
  function scfHandleKeyDown(event: KeyboardEvent): void {
    const key = readFrameKey(event, navigator.platform.startsWith("Mac"));
    if (key !== null) {
      event.preventDefault();
      scfSend({ kind: "tab_key", key });
    }
  }

  const contents = createPageContents({
    root,
    firstView: "top_levels",
    onChange: (state) => {
      heldState = { kind: "contents_changed", ...state };
      if (hasDrawn) {
        scfSend(heldState);
      }
    },
    onOpenChange: (idList) => {
      scfSend({ kind: "open_entries_changed", idList: [...idList] });
    },
    place: {
      hasRoom: () => hasRoom,
      readCurrent: scfReadCurrent,
      goTo: (heading) => {
        const place = placeMap.get(heading);
        if (place !== undefined) {
          const { key, index } = place;
          scfSend({ kind: "heading_chosen", key, index });
        }
      },
    },
  });
  window.addEventListener("keydown", scfHandleKeyDown);
  const end = openFrameEnd({
    viewer: "contents",
    onMessage: scfHandleMessage,
    ...(options.windowOrigin === undefined
      ? {}
      : { windowOrigin: options.windowOrigin }),
  });
  logger.info("contents_started", {});

  return {
    close: () => {
      window.removeEventListener("keydown", scfHandleKeyDown);
      end.close();
      contents.close();
      stage.remove();
    },
  };
}
