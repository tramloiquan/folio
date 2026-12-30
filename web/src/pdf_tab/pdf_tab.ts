//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreError, CoreManager } from "../bridge_client";
import type { FindCount } from "../editor";
import {
  type FramePlace,
  type FromFrame,
  MAX_QUERY_CHARS,
  type TabKey,
  type ToFrame,
} from "../frame_link";
import { logger as rootLogger } from "../sysconf";

import { loadPdf } from "./pdf_load";
import {
  describeLoadFailure,
  describeReason,
  NO_TEXT_SENTENCE,
  pickFileName,
  showHiddenMarks,
} from "./pdf_words";

const logger = rootLogger.bind({ src: "src/pdf_tab/pdf_tab.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** A local file opens quicker than this, so its panel never flashes. */
const LOADING_PANEL_DELAY_MS = 300;

/** The most matches the frame counts; the count shows with a plus once it is reached. */
const MAX_FOUND_COUNT = 10_000;

/** A find bar that was never opened. */
const EMPTY_FIND: PdfFindState = {
  isOpen: false,
  query: "",
  count: null,
  message: null,
  focusRequest: 0,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** How far the file is on its way to the pages. */
export type PdfLoadState =
  | {
      readonly status: "loading";
      readonly isSlow: boolean;
      readonly readByteCount: number;
      readonly byteCount: number;
    }
  | { readonly status: "opening" }
  | { readonly status: "ready" }
  | { readonly status: "cancelled" }
  | { readonly status: "locked" }
  | { readonly status: "damaged" }
  | { readonly status: "failed"; readonly message: string };

/** The find bar over the pages. */
export interface PdfFindState {
  readonly isOpen: boolean;
  readonly query: string;
  /** What was found; null while there is nothing to say. */
  readonly count: FindCount | null;
  /** The sentence for a file with no text, or null. */
  readonly message: string | null;
  /** Grows each time the field should take the focus. */
  readonly focusRequest: number;
}

/** A line over the pages. */
export interface PdfNotice {
  readonly tone: "amber" | "red";
  readonly message: string;
}

/** What a screen shows of a tab. */
export interface PdfSnapshot {
  readonly load: PdfLoadState;
  /** The page at the top of the view, from 1; 0 before the file opens. */
  readonly pageNumber: number;
  /** The pages of the file; 0 before the file opens. */
  readonly pageCount: number;
  readonly zoomPercent: number;
  readonly isFitWidth: boolean;
  readonly find: PdfFindState;
  readonly notice: PdfNotice | null;
  /** Grows each time the page field should take the focus. */
  readonly pageFocusRequest: number;
}

/** What the workspace gives to make a tab. */
export interface PdfTabOptions {
  readonly folderNumber: number;
  /** The path in the folder, with `/` between the names. */
  readonly path: string;
  /** Show one line of news in the status bar. */
  readonly onStatus: (message: string) => void;
  /** Step through the recent tabs, asked for with the focus inside the pages. */
  readonly onTabKey: (key: TabKey) => void;
  /** Another address and origin of the frame, for a test only. */
  readonly framePlace?: FramePlace;
}

/** What the view gives the tab to reach its frame. */
export interface FrameHandle {
  send(message: ToFrame<"pdf">): void;
  focus(): void;
}

/** The place in the file that a new frame gets back. */
interface Restore {
  readonly pageNumber: number;
  readonly zoomPercent: number;
  readonly isFitWidth: boolean;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** One PDF tab: its load, its place in the file, its find, and its commands. */
export class PdfTab {
  readonly title: string;
  readonly folderNumber: number;
  readonly path: string;
  readonly framePlace: FramePlace | undefined;

  readonly #options: Readonly<PdfTabOptions>;
  readonly #listeners = new Set<() => void>();
  #snapshot: PdfSnapshot = {
    load: { status: "loading", isSlow: false, readByteCount: 0, byteCount: 0 },
    pageNumber: 0,
    pageCount: 0,
    zoomPercent: 100,
    isFitWidth: true,
    find: EMPTY_FIND,
    notice: null,
    pageFocusRequest: 0,
  };
  #frame: FrameHandle | null = null;
  #bytes: ArrayBuffer | null = null;
  #controller: AbortController | null = null;
  #restore: Restore | null = null;
  #isStarted = false;
  #isClosed = false;
  #isCopying = false;

  /**
   * - Starts with nothing loaded; `start` begins the load
   *
   * @param options - the file, and what the status bar and the tabs do
   * @example
   * Input: new PdfTab({ folderNumber: 1, path: "docs/a.pdf", onStatus, onTabKey })
   * Output: a tab titled "a.pdf" whose load is "loading"
   */
  constructor(options: Readonly<PdfTabOptions>) {
    this.#options = options;
    this.folderNumber = options.folderNumber;
    this.path = options.path;
    this.title = pickFileName(options.path);
    this.framePlace = options.framePlace;
  }

  /**
   * - Gives what a screen shows; the same object until something changes
   *
   * @returns the load, the place in the file, the find bar, and the notice
   * @example
   * Input: getSnapshot() of a new tab
   * Output: { load: { status: "loading", ... }, pageNumber: 0, ... }
   */
  readonly getSnapshot = (): PdfSnapshot => this.#snapshot;

  /**
   * - Runs a function after each change of the snapshot
   *
   * @param listener - what to run
   * @returns what stops it
   * @example
   * Input: subscribe(draw), then zoomIn()
   * Output: draw runs when the frame reports the new zoom
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Begins the load once; later calls do nothing, so a view that mounts
   *   again never loads the file a second time
   *
   * @example
   * Input: start() twice
   * Output: one load_pdf stream
   */
  start(): void {
    if (!this.#isStarted && !this.#isClosed) {
      this.#isStarted = true;
      void this.#run();
    }
  }

  /**
   * - Stops the load and shows that it was stopped
   *
   * @example
   * Input: cancel() with 12 of 40 MB read
   * Output: the stream is closed and the panel says the load was cancelled
   */
  cancel(): void {
    const controller = this.#controller;
    if (controller !== null && !controller.signal.aborted) {
      controller.abort(new Error("the load was cancelled"));
      this.#publish({ load: { status: "cancelled" } });
    }
  }

  /**
   * - Loads again after a stop or a failure, and does nothing in any other state
   *
   * @example
   * Input: retry() after "cancelled"
   * Output: a new load starts from the first byte
   */
  retry(): void {
    const { status } = this.#snapshot.load;
    const isStopped = status === "cancelled" || status === "failed";
    if (this.#controller === null && isStopped) {
      this.#isStarted = false;
      this.#bytes = null;
      this.#restore = null;
      this.start();
    }
  }

  /**
   * - Stops a load and lets go of the file, when the tab closes
   *
   * @example
   * Input: close() while loading
   * Output: the stream is closed and the bytes are gone
   */
  close(): void {
    this.#isClosed = true;
    this.#controller?.abort(new Error("the tab was closed"));
    this.#bytes = null;
    this.#frame = null;
  }

  /**
   * - Connects the frame of the view on the screen
   * - Hands the file to it at once when the file is here, together with the
   *   place that the operator had reached
   *
   * @param frame - what reaches the frame
   * @returns what disconnects it
   * @example
   * Input: attachFrame(frame) after the load ended
   * Output: frame.send({ kind: "show_pdf", bytes })
   */
  attachFrame(frame: FrameHandle): () => void {
    this.#frame = frame;
    if (this.#bytes !== null) {
      this.#sendFile(frame);
    }
    return () => {
      if (this.#frame === frame) {
        this.#frame = null;
      }
    };
  }

  /**
   * - Takes a message that passed the gate of the frame link
   * - None of the kinds starts a call to the core
   *
   * @param message - what the frame said
   * @example
   * Input: hearFrame({ kind: "view_changed", pageNumber: 3, zoomPercent: 120, isFitWidth: false })
   * Output: the toolbar shows "3 of 24" and 120%
   */
  hearFrame(message: FromFrame<"pdf">): void {
    switch (message.kind) {
      case "ready":
        break;
      case "opened":
        this.#hearOpened(message.pageCount);
        break;
      case "not_opened":
        this.#publish({ load: { status: message.problem } });
        break;
      case "view_changed":
        this.#publish({
          pageNumber: message.pageNumber,
          zoomPercent: message.zoomPercent,
          isFitWidth: message.isFitWidth,
        });
        break;
      case "find_result":
        this.#hearFindResult(message);
        break;
      case "copied":
        if (message.isWhole) {
          this.#options.onStatus("Copied");
        } else {
          this.showNotice({
            tone: "amber",
            message:
              "Some of the selected pages were not read yet, so only part of the text was copied. Copy again to get all of it.",
          });
        }
        break;
      case "tab_key":
        this.runTabKey(message.key);
        break;
      case "failed":
        this.showNotice({
          tone: "red",
          message: showHiddenMarks(message.message),
        });
        break;
    }
  }

  /**
   * - Passes a step through the recent tabs to the workspace, which holds them
   *
   * @param key - the step
   * @example
   * Input: runTabKey("next_tab")
   * Output: onTabKey("next_tab")
   */
  runTabKey(key: TabKey): void {
    this.#options.onTabKey(key);
  }

  /**
   * - Jumps to a page, held between 1 and the page count
   *
   * @param pageNumber - the page
   * @example
   * Input: goToPage(99) in a file of 24 pages
   * Output: the frame goes to page 24
   */
  goToPage(pageNumber: number): void {
    const { pageCount } = this.#snapshot;
    if (this.#snapshot.load.status === "ready" && pageCount > 0) {
      const held = Math.min(Math.max(1, Math.trunc(pageNumber)), pageCount);
      this.#send({ kind: "go_to_page", pageNumber: held });
    }
  }

  /**
   * - Asks the page field to take the focus
   *
   * @example
   * Input: focusPageField() from the menu Go to Page
   * Output: the field takes the focus and selects its text
   */
  focusPageField(): void {
    this.#publish({ pageFocusRequest: this.#snapshot.pageFocusRequest + 1 });
  }

  /**
   * - Goes to the next stop of the zoom
   *
   * @example
   * Input: zoomIn() at 100%
   * Output: the frame reports a larger zoom
   */
  zoomIn(): void {
    this.#changeZoom("in");
  }

  /**
   * - Goes to the stop before
   *
   * @example
   * Input: zoomOut() at 100%
   * Output: the frame reports a smaller zoom
   */
  zoomOut(): void {
    this.#changeZoom("out");
  }

  /**
   * - Fits the pages to the width, which is also how a file opens
   *
   * @example
   * Input: fitWidth() at 200%
   * Output: the frame reports isFitWidth true
   */
  fitWidth(): void {
    this.#changeZoom("fit_width");
  }

  /**
   * - Opens the find bar once the file shows, and has the frame read the
   *   pages, so a scan with no text is known at once
   *
   * @example
   * Input: openFind() on a scanned file
   * Output: the bar opens and says "This PDF has no text to find"
   */
  openFind(): void {
    const { find, load } = this.#snapshot;
    if (load.status === "ready") {
      this.#publish({
        find: { ...find, isOpen: true, focusRequest: find.focusRequest + 1 },
      });
      this.#sendFind(find.query, "next");
    }
  }

  /**
   * - Finds another text
   *
   * @param query - the text
   * @example
   * Input: changeFind("folio")
   * Output: the frame marks every match, and the first is in view
   */
  changeFind(query: string): void {
    const { find } = this.#snapshot;
    this.#publish({ find: { ...find, query, count: null } });
    this.#sendFind(query, query === "" ? "clear" : "next");
  }

  /**
   * - Moves to the next match
   *
   * @example
   * Input: findNext() on "1 of 3"
   * Output: "2 of 3"
   */
  findNext(): void {
    const { query } = this.#snapshot.find;
    if (query !== "") {
      this.#sendFind(query, "next");
    }
  }

  /**
   * - Moves to the match before
   *
   * @example
   * Input: findPrevious() on "1 of 3"
   * Output: "3 of 3"
   */
  findPrevious(): void {
    const { query } = this.#snapshot.find;
    if (query !== "") {
      this.#sendFind(query, "previous");
    }
  }

  /**
   * - Closes the find bar, removes its marks, and gives the pages the focus
   *
   * @example
   * Input: closeFind() with the bar open
   * Output: no bar and no marks
   */
  closeFind(): void {
    const { find } = this.#snapshot;
    if (find.isOpen) {
      this.#sendFind("", "clear");
      this.#publish({
        find: { ...find, isOpen: false, count: null, message: null },
      });
      this.#frame?.focus();
    }
  }

  /**
   * - Gives the pages the focus, so the keys of reading work
   *
   * @example
   * Input: focusPages()
   * Output: Page Down scrolls the pages
   */
  focusPages(): void {
    this.#frame?.focus();
  }

  /**
   * - Opens the file itself in the web browser; the core reads it again for a
   *   remote file, so the tab sends no bytes
   * - Is the entry point of the button and the menu, so a failure ends here as
   *   a notice
   * - Does nothing while a call is under way
   *
   * @returns once the browser has the file, or the notice says why not
   * @example
   * Input: await openInBrowser()
   * Output: the core got open_pdf_in_browser, and onStatus("Opened in browser")
   */
  async openInBrowser(): Promise<void> {
    if (this.#isCopying) {
      return;
    }
    this.#isCopying = true;
    this.showNotice(null);
    try {
      await coreManager.request("open_pdf_in_browser", {
        folder_number: this.folderNumber,
        path: this.path,
      });
      this.#options.onStatus("Opened in browser");
    } catch (error) {
      logger.warn("pdf_not_opened_in_browser", { path: this.path, error });
      this.showNotice({
        tone: "red",
        message: `The PDF could not be opened in the browser: ${describeReason(error)}. Try again.`,
      });
    } finally {
      this.#isCopying = false;
    }
  }

  /**
   * - Shows a line over the pages, or takes it away
   *
   * @param notice - the line, or null
   * @example
   * Input: showNotice(null)
   * Output: the notice bar is gone
   */
  showNotice(notice: PdfNotice | null): void {
    const current = this.#snapshot.notice;
    const isSame =
      current?.tone === notice?.tone && current?.message === notice?.message;
    if (!isSame) {
      this.#publish({ notice });
    }
  }

  /**
   * - Loads the file, and is the entry point of the load, so a failure ends
   *   here as a state of the panel
   * - Shows the progress panel only after a short delay
   *
   * @returns once the load ended in any way
   * @example
   * Input: #run() of a file that is gone
   * Output: the load is { status: "failed", message: "Folio could not load this file: not found." }
   */
  async #run(): Promise<void> {
    const controller = new AbortController();
    this.#controller = controller;
    this.#publish({
      load: {
        status: "loading",
        isSlow: false,
        readByteCount: 0,
        byteCount: 0,
      },
      notice: null,
    });
    const slowTimer = setTimeout(() => {
      const { load } = this.#snapshot;
      if (load.status === "loading") {
        this.#publish({ load: { ...load, isSlow: true } });
      }
    }, LOADING_PANEL_DELAY_MS);
    try {
      const bytes = await loadPdf({
        folderNumber: this.folderNumber,
        path: this.path,
        signal: controller.signal,
        onProgress: (readByteCount, byteCount) => {
          const { load } = this.#snapshot;
          if (load.status === "loading") {
            this.#publish({ load: { ...load, readByteCount, byteCount } });
          }
        },
      });
      this.#bytes = bytes;
      this.#publish({ load: { status: "opening" } });
      if (this.#frame !== null) {
        this.#sendFile(this.#frame);
      }
    } catch (error) {
      // A stop of the operator is no failure, and its state is already shown
      if (!controller.signal.aborted) {
        logger.warn("pdf_not_loaded", { path: this.path, error });
        const isDamaged =
          error instanceof CoreError && error.failure.kind === "not_a_pdf";
        this.#publish({
          load: isDamaged
            ? { status: "damaged" }
            : { status: "failed", message: describeLoadFailure(error) },
        });
      }
    } finally {
      clearTimeout(slowTimer);
      if (this.#controller === controller) {
        this.#controller = null;
      }
    }
  }

  /**
   * - Gives a frame a copy of the file, and remembers the place that the
   *   operator had reached, which the frame gets back once it has opened
   *
   * @param frame - the frame
   * @example
   * Input: #sendFile(frame) with the file at page 5 and 150%
   * Output: show_pdf now, and set_zoom and go_to_page after the frame says opened
   */
  #sendFile(frame: FrameHandle): void {
    const { load, pageNumber, zoomPercent, isFitWidth } = this.#snapshot;
    if (this.#bytes !== null) {
      this.#restore =
        load.status === "ready"
          ? { pageNumber, zoomPercent, isFitWidth }
          : null;
      // The frame takes the buffer itself, so each frame gets its own copy
      frame.send({ kind: "show_pdf", bytes: this.#bytes.slice(0) });
    }
  }

  /**
   * - Takes the answer `opened`: the file shows, the old place comes back, and
   *   an open find bar starts to read the pages
   *
   * @param pageCount - the pages of the file
   * @example
   * Input: #hearOpened(24)
   * Output: the toolbar shows "of 24"
   */
  #hearOpened(pageCount: number): void {
    const restore = this.#restore;
    this.#restore = null;
    this.#publish({ load: { status: "ready" }, pageCount });
    if (restore !== null) {
      if (!restore.isFitWidth) {
        this.#send({ kind: "set_zoom", zoomPercent: restore.zoomPercent });
      }
      if (restore.pageNumber > 1) {
        this.#send({
          kind: "go_to_page",
          pageNumber: Math.min(restore.pageNumber, pageCount),
        });
      }
    }
    const { find } = this.#snapshot;
    if (find.isOpen) {
      this.#sendFind(find.query, "next");
    }
  }

  /**
   * - Keeps what the frame found, or says that the file has no text
   *
   * @param message - the result of the frame
   * @example
   * Input: #hearFindResult({ kind: "find_result", count: 3, index: 1, progress: "done" })
   * Output: the bar says "1 of 3"
   */
  #hearFindResult(
    message: Extract<FromFrame<"pdf">, { kind: "find_result" }>,
  ): void {
    const { find } = this.#snapshot;
    if (!find.isOpen) {
      return;
    }
    if (message.progress === "no_text") {
      this.#publish({
        find: { ...find, count: null, message: NO_TEXT_SENTENCE },
      });
    } else {
      // While it still reads, a count of nothing says nothing yet
      const hasNews =
        find.query !== "" && (message.count > 0 || message.progress === "done");
      this.#publish({
        find: {
          ...find,
          message: null,
          count: hasNews
            ? {
                total: message.count,
                index: message.index,
                isCut: message.count >= MAX_FOUND_COUNT,
              }
            : null,
        },
      });
    }
  }

  /**
   * - Asks the frame for a zoom, once the file shows
   *
   * @param change - the step
   * @example
   * Input: #changeZoom("in")
   * Output: change_zoom to the frame
   */
  #changeZoom(change: "in" | "out" | "fit_width"): void {
    if (this.#snapshot.load.status === "ready") {
      this.#send({ kind: "change_zoom", change });
    }
  }

  /**
   * - Sends a text to find, cut to the size the frame link allows
   *
   * @param query - the text
   * @param direction - what to do with it
   * @example
   * Input: #sendFind("folio", "next")
   * Output: find_text to the frame
   */
  #sendFind(query: string, direction: "next" | "previous" | "clear"): void {
    this.#send({
      kind: "find_text",
      query: query.slice(0, MAX_QUERY_CHARS),
      direction,
    });
  }

  /**
   * - Sends a message to the frame when there is one
   *
   * @param message - the message
   * @example
   * Input: #send({ kind: "go_to_page", pageNumber: 3 })
   * Output: the frame scrolls to page 3
   */
  #send(message: ToFrame<"pdf">): void {
    this.#frame?.send(message);
  }

  /**
   * - Gives the listeners a new snapshot with these parts changed
   *
   * @param change - the parts that change
   * @example
   * Input: #publish({ pageNumber: 3 })
   * Output: every listener runs, and getSnapshot() holds page 3
   */
  #publish(change: Partial<PdfSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
