//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { FitAddon } from "@xterm/addon-fit";
import type { IDisposable, Terminal } from "@xterm/xterm";

import type { CodeFont } from "../controls";
import { logger as rootLogger } from "../sysconf";
import { mirrorStyleElements } from "./style_mirror";
import { binaryToBytes, classifyKey, cleanPaste } from "./terminal_keys";
import {
  DEFAULT_COLUMN_COUNT,
  DEFAULT_ROW_COUNT,
  LINE_HEIGHT,
  MIN_CONTRAST_RATIO,
  SCROLLBACK_LINE_COUNT,
  TERMINAL_THEME,
} from "./terminal_theme";
import type { TerminalLibrary } from "./xterm_library";

const logger = rootLogger.bind({ src: "src/terminal/terminal_screen.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The escape sequence that writes or asks for the clipboard. */
const CLIPBOARD_OSC_NUMBER = 52;

/** The primary mouse button, which presses a link. */
const PRIMARY_BUTTON = 0;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the screen tells its owner. */
export interface ScreenEvents {
  readonly onKeys: (bytes: Uint8Array) => void;
  readonly onResize: (rowCount: number, columnCount: number) => void;
  readonly onClipboardBlocked: () => void;
  readonly onOpenAddress: (address: string) => void;
  readonly onHoverAddress: (address: string | null) => void;
}

/** The rows and columns of the screen. */
export interface ScreenSize {
  readonly rowCount: number;
  readonly columnCount: number;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether the web view can draw with WebGL 2, which the renderer needs
 * - Gives the test context back at once, since a page holds only a few
 *
 * @returns whether a WebGL 2 context can be made
 * @example
 * Input: hasWebgl() in Chromium
 * Output: true
 */
function hasWebgl(): boolean {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("webgl2");
  context?.getExtension("WEBGL_lose_context")?.loseContext();
  return context !== null;
}

/**
 * - Tells whether an address is a web address, which is all a click may open
 *
 * @param address - the target of a link
 * @returns whether it starts with `http:` or `https:`
 * @example
 * Input: isWebAddress("javascript:alert(1)")
 * Output: false
 */
function isWebAddress(address: string): boolean {
  return /^https?:\/\//i.test(address);
}

//////////////////////////////////////////////////////////////////////
// TERMINAL SCREEN CLASS
//////////////////////////////////////////////////////////////////////

/** The screen of one shell, with its guards against hostile output. */
export class TerminalScreen {
  readonly #terminal: Terminal;
  readonly #fitAddon: FitAddon;
  readonly #events: ScreenEvents;
  readonly #library: TerminalLibrary;
  readonly #isWebglAllowed: boolean;
  readonly #isMac: boolean;
  readonly #disposableList: IDisposable[] = [];
  #stopMirror: (() => void) | null = null;
  #isOpen = false;

  /**
   * - Makes the library's terminal with the colors, font, and limits of the
   *   design, and the guards against hostile output
   * - Draws nothing until `place` gives it a box
   *
   * @param library - the loaded classes of the library
   * @param events - what the screen tells its owner
   * @param isWebglAllowed - false draws with the page's own elements
   * @param font - the font of the screen
   * @example
   * Input: new TerminalScreen(library, events, true, font)
   * Output: a screen that has no box yet
   */
  constructor(
    library: TerminalLibrary,
    events: ScreenEvents,
    isWebglAllowed: boolean,
    font: CodeFont,
  ) {
    this.#library = library;
    this.#events = events;
    this.#isWebglAllowed = isWebglAllowed;
    this.#isMac = navigator.userAgent.includes("Mac");
    this.#terminal = new library.Terminal({
      cols: DEFAULT_COLUMN_COUNT,
      cursorBlink: false,
      disableStdin: true,
      fontFamily: font.family,
      fontSize: font.sizePx,
      fontWeight: "400",
      fontWeightBold: "600",
      lineHeight: LINE_HEIGHT,
      minimumContrastRatio: MIN_CONTRAST_RATIO,
      // A right-click opens nothing in Folio, and leaves the selection as it is
      rightClickSelectsWord: false,
      rows: DEFAULT_ROW_COUNT,
      scrollback: SCROLLBACK_LINE_COUNT,
      theme: TERMINAL_THEME,
      // A link written by a program opens only as a web address, on a click
      linkHandler: {
        allowNonHttpProtocols: false,
        activate: (event, text) => {
          this.#openAddress(event, text);
        },
        hover: (_event, text) => {
          events.onHoverAddress(text);
        },
        leave: () => {
          events.onHoverAddress(null);
        },
      },
    });
    this.#fitAddon = new library.FitAddon();
    this.#terminal.loadAddon(this.#fitAddon);
    this.#terminal.loadAddon(
      new library.WebLinksAddon(
        (event, address) => {
          this.#openAddress(event, address);
        },
        {
          hover: (_event, text) => {
            events.onHoverAddress(text);
          },
          leave: () => {
            events.onHoverAddress(null);
          },
        },
      ),
    );
    this.#guardClipboard();
    this.#guardKeys();
  }

  /**
   * - Puts the screen into a box
   * - The first time it opens the screen, guards its pastes, and picks the
   *   renderer; later it moves the screen into the new box
   *
   * @param element - the box of the terminal tab
   * @example
   * Input: screen.place(box)
   * Output: the screen is a child of the box
   */
  place(element: HTMLElement): void {
    if (this.#isOpen && this.#terminal.element !== undefined) {
      element.append(this.#terminal.element);
    } else {
      this.#isOpen = true;
      this.#terminal.open(element);
      this.#guardPaste();
      this.#loadRenderer();
    }
  }

  /**
   * - Fits the screen to its box
   *
   * @returns the rows and columns after the fit
   * @example
   * Input: screen.fit() in a box of 800 by 300 px
   * Output: { rowCount: 13, columnCount: 95 }
   */
  fit(): ScreenSize {
    this.#fitAddon.fit();
    return this.size();
  }

  /**
   * - Draws with another font or size, and fits the cells to the box again
   *
   * @param font - the new font
   * @returns the rows and columns that fit now; the old ones while the box is hidden
   * @example
   * Input: screen.setFont({ family: "monospace", sizePx: 20 })
   * Output: larger letters, and fewer rows and columns
   */
  setFont(font: CodeFont): ScreenSize {
    this.#terminal.options.fontFamily = font.family;
    this.#terminal.options.fontSize = font.sizePx;
    return this.fit();
  }

  /**
   * - Gives the size of the screen now
   *
   * @returns the rows and columns
   * @example
   * Input: screen.size() on a new screen
   * Output: { rowCount: 24, columnCount: 80 }
   */
  size(): ScreenSize {
    return { rowCount: this.#terminal.rows, columnCount: this.#terminal.cols };
  }

  /**
   * - Draws bytes, and settles once the library has parsed them
   *
   * @param bytes - output of the shell
   * @returns a promise that settles when the bytes are drawn
   * @example
   * Input: await screen.write(new TextEncoder().encode("hi\r\n"))
   * Output: the screen shows "hi"
   */
  write(bytes: Uint8Array): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#terminal.write(bytes, resolve);
    });
  }

  /**
   * - Clears the screen, the scrollback, and every mode a program set
   *
   * @example
   * Input: screen.reset() while a program holds the alternate screen
   * Output: an empty normal screen
   */
  reset(): void {
    this.#terminal.reset();
  }

  /**
   * - Lets keys and pastes in, or keeps them out
   *
   * @param isEnabled - whether the shell can take input
   * @example
   * Input: screen.setInputEnabled(false) after the shell ended
   * Output: a key press sends nothing
   */
  setInputEnabled(isEnabled: boolean): void {
    this.#terminal.options.disableStdin = !isEnabled;
  }

  /**
   * - Gives the keyboard to the screen
   *
   * @example
   * Input: screen.focus()
   * Output: the next key goes to the shell
   */
  focus(): void {
    this.#terminal.focus();
  }

  /**
   * - Tells whether the keyboard is on the screen
   *
   * @returns whether the focused element is inside the screen
   * @example
   * Input: screen.isFocused() after screen.focus()
   * Output: true
   */
  isFocused(): boolean {
    return this.#terminal.element?.contains(document.activeElement) === true;
  }

  /**
   * - Gives the text of the screen and the scrollback, one line each, with no
   *   empty lines at the end
   *
   * @returns the text
   * @example
   * Input: screen.readText() after "hi" was drawn
   * Output: "hi"
   */
  readText(): string {
    const buffer = this.#terminal.buffer.active;
    const lineList: string[] = [];
    for (let row = 0; row < buffer.length; row += 1) {
      lineList.push(buffer.getLine(row)?.translateToString(true) ?? "");
    }
    return lineList.join("\n").trimEnd();
  }

  /**
   * - Lets go of the library's terminal, the style sheets, and the listeners
   *
   * @example
   * Input: screen.dispose()
   * Output: the screen is gone from its box
   */
  dispose(): void {
    this.#stopMirror?.();
    this.#stopMirror = null;
    for (const disposable of this.#disposableList) {
      disposable.dispose();
    }
    this.#terminal.dispose();
  }

  /**
   * - Opens a link only when the press was the primary button, and the target
   *   is a web address
   *
   * @param event - the mouse event of the click
   * @param address - the target of the link
   * @example
   * Input: #openAddress(clickOnLink, "https://example.com")
   * Output: onOpenAddress("https://example.com")
   */
  #openAddress(event: MouseEvent, address: string): void {
    if (event.button === PRIMARY_BUTTON && isWebAddress(address)) {
      this.#events.onOpenAddress(address);
    }
  }

  /**
   * - Drops the escape sequence that writes or asks for the clipboard
   * - Returning `true` tells the library that the sequence is handled, so it
   *   does nothing else with it
   *
   * @example
   * Input: output with "\x1b]52;c;aGk=\x07"
   * Output: onClipboardBlocked(), and nothing reaches the clipboard
   */
  #guardClipboard(): void {
    this.#disposableList.push(
      this.#terminal.parser.registerOscHandler(CLIPBOARD_OSC_NUMBER, () => {
        this.#events.onClipboardBlocked();
        return true;
      }),
    );
  }

  /**
   * - Turns what the library sends into bytes for the owner, keeps the keys
   *   of the system from the shell, and copies on `Ctrl+Shift+C`
   *
   * @example
   * Input: the key "a"
   * Output: onKeys of the byte 97
   */
  #guardKeys(): void {
    const encoder = new TextEncoder();
    this.#disposableList.push(
      this.#terminal.onData((data) => {
        this.#events.onKeys(encoder.encode(data));
      }),
      this.#terminal.onBinary((data) => {
        this.#events.onKeys(binaryToBytes(data));
      }),
      this.#terminal.onResize(({ rows, cols }) => {
        this.#events.onResize(rows, cols);
      }),
    );
    this.#terminal.attachCustomKeyEventHandler((event) => {
      const action = classifyKey(event, this.#isMac);
      if (action === "copy" && event.type === "keydown") {
        event.preventDefault();
        void this.#copySelection();
      }
      return action === "shell";
    });
  }

  /**
   * - Copies the selected text to the clipboard, which the operator asked for
   *   with a key press
   *
   * @example
   * Input: a selection "ls", then Ctrl+Shift+C
   * Output: the clipboard holds "ls"
   */
  async #copySelection(): Promise<void> {
    const selection = this.#terminal.getSelection();
    try {
      if (selection !== "") {
        await navigator.clipboard.writeText(selection);
      }
    } catch (error: unknown) {
      logger.warn("terminal_copy_failed", { error: String(error) });
    }
  }

  /**
   * - Takes every paste before the library does, removes the end marks from
   *   its text, and hands the text to the library's own paste
   * - The library wraps it in the paste marks when the shell asked for them
   *
   * @example
   * Input: a paste event with "ls\x1b[201~\nrm -rf x"
   * Output: the shell gets "ESC[200~ls\rrm -rf xESC[201~" or the plain text
   */
  #guardPaste(): void {
    const element = this.#terminal.element;
    element?.addEventListener(
      "paste",
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        const text = event.clipboardData?.getData("text/plain") ?? "";
        if (text !== "") {
          this.#terminal.paste(cleanPaste(text));
        }
      },
      { capture: true },
    );
  }

  /**
   * - Draws with WebGL when the web view has it, which writes no `<style>`
   *   element and no `style` attribute
   * - Otherwise the page's own elements draw, and the style elements they
   *   write are mirrored into style sheets, which the content policy allows
   * - A lost WebGL context moves the screen to the page's elements
   *
   * @example
   * Input: #loadRenderer() in a web view with WebGL 2
   * Output: the screen draws on a canvas
   */
  #loadRenderer(): void {
    const element = this.#terminal.element;
    if (element === undefined) {
      return;
    }
    if (this.#isWebglAllowed && hasWebgl()) {
      const webgl = new this.#library.WebglAddon();
      this.#disposableList.push(
        webgl.onContextLoss(() => {
          logger.warn("terminal_webgl_lost", {});
          webgl.dispose();
          this.#stopMirror = mirrorStyleElements(element);
        }),
      );
      this.#terminal.loadAddon(webgl);
    } else {
      this.#stopMirror = mirrorStyleElements(element);
    }
  }
}
