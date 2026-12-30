//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CodeFont } from "../controls";
import {
  type BlockHeight,
  type BlockPlace,
  type FramePlace,
  type FromFrame,
  MAX_BLOCK_COUNT,
  MAX_QUERY_CHARS,
  type NotebookBlockContent,
  type NotebookBoxState,
  type NotebookOutput,
  openFrame,
  type TabEnd,
  type TabKey,
} from "../frame_link";
import { ImageFeed } from "../markdown_tab";

import { listMovedPlaces, type NotebookLayout } from "./cell_layout";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** One click opens one thing. */
const MIN_LINK_GAP_MS = 500;

/** The second click of a double click comes within this time; the first one moved the focus out of the frame. */
const DOUBLE_CLICK_MS = 1_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a tab hears from its frame. */
export interface NotebookFrameListener {
  readonly onHeights: (heights: readonly BlockHeight[]) => void;
  readonly onCellClick: (
    key: string,
    isDouble: boolean,
    hasSelection: boolean,
    isInBox: boolean,
  ) => void;
  readonly onBoxChange: (key: string, state: NotebookBoxState) => void;
  readonly onBoxEscape: (key: string) => void;
  readonly onLinkClick: (target: string) => void;
  readonly onLinkHover: (target: string | null) => void;
  readonly onTabKey: (key: TabKey) => void;
  readonly onFailed: (message: string) => void;
}

/** What Find looks for, or null while nothing is looked for. */
export type MarkRequest = {
  readonly query: string;
  readonly isMatchCase: boolean;
  readonly isRegex: boolean;
} | null;

/** What makes the frame of a tab. */
export interface NotebookPageFrameOptions {
  readonly container: HTMLElement;
  readonly title: string;
  readonly folderNumber: number;
  readonly path: string;
  readonly font: CodeFont | undefined;
  /** Give every block as it is now, asked for each time the frame says `ready`. */
  readonly readBlocks: () => ReadonlyMap<string, NotebookBlockContent>;
  /** Give the output box state that the tab kept for a block, or undefined. */
  readonly readBox: (key: string) => NotebookBoxState | undefined;
  /** Give what Find looks for now, asked for each time the frame says `ready`. */
  readonly readMark: () => MarkRequest;
  readonly listener: NotebookFrameListener;
  /** Another address and origin, for a test only. */
  readonly place?: FramePlace | undefined;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The frame of one notebook while its cells are on the screen. */
export class NotebookPageFrame {
  readonly #options: Readonly<NotebookPageFrameOptions>;
  readonly #end: TabEnd<"notebook">;
  readonly #images: ImageFeed;
  /** The blocks that the frame holds. */
  readonly #keySet = new Set<string>();
  /** The newest place of every cell, and the ones the frame has. */
  #placeList: readonly BlockPlace[] = [];
  #sentPlaces: readonly BlockPlace[] = [];
  #view = { top: 0, height: 0 };
  #font: CodeFont | undefined;
  #linkMs = Number.NEGATIVE_INFINITY;
  #click = { key: "", ms: Number.NEGATIVE_INFINITY };

