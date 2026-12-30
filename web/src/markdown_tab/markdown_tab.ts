//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreManager } from "../bridge_client";
import type { CodeFont } from "../controls";
import type { EditorFile, FindCount } from "../editor";
import type { FramePlace, ModeKey, TabKey } from "../frame_link";
import { logger as rootLogger } from "../sysconf";

import { describeFailure, readLinkTarget, showTarget } from "./link_target";
import type { PageContentsState } from "./page_frame";

const logger = rootLogger.bind({ src: "src/markdown_tab/markdown_tab.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** A find bar of the page that was never opened. */
const EMPTY_FIND: PageFindState = {
  isOpen: false,
  query: "",
  count: null,
  focusRequest: 0,
};

/** The contents before the frame says anything about them. */
const NO_CONTENTS: PageContentsState = {
  count: 0,
  hasRoom: false,
  isOpen: false,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** How the file is shown. */
export type MarkdownMode = "page" | "side_by_side" | "source";

/** The find bar over the page. */
export interface PageFindState {
  readonly isOpen: boolean;
  readonly query: string;
  readonly count: FindCount | null;
  /** Grows each time the field should take the focus. */
  readonly focusRequest: number;
}

/** What a screen shows of a tab, beside the file itself. */
export interface MarkdownSnapshot {
  readonly mode: MarkdownMode;
  readonly find: PageFindState;
  /** A problem of the page or its copy, or null. */
  readonly notice: string | null;
  /** The page is light, as the settings of every window say. */
  readonly isPageLight: boolean;
  /** The contents stand beside the page when there is room, as the settings of every window say. */
  readonly isContentsShown: boolean;
  /** What the frame said last about the contents. */
  readonly contents: PageContentsState;
}

/** What the workspace gives to make a tab. */
export interface MarkdownTabOptions {
  readonly file: EditorFile;
  /** Open a file of the folder in a tab. */
  readonly onOpenFile: (path: string) => void;
  /** Show one line of news in the status bar. */
  readonly onStatus: (message: string) => void;
  /** Show the target of a link in the status bar, or take it away. */
  readonly onLinkHover: (target: string | null) => void;
  /** Step through the recent tabs, asked for with the focus inside the page. */
  readonly onTabKey: (key: TabKey) => void;
  /** The chosen font of the settings. */
  readonly font?: CodeFont;
  /** The page mode of the settings when the tab opens. */
  readonly isPageLight: boolean;
  /** Ask the core for the other page mode; its notice then reaches every tab of every window. */
  readonly onPageLightChange: (isLight: boolean) => void;
  /** Whether the contents stand beside the page, from the settings when the tab opens. */
  readonly isContentsShown: boolean;
  /** Ask the core to show or hide the contents beside the page; its notice then reaches every tab of every window. */
  readonly onContentsShownChange: (isShown: boolean) => void;
  /** Another address and origin of the frame, for a test only. */
  readonly framePlace?: FramePlace;
}

/** What the view on the screen does for its tab. */
export interface PageView {
  readonly buildBody: () => Promise<string>;
  readonly find: (
    query: string,
    direction: "next" | "previous" | "clear",
  ) => void;
  readonly scrollToHeading: (anchor: string) => void;
  readonly focusPage: () => void;
  readonly setFont: (font: CodeFont) => void;
  readonly setPageLight: (isLight: boolean) => void;
  readonly setContentsShown: (isShown: boolean) => void;
  readonly toggleContents: () => void;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** One Markdown tab: its mode, its reading position, and its commands. */
export class MarkdownTab {
  readonly file: EditorFile;
  /** The name of the file, which the browser tab of a copy shows. */
  readonly title: string;
  readonly framePlace: FramePlace | undefined;

  readonly #options: Readonly<MarkdownTabOptions>;
  readonly #listeners = new Set<() => void>();
  #snapshot: MarkdownSnapshot;
  #view: PageView | null = null;
  #font: CodeFont | undefined;
  #line: number | null = null;
  #openEntryList: readonly string[] = [];
  #isFocusWanted = false;
  #isCopying = false;

  /**
   * - Starts in Page mode, as a Markdown file opens
   *
   * @param options - the open file, and what the status bar and the tabs do
   * @example
   * Input: new MarkdownTab({ file, onOpenFile, onStatus, onLinkHover })
   * Output: a tab whose mode is "page"
   */
  constructor(options: Readonly<MarkdownTabOptions>) {
    this.#options = options;
    this.#snapshot = {
      mode: "page",
      find: EMPTY_FIND,
      notice: null,
      isPageLight: options.isPageLight,
      isContentsShown: options.isContentsShown,
      contents: NO_CONTENTS,
    };
    this.#font = options.font;
    this.file = options.file;
    this.title = options.file.path.slice(
      options.file.path.lastIndexOf("/") + 1,
    );
    this.framePlace = options.framePlace;
  }

  /**
   * - Gives what a screen shows; the same object until something changes
   *
   * @returns the mode, the find bar of the page, the notice, and the page mode
   * @example
   * Input: getSnapshot() of a new tab
   * Output: { mode: "page", find, notice: null, isPageLight: false, isContentsShown: true, contents: NO_CONTENTS }
   */
  readonly getSnapshot = (): MarkdownSnapshot => this.#snapshot;

  /**
   * - Runs a function after each change of the snapshot
   *
   * @param listener - what to run
   * @returns what stops it
   * @example
   * Input: subscribe(draw), then setMode("source")
   * Output: draw runs once
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Connects the view on the screen, which does the work that needs the page
   *
   * @param view - the view
   * @returns what disconnects it
   * @example
   * Input: attachView(view)
   * Output: a link to a heading now scrolls the page of this view
   */
  attachView(view: PageView): () => void {
    this.#view = view;
    return () => {
      if (this.#view === view) {
        this.#view = null;
      }
    };
  }

  /** The last font given, which the frame of a new view draws with. */
  get font(): CodeFont | undefined {
    return this.#font;
  }

  /**
   * - Keeps the font of the settings, and draws a page on the screen with it
   *
   * @param font - the font
   * @example
   * Input: setFont({ family: "monospace", sizePx: 20 })
   * Output: the shown page is larger
   */
  setFont(font: CodeFont): void {
    this.#font = font;
    this.#view?.setFont(font);
  }

  /**
   * - Asks for the other page mode, from the switch, its shortcut, or the menu
   * - Changes nothing itself: the page turns when the notice of the core brings
   *   `setPageLight`, so every window shows the same mode
   *
   * @example
   * Input: flipPageLight() on the dark page
   * Output: onPageLightChange(true)
   */
  flipPageLight(): void {
    this.#options.onPageLightChange(!this.#snapshot.isPageLight);
  }

  /**
   * - Keeps the page mode of the settings, and shows it on a shown page at once
   *
   * @param isLight - the light page when true
   * @example
   * Input: setPageLight(true)
   * Output: isPageLight is true, and the page on the screen turns light
   */
  setPageLight(isLight: boolean): void {
    if (isLight !== this.#snapshot.isPageLight) {
      this.#publish({ isPageLight: isLight });
    }
    this.#view?.setPageLight(isLight);
  }

  /**
   * - Runs the Contents button: with room beside the page it asks for the
   *   other choice, and the column moves when the notice of the core brings
   *   `setContentsShown`; without room it opens or closes the panel over the
   *   page and puts the focus into the page, where the panel takes it
   *
   * @example
   * Input: pressContents() with room and the contents shown
   * Output: onContentsShownChange(false)
   */
  pressContents(): void {
    const { contents, isContentsShown } = this.#snapshot;
    if (contents.hasRoom) {
      this.#options.onContentsShownChange(!isContentsShown);
    } else {
      this.#view?.toggleContents();
      this.#view?.focusPage();
    }
  }

  /**
   * - Keeps the contents choice of the settings, and passes it to a shown
   *   page at once
   *
   * @param isShown - beside the page when true
   * @example
   * Input: setContentsShown(false)
   * Output: isContentsShown is false, and the column beside the page goes
   */
  setContentsShown(isShown: boolean): void {
    if (isShown !== this.#snapshot.isContentsShown) {
      this.#publish({ isContentsShown: isShown });
    }
    this.#view?.setContentsShown(isShown);
  }

  /**
   * - Keeps what the frame said about the contents, so the button knows
   *   whether to show and what it does
   *
   * @param state - the count of entries, the room, and the panel
   * @example
   * Input: noteContents({ count: 12, hasRoom: false, isOpen: true })
   * Output: the snapshot holds it, and the button shows pressed
   */
  noteContents(state: PageContentsState): void {
    const { contents } = this.#snapshot;
    const isSame =
      contents.count === state.count &&
      contents.hasRoom === state.hasRoom &&
      contents.isOpen === state.isOpen;
    if (!isSame) {
      this.#publish({ contents: state });
    }
  }

  /** The entries of the contents that are open, which the frame of a new view starts with. */
  get openEntryList(): readonly string[] {
    return this.#openEntryList;
  }

  /**
   * - Keeps the entries of the contents that are open, for as long as the tab
   *   is open and no longer
   *
   * @param idList - the heading ids that the frame reported
   * @example
   * Input: noteOpenEntries(["h-cash"]), then the operator goes to another tab and back
   * Output: openEntryList is ["h-cash"], and the new page shows that entry open
   */
  noteOpenEntries(idList: readonly string[]): void {
    this.#openEntryList = idList;
  }

  /**
   * - Changes the mode, and closes the find bar of a page that is left
   *
   * @param mode - the new mode
   * @param isFocusMoved - whether the focus follows into the text or the page,
   *   as after a shortcut
   * @example
   * Input: setMode("side_by_side")
   * Output: the source and the page are shown
   */
  setMode(mode: MarkdownMode, isFocusMoved = false): void {
    if (mode !== this.#snapshot.mode) {
      const { find } = this.#snapshot;
      if (find.isOpen) {
        this.#view?.find("", "clear");
      }
      this.#isFocusWanted = isFocusMoved;
      this.#publish({
        mode,
        find: { ...find, isOpen: false, count: null },
      });
    }
  }

  /**
   * - Runs a shortcut of the tab: one asks for Side by side, one switches
   *   between Page and Source, and one flips the light page
   *
   * @param key - the command
   * @example
   * Input: runModeKey("toggle_source") in Page mode
   * Output: Source mode, with the focus in the text
   */
  runModeKey(key: ModeKey): void {
    if (key === "side_by_side") {
      this.setMode("side_by_side", true);
    } else if (key === "toggle_light_page") {
      this.flipPageLight();
    } else {
      const next = this.#snapshot.mode === "source" ? "page" : "source";
      this.setMode(next, true);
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
   * - Tells once whether the focus should follow the last change of mode
   *
   * @returns whether it should
   * @example
   * Input: takeFocusRequest() after runModeKey
   * Output: true, and false on the next call
   */
  takeFocusRequest(): boolean {
    const isWanted = this.#isFocusWanted;
    this.#isFocusWanted = false;
    return isWanted;
  }

  /**
   * - Gives the first line that the operator reads
   *
   * @returns the line, from 1, or null before any scroll
   * @example
   * Input: readLine() after noteLine(40)
   * Output: 40
   */
  readLine(): number | null {
    return this.#line;
  }

  /**
   * - Keeps the first line that the operator reads
   *
   * @param line - the line, from 1
   * @example
   * Input: noteLine(40)
   * Output: a mode change shows line 40 again
   */
  noteLine(line: number): void {
    this.#line = line;
  }

  /**
   * - Opens the find of the mode: on the page in Page mode, else in the source
   * - Replace needs the source, so in Page mode it switches to Source mode
   *
   * @param isReplaceShown - whether Replace was asked for
   * @example
   * Input: openFind(true) in Page mode
   * Output: Source mode, with the find bar of the editor and its replace row
   */
  openFind(isReplaceShown: boolean): void {
    const { mode, find } = this.#snapshot;
    if (mode === "page" && !isReplaceShown) {
      this.#publish({
        find: {
          ...find,
          isOpen: true,
          focusRequest: find.focusRequest + 1,
        },
      });
      if (find.query !== "") {
        this.#view?.find(find.query, "next");
      }
    } else {
      if (mode === "page") {
        this.setMode("source");
      }
      this.file.openFind(isReplaceShown);
    }
  }

  /**
   * - Finds another text on the page
   *
   * @param query - the text
   * @example
   * Input: changeFind("folio")
   * Output: every match is marked, and the first is in view
   */
  changeFind(query: string): void {
    const { find } = this.#snapshot;
    this.#publish({ find: { ...find, query, count: null } });
    this.#view?.find(query, query === "" ? "clear" : "next");
  }

  /**
   * - Moves to the next match on the page
   *
   * @example
   * Input: findNext() on "1 of 3"
   * Output: "2 of 3"
   */
  findNext(): void {
    const { query } = this.#snapshot.find;
    if (query !== "") {
      this.#view?.find(query, "next");
    }
  }

  /**
   * - Moves to the match before on the page
   *
   * @example
   * Input: findPrevious() on "1 of 3"
   * Output: "3 of 3"
   */
  findPrevious(): void {
    const { query } = this.#snapshot.find;
    if (query !== "") {
      this.#view?.find(query, "previous");
    }
  }

  /**
   * - Closes the find bar of the page, removes its marks, and gives the page the focus
   *
   * @example
   * Input: closeFind() with the bar open
   * Output: no bar and no marks
   */
  closeFind(): void {
    const { find } = this.#snapshot;
    if (find.isOpen) {
      this.#view?.find("", "clear");
      this.#publish({ find: { ...find, isOpen: false, count: null } });
      this.#view?.focusPage();
    }
  }

  /**
   * - Keeps what the frame found
   *
   * @param total - the number of matches
   * @param index - the current one, from 1, or 0
   * @example
   * Input: noteFindResult(3, 1)
   * Output: the bar says "1 of 3"
   */
  noteFindResult(total: number, index: number): void {
    const { find } = this.#snapshot;
    if (find.isOpen && find.query !== "") {
      this.#publish({
        find: { ...find, count: { total, index, isCut: false } },
      });
    }
  }

  /**
   * - Does what a clicked link asks for: scrolls to a heading, opens a file of
   *   the folder, or passes a web or mail address to the system
   * - Is the entry point of a click, so a failure ends here as news
   *
   * @param target - the `href` of the link
   * @returns once it is done
   * @example
   * Input: await openLink("notes.md") from docs/a.md
   * Output: onOpenFile("docs/notes.md")
   */
  async openLink(target: string): Promise<void> {
    const link = readLinkTarget(target);
    try {
      switch (link.kind) {
        case "heading":
          this.#view?.scrollToHeading(link.anchor);
          break;
        case "web":
          await coreManager.request("open_address", { address: link.address });
          break;
        case "file": {
          const { answer } = await coreManager.request("resolve_link", {
            folder_number: this.file.folderNumber,
            path: this.file.path,
            link: link.link,
          });
          // An empty path is the folder itself, which no tab shows
          if (answer !== "") {
            this.#options.onOpenFile(answer);
          }
          break;
        }
        case "none":
          break;
      }
    } catch (error) {
      logger.warn("link_not_opened", { path: this.file.path, error });
      this.#options.onStatus(
        `This link could not be opened: ${describeFailure(error)}.`,
      );
    }
  }

  /**
   * - Shows the target of a link in the status bar, or takes it away
   *
   * @param target - the `href`, or null
   * @example
   * Input: hoverLink("https://a.test/")
   * Output: onLinkHover("https://a.test/")
   */
  hoverLink(target: string | null): void {
    this.#options.onLinkHover(target === null ? null : showTarget(target));
  }

  /**
   * - Opens a copy of the page as it is now in the web browser
   * - Is the entry point of the button and the menu, so a failure ends here as a notice
   * - Does nothing while a copy is under way, or while no view is on the screen
   *
   * @returns once the browser has the page, or the notice says why not
   * @example
   * Input: await openInBrowser()
   * Output: the core got open_in_browser, and onStatus("Opened in browser")
   */
  async openInBrowser(): Promise<void> {
    const view = this.#view;
    if (view === null || this.#isCopying) {
      return;
    }
    this.#isCopying = true;
    this.showNotice(null);
    try {
      const html = await view.buildBody();
      await coreManager.request(
        "open_in_browser",
        { title: this.title, page_light: this.#snapshot.isPageLight },
        html,
      );
      this.#options.onStatus("Opened in browser");
    } catch (error) {
      logger.warn("page_not_opened", { path: this.file.path, error });
      this.showNotice(
        `The page could not be opened in the browser: ${describeFailure(error)}. Try again.`,
      );
    } finally {
      this.#isCopying = false;
    }
  }

  /**
   * - Shows a problem over the page, or takes it away
   *
   * @param notice - one or two sentences, or null
   * @example
   * Input: showNotice(null)
   * Output: the notice bar is gone
   */
  showNotice(notice: string | null): void {
    if (notice !== this.#snapshot.notice) {
      this.#publish({ notice });
    }
  }

  /**
   * - Gives the listeners a new snapshot with these parts changed
   *
   * @param change - the parts that change
   * @example
   * Input: #publish({ mode: "source" })
   * Output: every listener runs, and getSnapshot() holds the new mode
   */
  #publish(change: Partial<MarkdownSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
