//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CodeFont } from "../controls";
import {
  type FramePlace,
  type FromFrame,
  MAX_BLOCK_COUNT,
  openFrame,
  type TabEnd,
  type TabKey,
} from "../frame_link";
import type { PageContentsState } from "../markdown_tab";

import type { CellReading } from "./cell_layout";
import type { NotebookCell } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a tab hears from its contents frame. */
export interface ContentsFrameListener {
  readonly onState: (state: PageContentsState) => void;
  readonly onOpenEntries: (idList: readonly string[]) => void;
  readonly onHeading: (key: string, index: number) => void;
  readonly onTabKey: (key: TabKey) => void;
  readonly onFailed: (message: string) => void;
}

/** What makes the contents frame of a tab. */
export interface ContentsPageFrameOptions {
  readonly container: HTMLElement;
  readonly title: string;
  readonly font: CodeFont | undefined;
  readonly isShown: boolean;
  readonly hasRoom: boolean;
  /** The entries that the tab had open. */
  readonly openEntryList: readonly string[];
  readonly listener: ContentsFrameListener;
  /** Another address and origin, for a test only. */
  readonly place?: FramePlace | undefined;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The contents frame of one notebook while its cells are on the screen. */
export class ContentsPageFrame {
  readonly #options: Readonly<ContentsPageFrameOptions>;
  readonly #end: TabEnd<"contents">;
  /** The Markdown cells that the frame has, in their order. */
  #cells: readonly { readonly key: string; readonly text: string }[] = [];
  #reading: CellReading | null = null;

  /**
   * - Puts the frame into its container and tells it all but the cells, which
   *   wait with the rest until it is ready
   *
   * @param options - the container, the choice, the room, the open entries, and who listens
   * @example
   * Input: new ContentsPageFrame({ container, title, isShown: true, hasRoom: true, openEntryList: [], listener })
   * Output: a clear frame, which lists nothing yet
   */
  constructor(options: Readonly<ContentsPageFrameOptions>) {
    this.#options = options;
    this.#end = openFrame({
      viewer: "contents",
      container: options.container,
      title: options.title,
      onMessage: (message) => {
        this.#receive(message);
      },
      ...(options.place === undefined ? {} : { place: options.place }),
    });
    if (options.font !== undefined) {
      this.setFont(options.font);
    }
    this.setRoom(options.hasRoom);
    this.setShown(options.isShown);
    this.#end.send({
      kind: "set_open_entries",
      idList: [...options.openEntryList],
    });
  }

  /**
   * - Gives the frame the Markdown cells, when one of them or their order
   *   changed, so typing in a code cell sends nothing
   *
   * @param cellList - all cells of the notebook
   * @example
   * Input: showCells(the cells after a Markdown cell moved up)
   * Output: the frame gets show_cells with the new order
   */
  showCells(cellList: readonly NotebookCell[]): void {
    const cells = cellList
      .filter(({ kind }) => kind === "markdown")
      .slice(0, MAX_BLOCK_COUNT)
      .map(({ key, source }) => ({ key, text: source }));
    const isSame =
      cells.length === this.#cells.length &&
      cells.every(({ key, text }, index) => {
        const known = this.#cells[index];
        return known?.key === key && known.text === text;
      });
    if (!isSame) {
      this.#cells = cells;
      this.#end.send({ kind: "show_cells", cells });
    }
  }

  /**
   * - Stands the list beside the cells when there is room, or not
   *
   * @param isShown - the choice of the settings
   * @example
   * Input: setShown(false)
   * Output: the frame keeps its list for the panel
   */
  setShown(isShown: boolean): void {
    this.#end.send({ kind: "set_contents", isShown });
  }

  /**
   * - Tells whether there is room beside the cells; an open panel closes when
   *   the column takes its place
   *
   * @param hasRoom - whether there is
   * @example
   * Input: setRoom(true) with the panel open
   * Output: the panel is closed, and the column shows
   */
  setRoom(hasRoom: boolean): void {
    this.#end.send({ kind: "set_room", hasRoom });
  }

  /**
   * - Draws the list with another font and size
   *
   * @param font - the font of the settings
   * @example
   * Input: setFont({ family: "monospace", sizePx: 20 })
   * Output: the entries are larger
   */
  setFont(font: CodeFont): void {
    const { family, sizePx } = font;
    this.#end.send({ kind: "set_font", family, size_px: sizePx });
  }

  /**
   * - Opens the panel with the focus in it, or closes it
   *
   * @example
   * Input: toggle() with the panel closed
   * Output: the entry of the heading being read has the focus
   */
  toggle(): void {
    this.#end.element.focus();
    this.#end.send({ kind: "toggle_contents" });
  }

  /**
   * - Marks the heading being read, when it is another one
   *
   * @param reading - where the operator reads
   * @example
   * Input: mark({ key: "a1", count: 1, line: null }) twice
   * Output: the frame gets one mark_heading
   */
  mark(reading: CellReading): void {
    const last = this.#reading;
    if (
      last?.key !== reading.key ||
      last.count !== reading.count ||
      last.line !== reading.line
    ) {
      this.#reading = reading;
      this.#end.send({ kind: "mark_heading", ...reading });
    }
  }

  /**
   * - Tells whether the frame has the focus
   *
   * @returns whether it does
   * @example
   * Input: hasFocus() right after toggle()
   * Output: true
   */
  hasFocus(): boolean {
    return document.activeElement === this.#end.element;
  }

  /**
   * - Removes the frame
   *
   * @example
   * Input: close()
   * Output: the frame is gone, and no message of it is heard
   */
  close(): void {
    this.#end.close();
  }

  /**
   * - Judges one message of the frame, which is untrusted; a chosen heading
   *   counts only while the operator is in the frame, and can only choose a cell
   *
   * @param message - a message that passed the gate of the channel
   * @example
   * Input: { kind: "heading_chosen", key: "a1", index: 0 } while a code cell has the focus
   * Output: nothing happens
   */
  #receive(message: FromFrame<"contents">): void {
    const { listener } = this.#options;
    switch (message.kind) {
      case "ready":
        break;
      case "contents_changed": {
        const { count, hasRoom, isOpen } = message;
        listener.onState({ count, hasRoom, isOpen });
        break;
      }
      case "open_entries_changed":
        listener.onOpenEntries(message.idList);
        break;
      case "heading_chosen":
        if (this.hasFocus()) {
          listener.onHeading(message.key, message.index);
        }
        break;
      case "tab_key":
        if (this.hasFocus()) {
          listener.onTabKey(message.key);
        }
        break;
      case "failed":
        listener.onFailed(message.message);
        break;
    }
  }
}
