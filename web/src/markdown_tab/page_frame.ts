//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CodeFont } from "../controls";
import {
  type FramePlace,
  type FromFrame,
  MAX_QUERY_CHARS,
  MAX_TEXT_CHARS,
  type ModeKey,
  openFrame,
  type TabEnd,
  type TabKey,
} from "../frame_link";

import { ImageFeed } from "./image_feed";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Several keys within one frame of the screen send one text. */
const SEND_DELAY_MS = 40;

/** A large text is costly to copy, so it goes less often. */
const LARGE_SEND_DELAY_MS = 300;
const LARGE_TEXT_CHARS = 1_000_000;

/** One click opens one thing. */
const MIN_LINK_GAP_MS = 500;

/** A frame that never answers ends the copy. */
const BODY_TIMEOUT_MS = 30_000;

const TOO_LARGE_TEXT = "This text is too large to show as a page.";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a tab hears from its frame. */
export interface PageFrameListener {
  readonly onLine: (line: number) => void;
  readonly onLinkClick: (target: string) => void;
  readonly onLinkHover: (target: string | null) => void;
  readonly onModeKey: (key: ModeKey) => void;
  readonly onTabKey: (key: TabKey) => void;
  readonly onFindResult: (count: number, index: number) => void;
  readonly onContents: (state: PageContentsState) => void;
  readonly onOpenEntries: (idList: readonly string[]) => void;
  readonly onFailed: (message: string) => void;
}

/** What the frame said last about the contents of its page. */
export interface PageContentsState {
  /** The entries of the list, or 0 when the file has fewer than three headings. */
  readonly count: number;
  /** The page half has room for the contents beside the page. */
  readonly hasRoom: boolean;
  /** The panel over the page is open. */
  readonly isOpen: boolean;
}

/** What makes the frame of a tab. */
export interface PageFrameOptions {
  readonly container: HTMLElement;
  readonly title: string;
  readonly folderNumber: number;
  readonly path: string;
  readonly readText: () => string;
  readonly listener: PageFrameListener;
  /** The chosen font of the settings; the page keeps its own without one. */
  readonly font?: CodeFont;
  /** The light page of the settings, sent to the frame before its first text. */
  readonly isPageLight: boolean;
  /** The contents beside the page, as the settings say, sent to the frame before its first text. */
  readonly isContentsShown: boolean;
  /** The entries of the contents that the tab had open, sent to the frame before its first text. */
  readonly openEntryList: readonly string[];
  /** Another address and origin, for a test only. */
  readonly place?: FramePlace | undefined;
}

/** A browser copy that waits for its body. */
interface Copy {
  readonly resolve: (html: string) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The frame of one Markdown file while its view is on the screen. */
export class PageFrame {
  readonly #options: Readonly<PageFrameOptions>;
  readonly #end: TabEnd<"markdown">;
  readonly #images: ImageFeed;
  #isShown = false;
  #isStale = true;
  #isReady = false;
  #isClosed = false;
  #sentLength = 0;
  #linkMs = Number.NEGATIVE_INFINITY;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #copy: Copy | null = null;
  #font: CodeFont | null = null;
  #isPageLight: boolean;
  #isContentsShown: boolean;
  #openEntryList: readonly string[];

