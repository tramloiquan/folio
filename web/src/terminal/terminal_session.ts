//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  CoreError,
  CoreManager,
  type CoreStream,
  decodeBase64,
  MAX_KEY_BYTE_COUNT,
  type TerminalMessage,
} from "../bridge_client";
import type { CodeFont } from "../controls";
import { logger as rootLogger } from "../sysconf";
import { OutputFlow } from "./output_flow";
import { controlByte, splitKeyBytes } from "./terminal_keys";
import { type ScreenSize, TerminalScreen } from "./terminal_screen";
import { FONT_FAMILY, FONT_SIZE_PX } from "./terminal_theme";
import {
  endedWords,
  failureWords,
  lostWords,
  terminalTitle,
} from "./terminal_words";
import { loadTerminalLibrary, type TerminalLibrary } from "./xterm_library";

const logger = rootLogger.bind({ src: "src/terminal/terminal_session.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Where the shell is in its life. */
export type TerminalStatus =
  "idle" | "loading" | "starting" | "running" | "ended" | "lost" | "failed";

/** What a component draws. */
export interface TerminalSnapshot {
  readonly status: TerminalStatus;
  readonly title: string;
  /** The sentence about an ended, lost, or failed shell; empty otherwise. */
  readonly note: string;
  /** How many times a program tried to write the clipboard. */
  readonly blockedCount: number;
  /** The full target of the link under the pointer, for the status bar. */
  readonly hoveredAddress: string | null;
}

//////////////////////////////////////////////////////////////////////
// TERMINAL SESSION CLASS
//////////////////////////////////////////////////////////////////////

/** The shell of one window, in its open folder. */
export class TerminalSession {
  readonly #folderNumber: number;
  readonly #isWebglAllowed: boolean;
  #font: CodeFont;
  readonly #listeners = new Set<() => void>();
  #snapshot: TerminalSnapshot = {
    status: "idle",
    title: terminalTitle(null),
    note: "",
    blockedCount: 0,
    hoveredAddress: null,
  };
  #element: HTMLElement | null = null;
  #library: TerminalLibrary | null = null;
  #screen: TerminalScreen | null = null;
  #stream: CoreStream | null = null;
  #terminalNumber: number | null = null;
  #flow = new OutputFlow();
  #generation = 0;
  #sentSize: ScreenSize | null = null;
  #host: string | null = null;
  #isBegun = false;
  #isDisposed = false;

  /**
   * - Starts idle: no library is loaded and no shell runs until a box is given
   *
   * @param folderNumber - the open folder whose machine runs the shell
   * @param isWebglAllowed - false draws with the page's own elements
   * @param font - the font of the screen; that of `terminal_theme.ts` without one
   * @param host - the server of the folder, which the title names before the shell starts, or null for this computer
   * @example
   * Input: new TerminalSession(1, true, undefined, "web-01")
   * Output: a session whose snapshot has the status "idle" and the title "Terminal: web-01"
   */
  constructor(
    folderNumber: number,
    isWebglAllowed = true,
    font: CodeFont = { family: FONT_FAMILY, sizePx: FONT_SIZE_PX },
    host: string | null = null,
  ) {
    this.#folderNumber = folderNumber;
    this.#isWebglAllowed = isWebglAllowed;
    this.#font = font;
    this.#snapshot = { ...this.#snapshot, title: terminalTitle(host) };
  }

  /**
   * - Draws the screen with another font or size; a screen made later gets it too
   * - A new count of rows and columns reaches the shell as any other resize
   *
   * @param font - the new font
   * @example
   * Input: setFont({ family: "monospace", sizePx: 20 }) with a running shell
   * Output: larger letters, and the shell hears the smaller size
   */
  setFont(font: CodeFont): void {
    this.#font = font;
    this.#screen?.setFont(font);
  }

  /**
   * - Calls a function after each change
   *
   * @param listener - the function
   * @returns the function that stops the calls
   * @example
   * Input: const stop = session.subscribe(redraw)
   * Output: redraw runs after each change until stop()
   */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Gives what a component draws; the same object until something changes
   *
   * @returns the snapshot
   * @example
   * Input: session.getSnapshot() before any box
   * Output: { status: "idle", title: "Terminal: This computer", ... }
   */
  getSnapshot = (): TerminalSnapshot => this.#snapshot;

  /**
   * - Shows the screen in a box, and gives it the keyboard, since the
   *   operator opened the terminal tab
   * - The first call loads the library and starts the shell; a later call
   *   moves the screen, with the shell running on
   *
   * @param element - the box of the terminal tab
   * @example
   * Input: session.attach(box)
   * Output: the screen is in the box and the status leaves "idle"
   */
  attach(element: HTMLElement): void {
    this.#element = element;
    if (this.#screen !== null) {
      this.#screen.place(element);
      this.#screen.fit();
      this.#screen.focus();
    } else if (this.#library !== null) {
      void this.#build();
    } else if (!this.#isBegun && !this.#isDisposed) {
      this.#isBegun = true;
      void this.#begin();
    }
  }

  /**
   * - Lets go of a box; the shell, the stream, and the screen stay
   *
   * @param element - the box that `attach` got
   * @example
   * Input: session.detach(box) when the terminal tab closes
   * Output: the shell runs on, and its output is kept
   */
  detach(element: HTMLElement): void {
    if (this.#element === element) {
      this.#element = null;
    }
  }

  /**
   * - Fits the screen to its box; the library then reports a new size, which
   *   goes to the shell
   *
   * @example
   * Input: session.fit() after the box grew
   * Output: the shell gets the new rows and columns
   */
  fit(): void {
    this.#screen?.fit();
  }

  /**
   * - Gives the keyboard to the screen
   *
   * @example
   * Input: session.focus()
   * Output: the next key goes to the shell
   */
  focus(): void {
    this.#screen?.focus();
  }

  /**
   * - Tells whether the keyboard is on the screen
   *
   * @returns whether the next key goes to the shell
   * @example
   * Input: session.isFocused() while the editor has the keyboard
   * Output: false
   */
  isFocused(): boolean {
    return this.#screen?.isFocused() ?? false;
  }

  /**
   * - Sends the byte that `Ctrl` and a letter make, for a key that the menu
   *   took before the page saw it
   *
   * @param letter - one letter
   * @example
   * Input: session.sendControl("b")
   * Output: the shell gets the byte 2
   */
  sendControl(letter: string): void {
    const byte = controlByte(letter);
    if (byte !== null) {
      void this.#sendKeys(Uint8Array.of(byte));
    }
  }

  /**
   * - Gives the text of the screen and the scrollback
   *
   * @returns the text, one line each
   * @example
   * Input: session.getScreenText() after "$ ls" was drawn
   * Output: "$ ls"
   */
  getScreenText(): string {
    return this.#screen?.readText() ?? "";
  }

  /**
   * - Tells whether a program runs in front of the shell, which the
   *   workspace asks before it closes the terminal tab or the window
   * - A shell that does not run has none; a failed call counts as a running
   *   program, so the operator is asked rather than a build lost
   *
   * @returns whether a program runs in front of the shell
   * @example
   * Input: await session.isProgramRunning() while `sleep 300` runs
   * Output: true
   */
  async isProgramRunning(): Promise<boolean> {
    const terminalNumber = this.#terminalNumber;
    let isRunning = false;
    if (this.#snapshot.status === "running" && terminalNumber !== null) {
      try {
        const { answer } = await coreManager.request("is_terminal_busy", {
          terminal_number: terminalNumber,
        });
        isRunning = answer;
      } catch (error: unknown) {
        this.#logCallFailure("terminal_busy_unknown", error);
        // A shell that is gone runs nothing
        isRunning = !(
          error instanceof CoreError && error.failure.kind === "terminal_gone"
        );
      }
    }
    return isRunning;
  }

  /**
   * - Starts a new shell after the old one ended, was lost, or failed to
   *   start, and does nothing while a shell runs or starts
   * - The screen is cleared, and the old stream is closed first
   *
   * @example
   * Input: await session.restart() after "The shell ended"
   * Output: a new stream opens and the status is "starting"
   */
  async restart(): Promise<void> {
    const status = this.#snapshot.status;
    if (status !== "ended" && status !== "lost" && status !== "failed") {
      return;
    }
    const oldStream = this.#stream;
    this.#stream = null;
    this.#generation += 1;
    this.#terminalNumber = null;
    this.#sentSize = null;
    this.#flow = new OutputFlow();
    try {
      await oldStream?.close();
    } catch (error: unknown) {
      logger.warn("terminal_close_failed", { error: String(error) });
    }
    if (this.#screen === null) {
      this.#isBegun = true;
      await this.#begin();
    } else {
      this.#screen.reset();
      this.#screen.setInputEnabled(false);
      await this.#open(this.#screen.fit());
    }
  }

  /**
   * - Ends the shell by closing its stream, and drops the screen
   *
   * @example
   * Input: await session.dispose() when the folder closes
   * Output: the shell ends and the screen is gone
   */
  async dispose(): Promise<void> {
    this.#isDisposed = true;
    this.#generation += 1;
    const oldStream = this.#stream;
    this.#stream = null;
    this.#screen?.dispose();
    this.#screen = null;
    try {
      await oldStream?.close();
    } catch (error: unknown) {
      logger.warn("terminal_close_failed", { error: String(error) });
    }
  }

  /**
   * - Loads the library, then builds the screen when a box exists
   *
   * @example
   * Input: #begin() on the first attach
   * Output: the status is "loading", then "starting"
   */
  async #begin(): Promise<void> {
    this.#setStatus("loading", "");
    try {
      this.#library = await loadTerminalLibrary();
      await this.#build();
    } catch (error: unknown) {
      this.#fail(error);
    }
  }

  /**
   * - Makes the screen in the current box, and opens the stream
   * - Does nothing while the library or the box is missing, or the screen
   *   exists; so `#begin` and `attach` may both call it
   *
   * @example
   * Input: #build() with a box and a loaded library
   * Output: the screen is placed and the stream opens
   */
  async #build(): Promise<void> {
    const library = this.#library;
    const element = this.#element;
    if (
      library === null ||
      element === null ||
      this.#screen !== null ||
      this.#isDisposed
    ) {
      return;
    }
    const screen = new TerminalScreen(
      library,
      {
        onKeys: (bytes) => {
          void this.#sendKeys(bytes);
        },
        onResize: () => {
          void this.#sendSize();
        },
        onClipboardBlocked: () => {
          this.#publish({
            ...this.#snapshot,
            blockedCount: this.#snapshot.blockedCount + 1,
          });
        },
        onOpenAddress: (address) => {
          void this.#openAddress(address);
        },
        onHoverAddress: (address) => {
          this.#publish({ ...this.#snapshot, hoveredAddress: address });
        },
      },
      this.#isWebglAllowed,
      this.#font,
    );
    this.#screen = screen;
    screen.place(element);
    screen.focus();
    await this.#open(screen.fit());
  }

  /**
   * - Opens the stream of the shell at a size, and says "starting"
   *
   * @param size - the rows and columns of the screen
   * @example
   * Input: #open({ rowCount: 13, columnCount: 95 })
   * Output: an open_terminal stream with those numbers
   */
  async #open(size: ScreenSize): Promise<void> {
    this.#generation += 1;
    const generation = this.#generation;
    this.#host = null;
    this.#setStatus("starting", "");
    try {
      this.#sentSize = size;
      const stream = await coreManager.openStream(
        "open_terminal",
        {
          folder_number: this.#folderNumber,
          row_count: size.rowCount,
          column_count: size.columnCount,
        },
        (message) => {
          this.#handleMessage(message, generation);
        },
      );
      if (generation === this.#generation) {
        this.#stream = stream;
      } else {
        // The session was disposed or restarted while the stream opened
        await stream.close();
      }
    } catch (error: unknown) {
      this.#fail(error);
    }
  }

  /**
   * - Takes one message of the stream: starts the shell, draws output, or
   *   notes that the shell ended
   * - Ignores a message of a stream that `restart` has replaced
   *
   * @param message - what the core reported
   * @param generation - the number of the stream that sent it
   * @example
   * Input: { kind: "output", data: "aGk=" }
   * Output: the screen draws "hi"
   */
  #handleMessage(message: TerminalMessage, generation: number): void {
    const screen = this.#screen;
    if (generation !== this.#generation || screen === null) {
      return;
    }
    switch (message.kind) {
      case "started":
        this.#terminalNumber = message.terminal_number;
        this.#host = message.host;
        screen.setInputEnabled(true);
        this.#publish({
          ...this.#snapshot,
          status: "running",
          title: terminalTitle(message.host),
          note: "",
        });
        // The screen may have changed size while the shell was starting
        void this.#sendSize();
        break;
      case "output":
        this.#flow.received();
        void this.#draw(screen, decodeBase64(message.data), generation);
        break;
      case "exited":
        screen.setInputEnabled(false);
        this.#setStatus("ended", endedWords(message.exit_code));
        break;
      case "connection_lost":
        screen.setInputEnabled(false);
        this.#setStatus("lost", lostWords(this.#host));
        break;
    }
  }

  /**
   * - Draws output, then confirms it when a batch is full or no message waits
   *
   * @param screen - the screen of the shell that sent it
   * @param bytes - the output
   * @param generation - the stream it came from
   * @example
   * Input: #draw(screen, bytes, 1) with 8 drawn and none confirmed
   * Output: confirm_terminal_output with message_count 8
   */
  async #draw(
    screen: TerminalScreen,
    bytes: Uint8Array,
    generation: number,
  ): Promise<void> {
    await screen.write(bytes);
    // A restart made a new count and a new shell, which this output is not of
    if (generation !== this.#generation) {
      return;
    }
    const terminalNumber = this.#terminalNumber;
    const count = this.#flow.drawn();
    if (count > 0 && terminalNumber !== null) {
      await this.#confirm(terminalNumber, count);
    }
  }

  /**
   * - Tells the core that output was drawn, so it may push more
   *
   * @param terminalNumber - the shell
   * @param messageCount - how many messages were drawn since the last call
   * @example
   * Input: #confirm(7, 8)
   * Output: confirm_terminal_output { terminal_number: 7, message_count: 8 }
   */
  async #confirm(terminalNumber: number, messageCount: number): Promise<void> {
    try {
      await coreManager.request("confirm_terminal_output", {
        terminal_number: terminalNumber,
        message_count: messageCount,
      });
    } catch (error: unknown) {
      this.#logCallFailure("terminal_confirm_failed", error);
    }
  }

  /**
   * - Sends keys to the shell, in pieces the core takes
   * - Starts every piece before any later key, so the order of the keys holds
   * - Drops the keys while no shell runs
   *
   * @param bytes - what was typed or pasted
   * @example
   * Input: #sendKeys(bytes of "ls\r")
   * Output: one send_terminal_keys call with those bytes
   */
  async #sendKeys(bytes: Uint8Array): Promise<void> {
    const terminalNumber = this.#terminalNumber;
    if (this.#snapshot.status !== "running" || terminalNumber === null) {
      return;
    }
    try {
      await Promise.all(
        splitKeyBytes(bytes, MAX_KEY_BYTE_COUNT).map((piece) =>
          coreManager.request(
            "send_terminal_keys",
            { terminal_number: terminalNumber },
            piece,
          ),
        ),
      );
    } catch (error: unknown) {
      this.#logCallFailure("terminal_keys_failed", error);
    }
  }

  /**
   * - Tells the shell the size of the screen when it changed since the last
   *   time the shell was told
   *
   * @example
   * Input: #sendSize() after the screen grew to 30 rows
   * Output: resize_terminal with row_count 30
   */
  async #sendSize(): Promise<void> {
    const terminalNumber = this.#terminalNumber;
    const size = this.#screen?.size();
    const sent = this.#sentSize;
    if (
      this.#snapshot.status !== "running" ||
      terminalNumber === null ||
      size === undefined ||
      (sent?.rowCount === size.rowCount &&
        sent.columnCount === size.columnCount)
    ) {
      return;
    }
    this.#sentSize = size;
    try {
      await coreManager.request("resize_terminal", {
        terminal_number: terminalNumber,
        row_count: size.rowCount,
        column_count: size.columnCount,
      });
    } catch (error: unknown) {
      this.#logCallFailure("terminal_resize_failed", error);
    }
  }

  /**
   * - Asks the core to open an address outside Folio, after a click on a link
   *
   * @param address - a web address from the output
   * @example
   * Input: #openAddress("https://example.com")
   * Output: open_address { address: "https://example.com" }
   */
  async #openAddress(address: string): Promise<void> {
    try {
      await coreManager.request("open_address", { address });
    } catch (error: unknown) {
      this.#logCallFailure("terminal_open_address_failed", error);
    }
  }

  /**
   * - Logs a failed call; a `terminal_gone` answer only means the shell ended
   *
   * @param event - the name of the log line
   * @param error - what the call threw
   * @example
   * Input: #logCallFailure("terminal_keys_failed", new CoreError({ kind: "terminal_gone" }))
   * Output: a warning, no error
   */
  #logCallFailure(event: string, error: unknown): void {
    const isGone =
      error instanceof CoreError && error.failure.kind === "terminal_gone";
    if (isGone) {
      logger.warn(event, { reason: "terminal_gone" });
    } else {
      logger.error(event, { error: String(error) });
    }
  }

  /**
   * - Turns a failed start into the state the terminal tab shows
   *
   * @param error - what the call threw
   * @example
   * Input: #fail(new CoreError({ kind: "not_connected" }))
   * Output: status "failed" with a sentence in `note`
   */
  #fail(error: unknown): void {
    logger.error("terminal_start_failed", { error: String(error) });
    this.#screen?.setInputEnabled(false);
    this.#setStatus("failed", failureWords(error));
  }

  /**
   * - Changes the status and its sentence
   *
   * @param status - the new status
   * @param note - the sentence, or empty
   * @example
   * Input: #setStatus("ended", "The shell ended.")
   * Output: listeners run with the new snapshot
   */
  #setStatus(status: TerminalStatus, note: string): void {
    this.#publish({ ...this.#snapshot, status, note });
  }

  /**
   * - Replaces the snapshot and tells the listeners
   *
   * @param snapshot - the new snapshot
   * @example
   * Input: #publish({ ...snapshot, blockedCount: 1 })
   * Output: every listener runs once
   */
  #publish(snapshot: TerminalSnapshot): void {
    this.#snapshot = snapshot;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