  /**
   * - Puts the frame into its container; the blocks go to it once it is ready
   *
   * @param options - the container, the file, what reads its blocks, and who listens
   * @example
   * Input: new NotebookPageFrame({ container, title, folderNumber: 1, path: "a.ipynb", readBlocks, listener })
   * Output: an empty frame in the container
   */
  constructor(options: Readonly<NotebookPageFrameOptions>) {
    this.#options = options;
    this.#font = options.font;
    this.#images = new ImageFeed({
      folderNumber: options.folderNumber,
      path: options.path,
      send: (message) => {
        this.#end.send(message);
      },
    });
    this.#end = openFrame({
      viewer: "notebook",
      container: options.container,
      title: options.title,
      onMessage: (message) => {
        this.#receive(message);
      },
      ...(options.place === undefined ? {} : { place: options.place }),
    });
  }

  /**
   * - Adds a block, or replaces what it holds
   * - Does nothing before the frame is ready, since it gets every block then
   *
   * @param key - the key of its cell
   * @param content - what it holds
   * @example
   * Input: putBlock("a1", { type: "markdown", text: "# Hi", attachments: [] })
   * Output: the frame draws the heading at the place of the cell
   */
  putBlock(key: string, content: NotebookBlockContent): void {
    if (this.#end.isReady()) {
      this.#sendBlock(key, content);
      if (!this.#keySet.has(key)) {
        this.#keySet.add(key);
        // The frame forgets the place of a block that goes, so a new one gets it again
        this.#sentPlaces = this.#sentPlaces.filter(
          (place) => place.key !== key,
        );
        this.#sendPlaces();
      }
    }
  }

  /**
   * - Adds one output to the block of a running cell, so a long output is not
   *   sent again with each line
   * - Does nothing for a block that the frame does not have yet
   *
   * @param key - the key of its cell
   * @param output - the output
   * @example
   * Input: appendOutput("a1", { type: "stream", name: "stdout", text: "epoch 3\n" })
   * Output: the line stands under the ones before it
   */
  appendOutput(key: string, output: NotebookOutput): void {
    if (this.#end.isReady() && this.#keySet.has(key)) {
      this.#end.send({ kind: "append_output", key, output });
    }
  }

  /**
   * - Takes a block away
   *
   * @param key - the key of its cell
   * @example
   * Input: removeBlock("a1")
   * Output: the drawing of the cell is gone
   */
  removeBlock(key: string): void {
    if (this.#keySet.delete(key)) {
      this.#end.send({ kind: "remove_block", key });
    }
  }

  /**
   * - Gives the places of all blocks; only the ones that moved are sent
   *
   * @param layout - where the cells stand
   * @example
   * Input: place(layout) after a cell grew by one line
   * Output: the frame gets the places of the blocks under it
   */
  place(layout: NotebookLayout): void {
    this.#placeList = layout.placeList;
    if (this.#end.isReady()) {
      this.#sendPlaces();
    }
  }

  /**
   * - Tells which part of the scroll area is on the screen
   *
   * @param top - its first px
   * @param height - its height
   * @example
   * Input: setView(1200, 800)
   * Output: the frame draws the blocks from 400 to 2,800 px
   */
  setView(top: number, height: number): void {
    const next = {
      top: Math.max(0, Math.round(top)),
      height: Math.max(0, Math.round(height)),
    };
    const isSame =
      next.top === this.#view.top && next.height === this.#view.height;
    this.#view = next;
    if (!isSame && this.#end.isReady()) {
      this.#end.send({ kind: "set_view", ...next });
    }
  }

  /**
   * - Draws with another font and size, also after the frame loaded again
   *
   * @param font - the font of the settings
   * @example
   * Input: setFont({ family: "monospace", sizePx: 20 })
   * Output: the outputs and the Markdown cells are larger
   */
  setFont(font: CodeFont): void {
    this.#font = font;
    if (this.#end.isReady()) {
      this.#sendFont();
    }
  }

  /**
   * - Marks what Find looks for in the drawn Markdown cells, or takes the marks away
   *
   * @param request - what it looks for, or null
   * @example
   * Input: markText({ query: "load", isMatchCase: false, isRegex: false })
   * Output: every "load" in a drawn Markdown cell has a mark
   */
  markText(request: MarkRequest): void {
    if (this.#end.isReady()) {
      const { query, isMatchCase, isRegex } = request ?? {
        query: "",
        isMatchCase: false,
        isRegex: false,
      };
      this.#end.send({
        kind: "mark_text",
        query: query.slice(0, MAX_QUERY_CHARS),
        isMatchCase,
        isRegex,
      });
    }
  }

  /**
   * - Removes the frame, and ends the pictures it waits for
   *
   * @example
   * Input: close()
   * Output: the frame is gone, and no message of it is heard
   */
  close(): void {
    this.#images.close();
    this.#end.close();
    this.#options.listener.onLinkHover(null);
  }

  /**
   * - Sends the font of the settings, when there is one
   *
   * @example
   * Input: #sendFont() with a font of 16 px
   * Output: the frame gets { kind: "set_font", family, size_px: 16 }
   */
  #sendFont(): void {
    if (this.#font !== undefined) {
      const { family, sizePx } = this.#font;
      this.#end.send({ kind: "set_font", family, size_px: sizePx });
    }
  }

  /**
   * - Sends the places that the frame does not have yet, in lists that pass its gate
   *
   * @example
   * Input: #sendPlaces() after place()
   * Output: the frame gets place_blocks with the moved blocks, or nothing
   */
  #sendPlaces(): void {
    const moved = listMovedPlaces(this.#sentPlaces, this.#placeList);
    this.#sentPlaces = this.#placeList;
    for (let from = 0; from < moved.length; from += MAX_BLOCK_COUNT) {
      this.#end.send({
        kind: "place_blocks",
        places: moved.slice(from, from + MAX_BLOCK_COUNT),
      });
    }
  }

  /**
   * - Sends one block with the output box state that the tab kept for it
   *
   * @param key - the key of its cell
   * @param content - what it holds
   * @example
   * Input: #sendBlock("a1", outputs) for a cell whose box was scrolled
   * Output: the frame gets put_block with box { top: 400, isFollowing: false, isExpanded: false }
   */
  #sendBlock(key: string, content: NotebookBlockContent): void {
    const box = this.#options.readBox(key);
    this.#end.send({
      kind: "put_block",
      key,
      content,
      ...(box === undefined ? {} : { box }),
    });
  }

  /**
   * - Sends everything a frame needs that just started, or that loaded again
   *
   * @example
   * Input: #sendAll() at the first `ready`
   * Output: the font, the view, every block, and every place
   */
  #sendAll(): void {
    this.#keySet.clear();
    this.#sendFont();
    this.#end.send({ kind: "set_view", ...this.#view });
    for (const [key, content] of this.#options.readBlocks()) {
      this.#keySet.add(key);
      this.#sendBlock(key, content);
    }
    this.#sentPlaces = [];
    this.#sendPlaces();
    this.markText(this.#options.readMark());
  }

  /**
   * - Tells whether the operator acts in the frame now: it has the focus, and
   *   the page has the user activation that no script can fake
   *
   * @returns whether they do
   * @example
   * Input: #isOperatorActive() right after a click on an output
   * Output: true
   */
  #isOperatorActive(): boolean {
    const isActive =
      "userActivation" in navigator ? navigator.userActivation.isActive : true;
    return isActive && document.activeElement === this.#end.element;
  }

  /**
   * - Judges one message of the frame, which is untrusted; none of them can
   *   change a cell or run one
   *
   * @param message - a message that passed the gate of the channel
   * @example
   * Input: { kind: "cell_clicked", key: "a1", isDouble: false, hasSelection: false } with no click before
   * Output: nothing happens
   */
  #receive(message: FromFrame<"notebook">): void {
    const { listener } = this.#options;
    const nowMs = performance.now();
    switch (message.kind) {
      case "ready":
        this.#sendAll();
        break;
      case "block_heights":
        listener.onHeights(message.heights);
        break;
      case "cell_clicked": {
        const { key, isDouble, hasSelection, isInBox } = message;
        const isSecond =
          isDouble &&
          this.#click.key === key &&
          nowMs - this.#click.ms <= DOUBLE_CLICK_MS;
        if (isSecond || this.#isOperatorActive()) {
          this.#click = { key, ms: nowMs };
          listener.onCellClick(key, isDouble, hasSelection, isInBox);
        }
        break;
      }
      case "box_changed":
        if (this.#keySet.has(message.key)) {
          const { top, isFollowing, isExpanded } = message;
          listener.onBoxChange(message.key, { top, isFollowing, isExpanded });
        }
        break;
      case "box_escaped":
        if (
          this.#keySet.has(message.key) &&
          document.activeElement === this.#end.element
        ) {
          listener.onBoxEscape(message.key);
        }
        break;
      case "link_hovered":
        listener.onLinkHover(message.target);
        break;
      case "link_clicked":
        if (
          this.#isOperatorActive() &&
          nowMs - this.#linkMs >= MIN_LINK_GAP_MS
        ) {
          this.#linkMs = nowMs;
          listener.onLinkClick(message.target);
        }
        break;
      case "image_wanted":
        this.#images.request(message.id, message.path);
        break;
      case "tab_key":
        if (document.activeElement === this.#end.element) {
          listener.onTabKey(message.key);
        }
        break;
      case "failed":
        listener.onFailed(message.message);
        break;
    }
  }
}