  /**
   * - Puts the frame into its container
   * - The newest text goes to it once it is shown, or once a copy is asked for
   *
   * @param options - the container, the file, what reads its text, and who listens
   * @example
   * Input: new PageFrame({ container, title, folderNumber: 1, path: "a.md", readText, listener })
   * Output: an empty frame in the container
   */
  constructor(options: Readonly<PageFrameOptions>) {
    this.#options = options;
    this.#isPageLight = options.isPageLight;
    this.#isContentsShown = options.isContentsShown;
    this.#openEntryList = options.openEntryList;
    this.#images = new ImageFeed({
      folderNumber: options.folderNumber,
      path: options.path,
      send: (message) => {
        this.#end.send(message);
      },
    });
    this.#end = openFrame({
      viewer: "markdown",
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
    this.setPageLight(options.isPageLight);
    this.setContentsShown(options.isContentsShown);
    this.#sendOpenEntries();
  }

  /**
   * - Shows the light or the dark page; the text is not sent again, so the
   *   reading place stays
   * - The frame link holds it until the frame is ready, and a frame that loaded
   *   again gets it before its text
   *
   * @param isLight - the light page when true
   * @example
   * Input: setPageLight(true)
   * Output: the frame gets set_page_light, and the page turns light
   */
  setPageLight(isLight: boolean): void {
    this.#isPageLight = isLight;
    this.#end.send({ kind: "set_page_light", isLight });
  }

  /**
   * - Stands the contents beside the page when there is room, or keeps them
   *   behind the toolbar button
   * - The frame link holds it until the frame is ready, and a frame that loaded
   *   again gets it before its text
   *
   * @param isShown - beside the page when true
   * @example
   * Input: setContentsShown(false)
   * Output: the frame gets set_contents, and the column beside the page goes
   */
  setContentsShown(isShown: boolean): void {
    this.#isContentsShown = isShown;
    this.#end.send({ kind: "set_contents", isShown });
  }

  /**
   * - Opens the contents panel over the page, or closes it when it is open
   *
   * @example
   * Input: toggleContents() on a narrow page
   * Output: the frame gets toggle_contents, and the panel opens with the focus in it
   */
  toggleContents(): void {
    this.#end.send({ kind: "toggle_contents" });
  }

  /**
   * - Draws the page with another font and size
   * - The frame link holds it until the frame is ready
   *
   * @param font - the font of the settings
   * @example
   * Input: setFont({ family: "monospace", sizePx: 20 })
   * Output: the page and its code are larger
   */
  setFont(font: CodeFont): void {
    this.#font = font;
    this.#end.send({
      kind: "set_font",
      family: font.family,
      size_px: font.sizePx,
    });
  }

  /**
   * - Notes that the text changed; a shown page gets it after a short delay,
   *   and a hidden one when it is shown
   *
   * @example
   * Input: noteTextChanged() twice within 40 ms
   * Output: one show_markdown with the newest text
   */
  noteTextChanged(): void {
    this.#isStale = true;
    if (this.#isShown && this.#timer === null) {
      const delay =
        this.#sentLength > LARGE_TEXT_CHARS
          ? LARGE_SEND_DELAY_MS
          : SEND_DELAY_MS;
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#sendText();
      }, delay);
    }
  }

  /**
   * - Tells whether the page is on the screen; a shown page gets the newest text at once
   *
   * @param isShown - whether the operator sees the page
   * @example
   * Input: setShown(true) after an edit in Source mode
   * Output: the frame gets the newest text
   */
  setShown(isShown: boolean): void {
    this.#isShown = isShown;
    if (isShown) {
      this.#sendText();
    }
  }

  /**
   * - Shows the part of the page that holds a line
   *
   * @param line - a line of the text, from 1
   * @example
   * Input: scrollToLine(40)
   * Output: the part of line 40 is at the top of the page
   */
  scrollToLine(line: number): void {
    const bounded = Math.min(Math.max(1, line), MAX_TEXT_CHARS);
    this.#end.send({ kind: "scroll_to_line", line: bounded });
  }

  /**
   * - Shows a heading
   *
   * @param anchor - the anchor of the heading, with no `#`
   * @example
   * Input: scrollToHeading("usage")
   * Output: the heading Usage is at the top of the page
   */
  scrollToHeading(anchor: string): void {
    this.#end.send({ kind: "scroll_to_heading", anchor });
  }

  /**
   * - Finds text on the page
   *
   * @param query - the text, cut at the longest one the frame takes
   * @param direction - the next match, the one before, or none at all
   * @example
   * Input: find("folio", "next")
   * Output: the frame marks every match and answers with find_result
   */
  find(query: string, direction: "next" | "previous" | "clear"): void {
    const cut = query.slice(0, MAX_QUERY_CHARS);
    this.#end.send({ kind: "find_text", query: cut, direction });
  }

  /**
   * - Gives the finished body of the newest text, for the browser copy
   *
   * @returns the body, once the frame has drawn the text and its pictures
   * @throws Error when the text is too large, the frame fails, or it does not
   *   answer in time
   * @example
   * Input: await buildBody()
   * Output: "<style>...</style><main class=\"folio-page\">...</main>"
   */
  buildBody(): Promise<string> {
    this.#endCopy(new Error("another copy was asked for"));
    this.#sendText();
    return new Promise((resolve, reject) => {
      if (this.#sentLength > MAX_TEXT_CHARS) {
        reject(new Error(TOO_LARGE_TEXT));
        return;
      }
      const timer = setTimeout(() => {
        this.#endCopy(new Error("the page did not answer"));
      }, BODY_TIMEOUT_MS);
      this.#copy = { resolve, reject, timer };
      this.#end.send({ kind: "get_body" });
    });
  }

  /**
   * - Tells whether the focus is inside the frame
   *
   * @returns whether it is
   * @example
   * Input: isFocused() after a click on the page
   * Output: true
   */
  isFocused(): boolean {
    return document.activeElement === this.#end.element;
  }

  /**
   * - Puts the focus into the page
   *
   * @example
   * Input: focus()
   * Output: the arrow keys scroll the page
   */
  focus(): void {
    this.#end.element.focus();
  }

  /**
   * - Removes the frame, and ends a copy that waits
   *
   * @example
   * Input: close()
   * Output: the frame is gone, and no message of it is heard
   */
  close(): void {
    this.#isClosed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
    }
    this.#endCopy(new Error("the tab left the screen"));
    this.#images.close();
    this.#end.close();
    this.#options.listener.onLinkHover(null);
  }

  /**
   * - Sends the newest text, when the frame does not have it yet
   * - A text over the limit of the frame is not sent, and the listener hears why
   *
   * @example
   * Input: #sendText() after an edit
   * Output: the frame gets { kind: "show_markdown", text }
   */
  #sendText(): void {
    if (!this.#isStale || this.#isClosed) {
      return;
    }
    const text = this.#options.readText();
    this.#sentLength = text.length;
    this.#isStale = false;
    if (text.length > MAX_TEXT_CHARS) {
      this.#options.listener.onFailed(TOO_LARGE_TEXT);
    } else {
      this.#end.send({ kind: "show_markdown", text });
    }
  }

  /**
   * - Gives the frame the entries of the contents that are to be open
   *
   * @example
   * Input: #sendOpenEntries() with ["h-cash"] kept
   * Output: the frame gets set_open_entries, and that entry shows its next level
   */
  #sendOpenEntries(): void {
    this.#end.send({
      kind: "set_open_entries",
      idList: [...this.#openEntryList],
    });
  }

  /**
   * - Rejects the copy that waits, when one does
   *
   * @param error - why the copy ends
   * @example
   * Input: #endCopy(new Error("the page did not answer"))
   * Output: the promise of buildBody rejects with that error
   */
  #endCopy(error: Error): void {
    const copy = this.#copy;
    if (copy !== null) {
      this.#copy = null;
      clearTimeout(copy.timer);
      copy.reject(error);
    }
  }

  /**
   * - Judges one message of the frame, which is untrusted
   * - A link counts only with the focus on the page and the operator's user
   *   activation, which a click or a key gives and a script cannot fake
   *
   * @param message - a message that passed the gate of the channel
   * @example
   * Input: { kind: "link_clicked", target: "https://a.test" } with no click before
   * Output: nothing happens
   */
  #receive(message: FromFrame<"markdown">): void {
    const { listener } = this.#options;
    switch (message.kind) {
      case "ready":
        // A frame that loaded again has lost the text
        if (this.#isReady) {
          if (this.#font !== null) {
            this.setFont(this.#font);
          }
          this.setPageLight(this.#isPageLight);
          this.setContentsShown(this.#isContentsShown);
          this.#sendOpenEntries();
          this.#isStale = true;
          if (this.#isShown) {
            this.#sendText();
          }
        }
        this.#isReady = true;
        break;
      case "link_hovered":
        listener.onLinkHover(message.target);
        break;
      case "link_clicked": {
        const isActive =
          "userActivation" in navigator
            ? navigator.userActivation.isActive
            : true;
        const nowMs = performance.now();
        if (
          this.isFocused() &&
          isActive &&
          nowMs - this.#linkMs >= MIN_LINK_GAP_MS
        ) {
          this.#linkMs = nowMs;
          listener.onLinkClick(message.target);
        }
        break;
      }
      case "image_wanted":
        this.#images.request(message.id, message.path);
        break;
      case "scrolled":
        listener.onLine(message.line);
        break;
      case "find_result":
        listener.onFindResult(message.count, message.index);
        break;
      case "contents_changed":
        listener.onContents({
          count: message.count,
          hasRoom: message.hasRoom,
          isOpen: message.isOpen,
        });
        break;
      case "open_entries_changed":
        this.#openEntryList = message.idList;
        listener.onOpenEntries(message.idList);
        break;
      case "mode_key":
        if (this.isFocused()) {
          listener.onModeKey(message.key);
        }
        break;
      case "tab_key":
        if (this.isFocused()) {
          listener.onTabKey(message.key);
        }
        break;
      case "body":
        // A body that nobody asked for is dropped
        if (this.#copy !== null) {
          clearTimeout(this.#copy.timer);
          this.#copy.resolve(message.html);
          this.#copy = null;
        }
        break;
      case "failed":
        if (this.#copy === null) {
          listener.onFailed(message.message);
        } else {
          this.#endCopy(new Error(message.message));
        }
        break;
    }
  }
}
