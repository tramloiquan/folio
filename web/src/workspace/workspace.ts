//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  CoreError,
  CoreManager,
  type MenuCommand,
  type Notice,
  type OpenedFolder,
} from "../bridge_client";
import type { CodeFont } from "../controls";
import {
  type Clock,
  type EditorFile,
  type SaveState,
  systemClock,
} from "../editor";
import { FolderTree, type TreeChange } from "../file_tree";
import type { FramePlace, StepKey, TabKey } from "../frame_link";
import type { NotebookTab, StatusAction } from "../notebook_tab";
import { QuickOpenSession, SearchSession } from "../search_panel";
import { logger as rootLogger } from "../sysconf";
import { TerminalSession } from "../terminal";

import { applyFileChange, type ChangeHost } from "./file_changes";
import { FileChecks } from "./file_checks";
import { runInField, SHELL_KEY_LETTERS } from "./menu_keys";
import { PathQueue } from "./path_queue";
import { followPaths, RecentTabs, rememberPath } from "./recent_tabs";
import {
  describeRefusal,
  describeUnreadable,
  failureReason,
  placeName,
} from "./state_words";
import {
  buildExcerptContent,
  buildPdfContent,
  buildTextContent,
  type ExcerptContent,
  isFileTab,
  isJsonLinesPath,
  isNotebookPath,
  isPdfPath,
  splitTexts,
  type TabHost,
  type TextContent,
} from "./tab_content";
import { fullPath, lastName } from "./tab_names";
import {
  findNewPlace,
  listClosable,
  movePinned,
  moveToFront,
} from "./tab_order";
import type {
  FocusPlace,
  FocusRequest,
  OpenTab,
  SidebarView,
  StatusNews,
  TabContent,
  WorkspaceOptions,
  WorkspaceSnapshot,
} from "./workspace_types";

const logger = rootLogger.bind({ src: "src/workspace/workspace.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** The wait before a tab says that its file is opening. */
const SLOW_MS = 1_000;

/** How long one line of news stays. */
const NEWS_MS = 6_000;

/** A hung disk must not keep a tab or a window from closing. */
const LEAVE_WAIT_MS = 10_000;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether two save states say the same, so typing does not draw the screen again
 *
 * @param one - a save state
 * @param other - another save state
 * @returns whether they are the same
 * @example
 * Input: isSameState({ status: "waiting" }, { status: "waiting" })
 * Output: true
 */
function isSameState(one: SaveState | null, other: SaveState): boolean {
  const isCalm = other.status !== "conflict" && other.status !== "failed";
  return one === other || (isCalm && one?.status === other.status);
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The open folder: its tree, its tabs, and the way out that loses no edit. */
export class Workspace {
  readonly folder: OpenedFolder;
  readonly tree: FolderTree;
  /** The search of the folder, which keeps its last results while the Files view shows. */
  readonly search: SearchSession;
  /** The box that opens a file by its name. */
  readonly quickOpen: QuickOpenSession;

  readonly #clock: Clock;
  readonly #isMac: boolean;
  readonly #isWebglAllowed: boolean;
  readonly #framePlace: FramePlace | undefined;
  readonly #pdfFramePlace: FramePlace | undefined;
  readonly #notebookFramePlace: FramePlace | undefined;
  readonly #contentsFramePlace: FramePlace | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #queue = new PathQueue();
  readonly #recent = new RecentTabs();
  readonly #stopMap = new Map<number, () => void>();
  readonly #checks = new FileChecks();
  /** The tabs that wait for the end of a close, or of an answer to their notice. */
  readonly #busyIds = new Set<number>();
  readonly #dismissedIds = new Set<number>();

  #lastId = 0;
  /** The files shown in a tab of this window, with the newest first. */
  #pathList: readonly string[] = [];
  #isWatched: boolean;
  /** Whether the core last said that the server can be reached. */
  #isOnline: boolean;
  #lossCount = 0;
  #isResending = false;
  #font: CodeFont | undefined;
  #isPageLight: boolean;
  #isContentsShown: boolean;
  /** The rename, move, or delete under way, which a leave waits for. */
  #changing: Promise<unknown> = Promise.resolve();
  #started: Promise<boolean> | null = null;
  #leaving: Promise<boolean> | null = null;
  #answer: ((isLossAccepted: boolean) => void) | null = null;
  #stopNews: (() => void) | null = null;
  #snapshot: WorkspaceSnapshot = {
    tabList: [],
    activeId: null,
    shownIds: [],
    isSidebarShown: true,
    sidebarView: "files",
    isQuickOpenShown: false,
    isConnectionLost: false,
    isLocked: false,
    questionList: null,
    programQuestion: null,
    recoveryNotice: null,
    news: null,
    linkTarget: null,
    focusRequest: { number: 0, place: "lost" },
  };

  /**
   * - Starts with no tab; `start` brings the edits of an earlier run back
   *
   * @param options - the open folder, whether its connection is gone, and what a test sets: a clock, a frame, WebGL, and the system
   * @example
   * Input: new Workspace({ folder: { folder_number: 1, path: "/home/an/notes", host: null } })
   * Output: a workspace whose snapshot has no tab
   */
  constructor(options: Readonly<WorkspaceOptions>) {
    this.folder = options.folder;
    const { folder_number } = options.folder;
    this.tree = new FolderTree(folder_number, {
      isRemote: options.folder.host !== null,
      applyChange: (change) => this.#applyChange(change),
      onStatus: (message) => {
        this.#showNews(message);
      },
    });
    this.#font = options.font;
    this.#isPageLight = options.isPageLight ?? false;
    this.#isContentsShown = options.isContentsShown ?? true;
    this.#isWebglAllowed = options.isWebglAllowed ?? true;
    this.search = new SearchSession(
      folder_number,
      options.folder.host === null ? null : placeName(options.folder),
    );
    this.quickOpen = new QuickOpenSession(folder_number);
    this.#isMac = options.isMac ?? navigator.platform.startsWith("Mac");
    this.#clock = options.clock ?? systemClock;
    this.#framePlace = options.framePlace;
    this.#pdfFramePlace = options.pdfFramePlace;
    this.#notebookFramePlace = options.notebookFramePlace;
    this.#contentsFramePlace = options.contentsFramePlace;
    // A server reports no change of its files
    this.#isWatched = options.folder.host === null;
    const isConnectionLost = options.isConnectionLost ?? false;
    this.#isOnline = !isConnectionLost;
    this.#snapshot = { ...this.#snapshot, isConnectionLost };
  }

  /**
   * - Gives the shell of the terminal tab
   *
   * @returns its session, or null while there is no terminal tab
   * @example
   * Input: workspace.terminal after toggleTerminal()
   * Output: the session whose shell runs in the folder
   */
  get terminal(): TerminalSession | null {
    let session: TerminalSession | null = null;
    for (const { content } of this.#snapshot.tabList) {
      if (content.kind === "terminal") {
        session = content.session;
      }
    }
    return session;
  }

  /**
   * - Gives what the screen draws; the same object until something changes
   *
   * @returns the tabs, the panels, the question, and the news
   * @example
   * Input: getSnapshot() of a new workspace
   * Output: { tabList: [], activeId: null, isSidebarShown: true, ... }
   */
  readonly getSnapshot = (): WorkspaceSnapshot => this.#snapshot;

  /**
   * - Runs a function after each change of the snapshot
   *
   * @param listener - what to run
   * @returns what stops it
   * @example
   * Input: subscribe(draw), then runCommand("toggle_sidebar")
   * Output: draw runs once
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Brings the edits of an earlier run back as unsaved tabs, once
   * - Runs again after a failure, since no file opens before it worked
   *
   * @returns whether files may open
   * @example
   * Input: start() twice, with one edit of a.md that waited
   * Output: true both times, one restore_edits, and an unsaved tab a.md
   */
  start(): Promise<boolean> {
    this.#started ??= this.#restore();
    return this.#started;
  }

  /**
   * - Shows a file in its tab, or opens one for it to the right of the open tab
   *
   * @param path - the file, with `/` between the names
   * @returns once the text or the reason shows
   * @example
   * Input: openFile("docs/a.md")
   * Output: a tab a.md in Page mode
   */
  openFile(path: string): Promise<void> {
    return this.#open(path, null);
  }

  /**
   * - Shows a file in its tab with the cursor at the start of a line
   * - A Markdown file shows its source, because the line is a line of the source
   *
   * @param path - the file, with `/` between the names
   * @param lineNumber - the line, counted from 1
   * @returns once the text or the reason shows
   * @example
   * Input: openFileAtLine("docs/a.md", 12)
   * Output: a tab a.md in Source mode, with the cursor at the start of line 12
   */
  openFileAtLine(path: string, lineNumber: number): Promise<void> {
    return this.#open(path, lineNumber);
  }

  /**
   * - Shows a file in its tab, or opens one for it, and moves to a line when it is given
   * - Tries again when the file was refused before
   *
   * @param path - the file
   * @param lineNumber - the line to go to, or null
   * @returns once the text or the reason shows
   * @example
   * Input: #open("a.py", 3)
   * Output: a tab a.py with the cursor at the start of line 3
   */
  async #open(path: string, lineNumber: number | null): Promise<void> {
    if (!(await this.start()) || this.#snapshot.isLocked) {
      return;
    }
    const { tabList, activeId } = this.#snapshot;
    const known = tabList.find((tab) => tab.path === path);
    if (known !== undefined && known.content.kind !== "refused") {
      this.activateTab(known.id, "text");
      if (known.content.kind === "text" && lineNumber !== null) {
        this.#reveal(known.content, lineNumber);
      } else if (known.content.kind === "excerpt" && lineNumber !== null) {
        known.content.file.revealLine(lineNumber);
      }
      return;
    }
    const content: TabContent = isPdfPath(path)
      ? buildPdfContent(this.#tabHost, path)
      : { kind: "opening", isSlow: false };
    let id: number;
    if (known === undefined) {
      this.#lastId += 1;
      id = this.#lastId;
      this.#change({
        tabList: tabList.toSpliced(findNewPlace(tabList, activeId), 0, {
          id,
          path,
          content,
          saveState: null,
          isReadOnlyNoted: false,
          isPinned: false,
        }),
      });
    } else {
      id = known.id;
      this.#changeTab(id, { content });
    }
    if (content.kind === "pdf") {
      this.activateTab(id, "text");
    } else {
      this.activateTab(id, "lost");
      await this.#load(id, path, lineNumber);
    }
  }

  /**
   * - Shows a tab
   *
   * @param id - the tab
   * @param place - where the focus goes
   * @example
   * Input: activateTab(2, "text")
   * Output: tab 2 is open, with the cursor in its text
   */
  activateTab(id: number, place: FocusPlace): void {
    if (this.#findTab(id) !== undefined && !this.#snapshot.isLocked) {
      this.#recent.touch(id);
      this.#show(id, place);
    }
  }

  /**
   * - Steps through the recent tabs while `Ctrl` is held
   *
   * @param key - to an older tab, or back to a newer one
   * @example
   * Input: stepRecent("next_tab") after a.md, then b.md was used
   * Output: a.md is open
   */
  stepRecent(key: StepKey): void {
    if (this.#isBlocked) {
      return;
    }
    const id = this.#recent.step(key === "next_tab" ? 1 : -1);
    if (id !== null) {
      this.#show(id, "text");
    }
  }

  /**
   * - Carries out a key that a frame handed over: a step through the recent
   *   tabs, or on Ubuntu a command that has no line in the menu bar
   *
   * @param key - the key of the frame
   * @example
   * Input: runTabKey("go_to_page") from the frame of a PDF
   * Output: the page field has the focus
   */
  runTabKey(key: TabKey): void {
    if (key === "next_tab" || key === "previous_tab") {
      this.stepRecent(key);
    } else {
      this.runCommand(key);
    }
  }

  /**
   * - Ends the steps, since `Ctrl` was let go, so the reached tab is the newest
   *
   * @example
   * Input: stepRecent("next_tab"), endSteps(), stepRecent("next_tab")
   * Output: the first tab is open again
   */
  endSteps(): void {
    this.#recent.endWalk();
  }

  /**
   * - Saves a tab and closes it, or asks when it cannot be saved
   * - Closes the terminal tab at once while its shell waits at the prompt, and
   *   asks first while a program runs in it; closing it ends the shell
   * - Leaves a pinned tab open, which has to be unpinned first
   *
   * @param id - the tab
   * @param place - where the focus goes afterwards
   * @returns once the tab is closed, or the operator went back
   * @example
   * Input: closeTab(1) for a text whose save fails
   * Output: the question names the file, and the tab stays until it is answered
   */
  async closeTab(id: number, place: FocusPlace = "lost"): Promise<void> {
    const tab = this.#findTab(id);
    if (
      tab === undefined ||
      tab.isPinned ||
      this.#isBlocked ||
      this.#busyIds.has(id)
    ) {
      return;
    }
    await this.#close(tab, place, true);
  }

  /**
   * - Closes every unpinned tab but one, which shows and gets the focus
   * - Keeps a tab whose save fails, with its notice, and asks only about a
   *   program that runs in the terminal
   *
   * @param id - the tab that stays
   * @returns once each tab is closed or kept
   * @example
   * Input: closeOtherTabs(2) with the tabs 1, 2, and 3 pinned
   * Output: tab 1 is closed, and tab 2 is open
   */
  async closeOtherTabs(id: number): Promise<void> {
    if (this.#findTab(id) !== undefined) {
      await this.#closeSeveral(id);
    }
  }

  /**
   * - Closes every unpinned tab, as `closeOtherTabs` does
   *
   * @returns once each tab is closed or kept
   * @example
   * Input: closeAllTabs() with no pinned tab
   * Output: the empty editor shows, with the focus on its first hint
   */
  async closeAllTabs(): Promise<void> {
    await this.#closeSeveral(null);
  }

  /**
   * - Pins a tab or unpins it, which moves it right after the pinned ones
   *
   * @param id - the tab
   * @param isPinned - pinned when true
   * @example
   * Input: setPinned(2, true) with the tabs 1 and 2
   * Output: tab 2 stands first, and is pinned
   */
  setPinned(id: number, isPinned: boolean): void {
    if (this.#findTab(id) !== undefined && !this.#isBlocked) {
      this.#change({
        tabList: movePinned(this.#snapshot.tabList, id, isPinned),
        focusRequest: this.#nextFocus("lost"),
      });
    }
  }

  /**
   * - Puts the full path of the file of a tab on the clipboard, and says so,
   *   through `copyEntryPath`
   *
   * @param id - the tab
   * @returns once the clipboard answered
   * @example
   * Input: copyPath(1) with the tab docs/a.md of /home/an/notes
   * Output: the clipboard holds "/home/an/notes/docs/a.md", and the news says Path copied
   */
  async copyPath(id: number): Promise<void> {
    const path = this.#findTab(id)?.path ?? null;
    if (path !== null) {
      await this.copyEntryPath(path);
    }
  }

  /**
   * - Puts the full path of a file or folder of the open folder on the
   *   clipboard, and says so; the tabs and the file tree both copy through it
   * - On a server it is the path on that server, without its name
   * - Is an entry point, so a refusal of the clipboard ends here as news
   *
   * @param path - the entry in the folder, or "" for the open folder itself
   * @returns once the clipboard answered
   * @example
   * Input: copyEntryPath("") with the folder /home/an/notes
   * Output: the clipboard holds "/home/an/notes", and the news says Path copied
   */
  async copyEntryPath(path: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(fullPath(this.folder.path, path));
      this.#showNews("Path copied");
    } catch (error) {
      logger.warn("path_not_copied", { error });
      this.#showNews("The path could not be copied.");
    }
  }

  /**
   * - Saves a text and takes its tab away, or ends the shell of the terminal tab
   *
   * @param tab - the tab, whose close is not under way
   * @param place - where the focus goes afterwards
   * @param isLossAsked - whether a text that cannot be saved asks, or only stays
   * @returns once the tab is closed or kept
   * @example
   * Input: #close(the tab of a.py, "lost", false) with a full disk
   * Output: the tab stays, and no question shows
   */
  async #close(
    tab: OpenTab,
    place: FocusPlace,
    isLossAsked: boolean,
  ): Promise<void> {
    let isClosed = true;
    const { id, path, content } = tab;
    if (content.kind === "text" && path !== null) {
      this.#busyIds.add(id);
      await this.#within(this.#settle(id, content));
      // The window may have begun to leave, which saves and asks for all tabs
      isClosed =
        !this.#snapshot.isLocked &&
        (this.#isSaved(content) || (isLossAsked && (await this.#ask([path]))));
      this.#busyIds.delete(id);
    } else if (content.kind === "terminal") {
      this.#busyIds.add(id);
      const isRunning = await content.session.isProgramRunning();
      isClosed =
        !this.#snapshot.isLocked &&
        (!isRunning ||
          (await this.#askProgram(content.session.getSnapshot().title)));
      this.#busyIds.delete(id);
    }
    if (isClosed) {
      this.#removeTab(id, place);
    }
  }

  /**
   * - Closes every unpinned tab at once, but the one that stays
   *
   * @param keptId - the tab that stays and shows, or null for none
   * @returns once each tab is closed or kept, with the focus on what stays
   * @example
   * Input: #closeSeveral(null) with two saved texts
   * Output: both tabs are gone
   */
  async #closeSeveral(keptId: number | null): Promise<void> {
    if (this.#isBlocked) {
      return;
    }
    const tabList = listClosable(this.#snapshot.tabList, keptId).filter(
      ({ id }) => !this.#busyIds.has(id),
    );
    if (keptId !== null) {
      this.activateTab(keptId, "strip");
    }
    // Every close starts before the question of the terminal can block one
    await Promise.all(tabList.map((tab) => this.#close(tab, "lost", false)));
    // Read anew, since the closes took time and another question may be open
    const { isLocked, questionList, programQuestion } = this.#snapshot;
    if (!isLocked && questionList === null && programQuestion === null) {
      this.#change({ focusRequest: this.#nextFocus("stays") });
    }
  }

  /**
   * - Answers the open question
   *
   * @param isLossAccepted - whether the edits may be lost
   * @example
   * Input: answerQuestion(false)
   * Output: the tab or the window stays, with its edits
   */
  answerQuestion(isLossAccepted: boolean): void {
    const answer = this.#answer;
    if (answer !== null) {
      this.#answer = null;
      this.#change({
        questionList: null,
        programQuestion: null,
        focusRequest: this.#nextFocus("lost"),
      });
      answer(isLossAccepted);
    }
  }

  /**
   * - Locks the screen, saves everything, and asks only when a text cannot be saved
   * - Gives the same promise while a leave is under way or was granted
   *
   * @returns whether the window may close or change its folder
   * @example
   * Input: leave() with one edit that waits
   * Output: true once the file holds it
   */
  leave(): Promise<boolean> {
    this.#leaving ??= this.#leave();
    return this.#leaving;
  }

  /**
   * - Unlocks the screen, since the window stays with this folder
   *
   * @example
   * Input: stay() after the folder dialog was cancelled
   * Output: the operator can type again
   */
  stay(): void {
    this.#leaving = null;
    this.#change({ isLocked: false, focusRequest: this.#nextFocus("lost") });
  }

  /**
   * - Takes news of the core
   * - Leaves `close_requested` and `open_folder` to the caller, and ignores
   *   another folder and another host
   *
   * @param notice - the news
   * @example
   * Input: { kind: "folder_changed", folder_number: 1, path_list: ["a.md"] }
   * Output: the tree lists its folder again, and the tab of a.md is checked
   */
  applyNotice(notice: Notice): void {
    const { folder_number } = this.folder;
    switch (notice.kind) {
      case "folder_changed":
        if (notice.folder_number === folder_number) {
          void this.tree.applyNotice(notice);
          this.#checks.checkNamed(this.#snapshot.tabList, notice.path_list);
          for (const notebook of this.#notebooks) {
            notebook.noteFolderChange(notice.path_list);
          }
        }
        break;
      case "folder_not_watched":
        if (notice.folder_number === folder_number) {
          this.#isWatched = false;
        }
        break;
      case "menu_command":
        this.runCommand(notice.command);
        break;
      case "connection_changed":
        if (notice.host !== this.folder.host) {
          break;
        }
        if (notice.state === "connected") {
          void this.noteConnected();
        } else if (notice.state !== "logging_in") {
          this.#isOnline = false;
          this.#lossCount += 1;
          this.#change({ isConnectionLost: true });
          for (const notebook of this.#notebooks) {
            notebook.noteConnectionLost();
          }
        }
        break;
      case "notebook_python_changed":
        for (const notebook of this.#notebooks) {
          notebook.applyPythonNotice(notice.notebook_number, notice.state);
        }
        break;
      case "close_requested":
        break;
      // The window page sets the font of the page, then calls setFont
      case "settings_changed":
        break;
    }
  }

  /**
   * - Carries out a command of the menu bar on the open tab or on a panel
   *
   * @param command - the command
   * @example
   * Input: runCommand("find") with a code file open
   * Output: its find bar opens
   */
  runCommand(command: MenuCommand): void {
    const { activeId, isSidebarShown, isQuickOpenShown } = this.#snapshot;
    const letter = SHELL_KEY_LETTERS[command];
    if (this.#isBlocked || isQuickOpenShown) {
      return;
    }
    const terminal = this.terminal;
    // The Ubuntu menu took this key from the shell, which needs it
    if (letter !== undefined && !this.#isMac && terminal?.isFocused()) {
      terminal.sendControl(letter);
      return;
    }
    const content = activeId === null ? null : this.#textOf(activeId);
    const shown = activeId === null ? undefined : this.#findTab(activeId);
    const pdf = shown?.content.kind === "pdf" ? shown.content.pdf : null;
    // The start of a large file takes Find and lends Search its selection
    const excerpt =
      shown?.content.kind === "excerpt" ? shown.content.file : null;
    switch (command) {
      // The window page runs these, which need the window or a panel of its own
      case "open_folder":
      case "connect_to_server":
      case "open_settings":
        break;
      case "go_to_page":
        pdf?.focusPageField();
        break;
      case "zoom_in":
        pdf?.zoomIn();
        break;
      case "zoom_out":
        pdf?.zoomOut();
        break;
      case "go_to_file":
        this.quickOpen.open(this.#pathList);
        this.#change({ isQuickOpenShown: true });
        break;
      case "search_in_folder": {
        const seed =
          content?.markdown?.getSnapshot().mode === "page"
            ? ""
            : ((content?.file ?? excerpt)?.readSelectedText() ?? "");
        // An empty selection keeps the pattern of the last search
        if (seed !== "") {
          this.search.setPattern(seed);
        }
        this.showSidebarView("search", true);
        break;
      }
      case "toggle_terminal":
        this.toggleTerminal();
        break;
      case "close_tab":
        if (activeId !== null) {
          void this.closeTab(activeId);
        }
        break;
      case "undo":
      case "redo":
        if (!runInField(command)) {
          (content?.notebook ?? content?.file)?.[command]();
        }
        break;
      case "find":
        pdf?.openFind();
        excerpt?.openFind(false);
        (content?.markdown ?? content?.notebook ?? content?.file)?.openFind(
          false,
        );
        break;
      case "replace":
        (content?.markdown ?? content?.notebook ?? content?.file)?.openFind(
          true,
        );
        break;
      case "show_files":
        this.showSidebarView("files", true);
        break;
      case "toggle_sidebar":
        this.#change({
          isSidebarShown: !isSidebarShown,
          focusRequest: this.#nextFocus("lost"),
        });
        break;
    }
  }

  /**
   * - Chooses the view of the sidebar, and shows the sidebar
   *
   * @param view - the tree of files, or the search
   * @param isFocusMoved - whether the keyboard goes into the view, as after a click or a shortcut
   * @example
   * Input: showSidebarView("search", true) with the sidebar hidden
   * Output: the sidebar shows its Search view, and the field has the keyboard
   */
  showSidebarView(view: SidebarView, isFocusMoved = false): void {
    if (!this.#isBlocked) {
      this.#change({ isSidebarShown: true, sidebarView: view });
      if (isFocusMoved && view === "search") {
        this.search.requestFocus();
      } else if (isFocusMoved) {
        this.tree.requestFocus();
      }
    }
  }

  /**
   * - Opens the terminal tab to the right of the open tab, or shows it when it
   *   exists, and gives the keyboard to the shell
   * - Goes back from the terminal tab to the tab used before it, with the shell
   *   running on; with no other tab, the keyboard goes to the terminal tab in
   *   the strip, from where Tab moves on
   *
   * @example
   * Input: toggleTerminal() with a.py open, then toggleTerminal() again
   * Output: the terminal tab opens with the keyboard in the shell, then a.py shows again
   */
  toggleTerminal(): void {
    if (this.#isBlocked) {
      return;
    }
    const { tabList, activeId } = this.#snapshot;
    const known = tabList.find(({ content }) => content.kind === "terminal");
    if (known === undefined) {
      this.#lastId += 1;
      const id = this.#lastId;
      const session = new TerminalSession(
        this.folder.folder_number,
        this.#isWebglAllowed,
        this.#font,
        this.folder.host,
      );
      this.#change({
        tabList: tabList.toSpliced(findNewPlace(tabList, activeId), 0, {
          id,
          path: null,
          content: { kind: "terminal", session },
          saveState: null,
          isReadOnlyNoted: false,
          isPinned: false,
        }),
      });
      this.activateTab(id, "text");
    } else if (known.id !== activeId) {
      this.activateTab(known.id, "text");
    } else {
      const backId = this.#recent.readNewestBut(known.id);
      if (backId === null) {
        this.#change({ focusRequest: this.#nextFocus("strip") });
      } else {
        this.activateTab(backId, "text");
      }
    }
  }

  /**
   * - Closes the quick open box, and drops an answer that is still on its way
   *
   * @example
   * Input: closeQuickOpen() after Escape
   * Output: the box is gone
   */
  closeQuickOpen(): void {
    this.quickOpen.close();
    this.#change({ isQuickOpenShown: false });
  }

  /**
   * - Gives the keyboard back to the open text, such as after Escape in the search field
   *
   * @example
   * Input: returnFocus() with a.py open
   * Output: the cursor is in the text of a.py
   */
  returnFocus(): void {
    this.#change({ focusRequest: this.#nextFocus("text") });
  }

  /**
   * - Keeps the news on the screen while the pointer or the focus is on its
   *   button, and lets it go some seconds after they left
   *
   * @param isHeld - whether it stays
   * @example
   * Input: holdNews(true), 10 seconds, then holdNews(false)
   * Output: the news goes 6 seconds later
   */
  holdNews(isHeld: boolean): void {
    this.#stopNews?.();
    this.#stopNews = isHeld
      ? null
      : this.#clock.startTimer(() => {
          this.#change({ news: null });
        }, NEWS_MS);
  }

  /**
   * - Ends the shell and the search of the folder, once the folder goes away
   * - Never rejects: a shell that cannot be ended is logged
   *
   * @returns once the shell is ended
   * @example
   * Input: dispose() with a shell that runs
   * Output: the shell ends, and no search runs
   */
  async dispose(): Promise<void> {
    this.search.dispose();
    this.quickOpen.close();
    for (const { content } of this.#snapshot.tabList) {
      if (content.kind === "pdf") {
        content.pdf.close();
      }
    }
    try {
      await this.terminal?.dispose();
    } catch (error) {
      logger.error("terminal_not_ended", { error });
    }
  }

  /**
   * - Looks for outside changes of every open file, since the window has the focus again
   * - Lists the tree again when the system does not watch the folder
   *
   * @example
   * Input: checkAll() after another program wrote a.md
   * Output: the tab of a.md shows the new text
   */
  checkAll(): void {
    if (this.#snapshot.isConnectionLost) {
      return;
    }
    this.#checks.checkNamed(this.#snapshot.tabList, null);
    if (!this.#isWatched) {
      void this.tree.refresh();
    }
  }

  /**
   * - Hands every waiting text over after a new login, and takes the bar of the
   *   lost connection away once those saves have ended
   * - Then lists the tree, checks every open file, and restores the edits of an
   *   earlier run when that failed before
   * - Leaves a file that changed outside to the answer of the operator
   *
   * @returns once the waiting texts are handled
   * @example
   * Input: noteConnected() with one edit of a.py that waits
   * Output: the file holds the edit, and isConnectionLost is false
   */
  async noteConnected(): Promise<void> {
    this.#isOnline = true;
    if (!this.#snapshot.isConnectionLost || this.#isResending) {
      return;
    }
    this.#isResending = true;
    const isStillOnline = await this.#resend();
    this.#isResending = false;
    if (isStillOnline) {
      this.#change({ isConnectionLost: false });
      if (this.#started === null) {
        void this.start();
      }
      void this.tree.refresh();
      this.#checks.checkNamed(this.#snapshot.tabList, null);
      for (const notebook of this.#notebooks) {
        notebook.noteConnected();
      }
    }
  }

  /**
   * - Hands each waiting text over, and once more when the connection was lost
   *   and came back while the first saves ran
   *
   * @returns whether the server is still there afterwards
   * @example
   * Input: #resend() with one edit of a.py that waits
   * Output: true once the file holds the edit
   */
  async #resend(): Promise<boolean> {
    let lossCount: number;
    do {
      lossCount = this.#lossCount;
      const saves = this.#snapshot.tabList.flatMap(({ content }) =>
        content.kind === "text" &&
        content.file.getSnapshot().saveState.status !== "conflict"
          ? [content.file.handOver()]
          : [],
      );
      await this.#within(Promise.all(saves));
    } while (lossCount !== this.#lossCount && this.#isOnline);
    return this.#isOnline;
  }

  /**
   * - Hands the text of the open tab over at once
   *
   * @example
   * Input: saveNow() right after a key
   * Output: save_file goes out with no wait
   */
  saveNow(): void {
    const { activeId } = this.#snapshot;
    if (activeId !== null && !this.#isBlocked) {
      void this.#textOf(activeId)?.file.handOver();
    }
  }

  /**
   * - Writes the operator's text over the outside change
   * - A second press while the first runs does nothing, so it cannot overwrite a newer change
   *
   * @param id - the tab
   * @returns once the core answered
   * @example
   * Input: keepMyVersion(1) after a conflict
   * Output: the file holds the text of the tab
   */
  async keepMyVersion(id: number): Promise<void> {
    await this.#answerConflict(id, (file) => file.keepMyVersion());
  }

  /**
   * - Shows the text of the outside change; one undo brings the operator's text back
   *
   * @param id - the tab
   * @returns once the other text shows, or news says why not
   * @example
   * Input: loadOtherVersion(1) after a conflict
   * Output: the tab shows the text of the file
   */
  async loadOtherVersion(id: number): Promise<void> {
    await this.#answerConflict(id, async (file) => {
      try {
        await file.loadOtherVersion();
      } catch (error) {
        logger.warn("other_version_not_loaded", { path: file.path, error });
        this.#showNews(
          `The other version could not be loaded: ${failureReason(error)}.`,
        );
        void this.#checks.check(file);
      }
    });
  }

  /**
   * - Hides the bar that says why a file is read-only
   *
   * @param id - the tab
   * @example
   * Input: dismissReadOnly(1)
   * Output: the bar is gone, also after a change of tab
   */
  dismissReadOnly(id: number): void {
    this.#dismissedIds.add(id);
    this.#changeTab(id, { isReadOnlyNoted: false });
    this.#change({ focusRequest: this.#nextFocus("lost") });
  }

  /**
   * - Hides the notice about the edits of an earlier run
   *
   * @example
   * Input: dismissRecovery()
   * Output: recoveryNotice is null
   */
  dismissRecovery(): void {
    this.#change({
      recoveryNotice: null,
      focusRequest: this.#nextFocus("lost"),
    });
  }

  /**
   * - Draws the terminal, the rendered pages, and the open texts with another font
   * - The window page sets the CSS tokens of the font first
   *
   * @param font - the font of the settings
   * @example
   * Input: setFont({ family: "monospace", sizePx: 20 })
   * Output: the shell, a.md's page, and a.py are drawn larger
   */
  setFont(font: CodeFont): void {
    this.#font = font;
    this.terminal?.setFont(font);
    for (const { content } of this.#snapshot.tabList) {
      if (content.kind === "text") {
        content.markdown?.setFont(font);
        content.notebook?.setFont(font);
        content.file.remeasure();
      } else if (content.kind === "excerpt") {
        content.file.remeasure();
      }
    }
  }

  /**
   * - Shows every Markdown tab on the light or the dark page
   * - The window page calls it with each notice of the settings
   *
   * @param isLight - the light page when true
   * @example
   * Input: setPageLight(true) with a.md and b.md open
   * Output: both pages turn light, each at its reading place
   */
  setPageLight(isLight: boolean): void {
    this.#isPageLight = isLight;
    for (const { content } of this.#snapshot.tabList) {
      if (content.kind === "text") {
        content.markdown?.setPageLight(isLight);
      }
    }
  }

  /**
   * - Stands the contents beside every Markdown page and the cells of every
   *   notebook when there is room, or keeps them behind the button
   * - The window page calls it with each notice of the settings
   *
   * @param isShown - beside the page when true
   * @example
   * Input: setContentsShown(false) with a.md and b.md open
   * Output: the column beside both pages goes
   */
  setContentsShown(isShown: boolean): void {
    this.#isContentsShown = isShown;
    for (const { content } of this.#snapshot.tabList) {
      if (content.kind === "text") {
        content.markdown?.setContentsShown(isShown);
        content.notebook?.setContentsShown(isShown);
      }
    }
  }

  /**
   * - Asks the core to show or hide the contents beside the page, which every
   *   window then does through its notice; the entry point of the Contents
   *   button of a tab
   *
   * @param isShown - beside the page when true
   * @example
   * Input: #askContentsShown(false)
   * Output: the core gets set_contents_shown, and settings_changed follows
   */
  async #askContentsShown(isShown: boolean): Promise<void> {
    try {
      await coreManager.request("set_contents_shown", {
        contents_shown: isShown,
      });
    } catch (error: unknown) {
      logger.warn("contents_shown_not_set", { error });
      this.#showNews("The contents choice could not be saved");
    }
  }

  /**
   * - Asks the core for a page mode, which every window then shows through
   *   its notice; the entry point of the switch of a tab
   *
   * @param isLight - the light page when true
   * @example
   * Input: #askPageLight(true)
   * Output: the core gets set_page_light, and settings_changed follows
   */
  async #askPageLight(isLight: boolean): Promise<void> {
    try {
      await coreManager.request("set_page_light", { page_light: isLight });
    } catch (error: unknown) {
      logger.warn("page_light_not_set", { error });
      this.#showNews("The page mode could not be saved");
    }
  }

  /** Whether a question or the way out keeps commands from running. */
  get #isBlocked(): boolean {
    const { isLocked, questionList, programQuestion } = this.#snapshot;
    return isLocked || questionList !== null || programQuestion !== null;
  }

  /**
   * - Asks the core for the edits that wait, and makes an unsaved tab for each
   * - Is an entry point, so a failure ends here as a notice
   *
   * @returns whether the core answered
   * @example
   * Input: #restore() with two edits and one copy that cannot be read
   * Output: true, two unsaved tabs, and a notice that names the copy
   */
  async #restore(): Promise<boolean> {
    let isDone = false;
    try {
      const { answer, payload } = await coreManager.request("restore_edits", {
        folder_number: this.folder.folder_number,
      });
      const textList = splitTexts(
        payload,
        answer.document_list.map((head) => head.byte_count),
      );
      const tabList = answer.document_list.map((head, index): OpenTab => {
        this.#lastId += 1;
        const text = textList[index] ?? "";
        const restored = this.#followTab(
          this.#lastId,
          head.path,
          buildTextContent(
            this.#tabHost,
            this.#lastId,
            head.path,
            text,
            head,
            true,
          ),
        );
        return { ...restored, isPinned: false };
      });
      const { unreadable_list } = answer;
      this.#change({
        tabList: [...this.#snapshot.tabList, ...tabList],
        recoveryNotice:
          unreadable_list.length === 0
            ? null
            : {
                message: describeUnreadable(unreadable_list),
                isRetryable: false,
              },
      });
      logger.info("edits_restored", {
        count: tabList.length,
        unreadableCount: unreadable_list.length,
      });
      // The first tab ends as the newest, and closing it still finds the others
      for (const tab of tabList.toReversed()) {
        this.activateTab(tab.id, "lost");
      }
      isDone = true;
    } catch (error) {
      logger.error("edits_not_restored", { error });
      this.#started = null;
      this.#change({
        recoveryNotice: {
          message: `Folio could not look for edits of an earlier run, so it opens no file yet: ${failureReason(error)}.`,
          isRetryable: true,
        },
      });
    }
    return isDone;
  }

  /**
   * - Asks the core for the text of a new tab, after any earlier call for the same path
   * - Is an entry point, so a failure ends here as a sentence in the tab
   * - A tab that was closed meanwhile is forgotten in the core too
   *
   * @param id - the tab
   * @param path - its file
   * @param lineNumber - the line to go to once the text is there, or null
   * @returns once the tab shows the text or the reason
   * @example
   * Input: #load(3, "photo.raw", null)
   * Output: tab 3 says "Folio cannot show this kind of file."
   */
  async #load(
    id: number,
    path: string,
    lineNumber: number | null,
  ): Promise<void> {
    const entry = { folder_number: this.folder.folder_number, path };
    const wait = { isSlow: false };
    const stopSlow = this.#clock.startTimer(() => {
      wait.isSlow = true;
      this.#changeTab(id, { content: { kind: "opening", isSlow: true } });
    }, SLOW_MS);
    try {
      await this.#queue.run(path, async () => {
        if (this.#findTab(id) === undefined) {
          return;
        }
        const { answer, payload } = await coreManager.request(
          "open_file",
          entry,
        );
        if (this.#findTab(id) === undefined) {
          await coreManager.request("discard_file", entry);
        } else {
          const content = buildTextContent(
            this.#tabHost,
            id,
            path,
            payload,
            answer,
            false,
          );
          if (lineNumber !== null) {
            // Before the first drawing, so a page never shows first
            this.#reveal(content, lineNumber);
          }
          this.#changeTab(id, this.#followTab(id, path, content));
        }
      });
    } catch (error) {
      logger.warn("file_not_opened", { path, error });
      await this.#showUnopened(id, path, lineNumber, error);
    }
    stopSlow();
    if (this.#snapshot.activeId === id) {
      // After a long wait the operator may be at work elsewhere
      this.#change({
        focusRequest: this.#nextFocus(wait.isSlow ? "lost" : "text"),
      });
    }
  }

  /**
   * - Shows what a tab can of a file that did not open: the start of a JSON
   *   Lines file that is too large, and else the reason
   * - Is an entry point for that start, so a failure to read it ends here as
   *   a sentence in the tab
   *
   * @param id - the tab
   * @param path - its file
   * @param lineNumber - the line to go to in the start, or null
   * @param error - why `open_file` was rejected
   * @returns once the tab shows either one
   * @example
   * Input: #showUnopened(3, "trace.jsonl", null, a `too_large` error)
   * Output: tab 3 shows the first 10 MB of the file
   */
  async #showUnopened(
    id: number,
    path: string,
    lineNumber: number | null,
    error: unknown,
  ): Promise<void> {
    let failure = error;
    let content: ExcerptContent | null = null;
    const isLarge =
      error instanceof CoreError && error.failure.kind === "too_large";
    if (isLarge && isJsonLinesPath(path)) {
      try {
        const { answer, payload } = await coreManager.request(
          "read_file_start",
          { folder_number: this.folder.folder_number, path },
        );
        content = buildExcerptContent(this.#tabHost, path, payload, answer);
        if (lineNumber !== null) {
          content.file.revealLine(lineNumber);
        }
      } catch (startError) {
        logger.warn("file_start_not_read", { path, error: startError });
        failure = startError;
      }
    }
    this.#changeTab(id, {
      content: content ?? {
        kind: "refused",
        ...describeRefusal(
          failure,
          isNotebookPath(path) ? "notebooks" : "text files",
        ),
      },
    });
  }

  /**
   * - Makes the tab of a text, and follows the save state of its file from now on
   *
   * @param id - the tab
   * @param path - its file
   * @param content - its text
   * @returns the tab, without its pin, which the caller keeps or sets
   * @example
   * Input: #followTab(1, "a.md", the content of a restored edit)
   * Output: a tab whose save state is "waiting"
   */
  #followTab(
    id: number,
    path: string,
    content: TextContent,
  ): Omit<OpenTab, "isPinned"> {
    const { file } = content;
    this.#stopMap.set(
      id,
      file.subscribe(() => {
        this.#noteFile(id, file);
      }),
    );
    const { saveState, isReadOnly } = file.getSnapshot();
    return { id, path, content, saveState, isReadOnlyNoted: isReadOnly };
  }

  /** The notebooks of all tabs, also of those off the screen. */
  get #notebooks(): readonly NotebookTab[] {
    return this.#snapshot.tabList.flatMap(({ content }) =>
      content.kind === "text" && content.notebook !== null
        ? [content.notebook]
        : [],
    );
  }

  /** What a new tab needs from the workspace. */
  get #tabHost(): TabHost {
    return {
      folderNumber: this.folder.folder_number,
      clock: this.#clock,
      framePlace: this.#framePlace,
      pdfFramePlace: this.#pdfFramePlace,
      notebookFramePlace: this.#notebookFramePlace,
      contentsFramePlace: this.#contentsFramePlace,
      rootName: lastName(this.folder.path),
      readFont: () => this.#font,
      readPageLight: () => this.#isPageLight,
      readContentsShown: () => this.#isContentsShown,
      askContentsShown: (isShown) => {
        void this.#askContentsShown(isShown);
      },
      askPageLight: (isLight) => {
        void this.#askPageLight(isLight);
      },
      openFile: (path) => {
        void this.openFile(path);
      },
      showNews: (text, action) => {
        this.#showNews(text, action);
      },
      noteLink: (id, target) => {
        this.#noteLink(id, target);
      },
      runTabKey: (key) => {
        this.runTabKey(key);
      },
    };
  }

  /** What a change of files needs from the workspace. */
  get #changeHost(): ChangeHost {
    return {
      isBlocked: () => this.#isBlocked || this.#leaving !== null,
      setLocked: (isLocked) => {
        // A leave that began meanwhile keeps the screen locked
        if (this.#leaving === null) {
          this.#change({
            isLocked,
            focusRequest: this.#nextFocus("lost"),
          });
        }
      },
      waitForLoads: () => this.#within(this.#queue.idle()),
      listTabs: () => this.#snapshot.tabList,
      save: async ({ id, content }) => {
        if (content.kind !== "text") {
          return true;
        }
        await this.#within(this.#settle(id, content));
        return this.#isSaved(content);
      },
      ask: (pathList) => this.#ask(pathList),
      closeTab: (id) => {
        this.#removeTab(id, "lost");
      },
      moveTab: (id, path) => {
        this.#moveTab(id, path);
      },
      showNews: (news) => {
        this.#showNews(news);
      },
      followPaths: (path, newPath) => {
        this.#pathList = followPaths(this.#pathList, path, newPath);
      },
    };
  }

  /**
   * - Runs a rename, move, or delete of the tree with the tabs kept right
   *
   * @param change - the change
   * @returns false when it is called off
   * @throws CoreError when the core refuses the change
   * @example
   * Input: #applyChange(a rename of the open a.md)
   * Output: true, and the tab shows the new name
   */
  #applyChange(change: TreeChange): Promise<boolean> {
    const changed = applyFileChange(this.#changeHost, change);
    this.#changing = changed.catch(() => undefined);
    return changed;
  }

  /**
   * - Loads a tab again under its new path, in its place of the strip
   * - A text keeps its Markdown mode and its first line
   *
   * @param id - the tab, whose text is saved
   * @param path - the new path of its file
   * @example
   * Input: #moveTab(1, "docs/b.md") of the tab a.md in Source mode
   * Output: the tab shows b.md in Source mode
   */
  #moveTab(id: number, path: string): void {
    const tab = this.#findTab(id);
    if (tab === undefined) {
      return;
    }
    const text = this.#textOf(id);
    const line = text?.file.readTopLine() ?? 1;
    const mode = text?.markdown?.getSnapshot().mode;
    this.#dropContent(tab);
    const content: TabContent = isPdfPath(path)
      ? buildPdfContent(this.#tabHost, path)
      : { kind: "opening", isSlow: false };
    this.#changeTab(id, {
      path,
      content,
      saveState: null,
      isReadOnlyNoted: false,
    });
    if (content.kind === "pdf") {
      return;
    }
    void this.#load(id, path, null).then(() => {
      const moved = this.#textOf(id);
      if (mode !== undefined) {
        moved?.markdown?.setMode(mode);
      }
      moved?.file.scrollToLine(line);
    });
  }

  /**
   * - Ends what a tab held: the core forgets a text, and a PDF tab closes
   *
   * @param tab - the tab
   * @example
   * Input: #dropContent(the tab of a.py)
   * Output: discard_file goes out for a.py
   */
  #dropContent(tab: OpenTab): void {
    this.#stopMap.get(tab.id)?.();
    this.#stopMap.delete(tab.id);
    this.#dismissedIds.delete(tab.id);
    const { path, content } = tab;
    if (content.kind === "pdf") {
      content.pdf.close();
    } else if (content.kind === "terminal") {
      // Ends the shell, and a program that still runs in it
      void content.session.dispose();
    } else if (content.kind === "text" && path !== null) {
      content.notebook?.close();
      // Before the screen lets the editor go, whose last hand-over is then ignored
      const closing = content.file.close();
      this.#queue
        .run(path, () => closing)
        .catch((error: unknown) => {
          logger.error("file_not_forgotten", { path, error });
        });
    }
  }

  /**
   * - Puts the cursor at the start of a line, and shows the source of a Markdown file in Page mode
   * - A notebook shows the cell that holds the line
   *
   * @param content - the text of the tab
   * @param lineNumber - the line, counted from 1
   * @example
   * Input: #reveal(content of a.md in Page mode, 12)
   * Output: a.md is in Source mode, with the cursor at the start of line 12
   */
  #reveal(content: TextContent, lineNumber: number): void {
    const { markdown, notebook, file } = content;
    if (markdown?.getSnapshot().mode === "page") {
      markdown.setMode("source", true);
    }
    // A match of the search is a line of the file, which a notebook finds in its cells
    (notebook ?? file).revealLine(lineNumber);
    this.#change({ focusRequest: this.#nextFocus("text") });
  }

  /**
   * - Takes the save state of a file over into its tab, when it says something new
   *
   * @param id - the tab
   * @param file - its file
   * @example
   * Input: a second key while the first still waits
   * Output: nothing is drawn again
   */
  #noteFile(id: number, file: EditorFile): void {
    const { saveState, isReadOnly } = file.getSnapshot();
    const isReadOnlyNoted = isReadOnly && !this.#dismissedIds.has(id);
    const tab = this.#findTab(id);
    if (
      tab !== undefined &&
      (!isSameState(tab.saveState, saveState) ||
        tab.isReadOnlyNoted !== isReadOnlyNoted)
    ) {
      this.#changeTab(id, { saveState, isReadOnlyNoted });
    }
  }

  /**
   * - Keeps the target of the link under the pointer, for the open tab only
   *
   * @param id - the tab that holds the link
   * @param target - the target, or null
   * @example
   * Input: #noteLink(1, "https://a.test/")
   * Output: linkTarget is "https://a.test/"
   */
  #noteLink(id: number, target: string | null): void {
    if (id === this.#snapshot.activeId || target === null) {
      this.#change({ linkTarget: target });
    }
  }

  /**
   * - Puts a tab on the screen, and marks its file in the tree
   * - Looks for an outside change of its file when nobody watches the folder
   *
   * @param id - the tab
   * @param place - where the focus goes
   * @example
   * Input: #show(2, "text")
   * Output: activeId is 2
   */
  #show(id: number, place: FocusPlace): void {
    this.#change({
      activeId: id,
      shownIds: moveToFront(this.#snapshot.shownIds, id),
      linkTarget: null,
      focusRequest: this.#nextFocus(place),
    });
    const path = this.#findTab(id)?.path ?? null;
    this.tree.select(path);
    if (path !== null) {
      this.#pathList = rememberPath(this.#pathList, path);
    }
    const content = this.#textOf(id);
    const { isConnectionLost } = this.#snapshot;
    if (!this.#isWatched && !isConnectionLost && content !== null) {
      void this.#checks.check(content.file);
    }
  }

  /**
   * - Takes a tab away, shows the one used before it, and lets the core forget its file
   *
   * @param id - the tab
   * @param place - where the focus goes
   * @example
   * Input: #removeTab(2, "lost") with tab 1 used before
   * Output: tab 1 is open, and discard_file went out for the file of tab 2
   */
  #removeTab(id: number, place: FocusPlace): void {
    const tab = this.#findTab(id);
    if (tab === undefined) {
      return;
    }
    this.#recent.remove(id);
    const { activeId, tabList, shownIds } = this.#snapshot;
    const isActive = activeId === id;
    const nextId = isActive ? this.#recent.readNewest() : activeId;
    const leftIds = shownIds.filter((known) => known !== id);
    this.#change({
      tabList: tabList.filter((known) => known.id !== id),
      activeId: nextId,
      shownIds: nextId === null ? leftIds : moveToFront(leftIds, nextId),
      focusRequest: this.#nextFocus(place),
      ...(isActive ? { linkTarget: null } : {}),
    });
    this.tree.select(
      nextId === null ? null : (this.#findTab(nextId)?.path ?? null),
    );
    this.#dropContent(tab);
  }

  /**
   * - Locks, saves, and asks, as `leave` promises
   *
   * @returns whether the window may close or change its folder
   * @example
   * Input: #leave() with a text whose save fails, and the answer "go back"
   * Output: false, and the screen is unlocked
   */
  async #leave(): Promise<boolean> {
    this.answerQuestion(false);
    // The box is a dialog outside the locked screen, so it goes first
    this.closeQuickOpen();
    this.#change({ isLocked: true });
    await this.#within(this.#changing);
    const saves = this.#snapshot.tabList.flatMap(({ id, content }) =>
      content.kind === "text" ? [this.#settle(id, content)] : [],
    );
    await this.#within(Promise.all(saves));
    const unsavedList = this.#snapshot.tabList
      .filter(isFileTab)
      .filter(
        ({ content }) => content.kind === "text" && !this.#isSaved(content),
      );
    const terminal = this.terminal;
    let isGranted =
      unsavedList.length === 0 ||
      (await this.#ask(unsavedList.map((tab) => tab.path)));
    // Asked after the edits, so each question is about one thing
    if (isGranted && terminal !== null && (await terminal.isProgramRunning())) {
      isGranted = await this.#askProgram(terminal.getSnapshot().title);
    }
    if (isGranted) {
      for (const tab of unsavedList) {
        this.#removeTab(tab.id, "lost");
      }
      // A copy that was given up must not come back at the next start
      await this.#within(this.#queue.idle());
    } else {
      this.stay();
    }
    logger.info("leave_ended", {
      isGranted,
      unsavedCount: unsavedList.length,
    });
    return isGranted;
  }

  /**
   * - Hands a text over until the file holds it, or a problem stops it
   * - The Python of a notebook ends first, since a cell that goes on printing
   *   would never let the text rest
   *
   * @param id - the tab, whose end also ends the wait
   * @param content - its text
   * @returns once nothing of the text is on its way
   * @example
   * Input: #settle(1, content) while the operator types on
   * Output: it resolves after the last key is saved
   */
  async #settle(id: number, content: TextContent): Promise<void> {
    const { file, notebook } = content;
    await notebook?.endPython();
    let status: SaveState["status"];
    do {
      await file.handOver();
      ({ status } = file.getSnapshot().saveState);
    } while (
      (status === "waiting" || status === "saving") &&
      this.#findTab(id) !== undefined
    );
  }

  /**
   * - Waits for work, but not longer than a hung disk deserves
   *
   * @param work - the work, which goes on in any case
   * @returns once it ended, or the time is over
   * @example
   * Input: #within(a save that never ends)
   * Output: it resolves after 10 seconds
   */
  async #within(work: Promise<unknown>): Promise<void> {
    let stop = (): void => undefined;
    const limit = new Promise<void>((resolve) => {
      stop = this.#clock.startTimer(resolve, LEAVE_WAIT_MS);
    });
    await Promise.race([work, limit]);
    stop();
  }

  /**
   * - Asks whether edits may be lost
   * - One question at a time: a second one counts as "go back"
   *
   * @param pathList - the files whose edits are not saved
   * @returns whether the operator accepts the loss
   * @example
   * Input: #ask(["a.md"]), then answerQuestion(true)
   * Output: true
   */
  async #ask(pathList: readonly string[]): Promise<boolean> {
    if (this.#answer !== null) {
      return false;
    }
    return new Promise((resolve) => {
      this.#answer = resolve;
      this.#change({ questionList: pathList });
    });
  }

  /**
   * - Asks whether a program that runs in the terminal may end
   * - One question at a time: a second one counts as "go back"
   *
   * @param title - the title of the terminal tab, which names its machine
   * @returns whether the operator lets the program end
   * @example
   * Input: #askProgram("Terminal: web-01"), then answerQuestion(true)
   * Output: true
   */
  async #askProgram(title: string): Promise<boolean> {
    if (this.#answer !== null) {
      return false;
    }
    return new Promise((resolve) => {
      this.#answer = resolve;
      this.#change({ programQuestion: title });
    });
  }

  /**
   * - Carries out one answer to a changed file, and only one at a time
   *
   * @param id - the tab
   * @param work - what the answer does
   * @returns once it is done
   * @example
   * Input: two quick presses of Keep my version
   * Output: one keep_my_version
   */
  async #answerConflict(
    id: number,
    work: (file: EditorFile) => Promise<void>,
  ): Promise<void> {
    const file = this.#textOf(id)?.file;
    const isAsked = file?.getSnapshot().saveState.status === "conflict";
    if (file !== undefined && isAsked && !this.#busyIds.has(id)) {
      this.#busyIds.add(id);
      await work(file);
      this.#busyIds.delete(id);
      this.#change({ focusRequest: this.#nextFocus("lost") });
    }
  }

  /**
   * - Shows one line of news in the status bar for a while, in place of the last one
   *
   * @param text - the news
   * @param action - the button beside it, which also ends the news
   * @example
   * Input: #showNews("Cell deleted", { label: "Undo", run })
   * Output: the status bar says Cell deleted · Undo for 6 seconds
   */
  #showNews(text: string, action?: StatusAction): void {
    const news: StatusNews = {
      text,
      action:
        action === undefined
          ? null
          : {
              label: action.label,
              run: () => {
                this.#change({ news: null });
                action.run();
              },
            },
    };
    this.#change({ news });
    this.holdNews(false);
  }

  /**
   * - Tells whether the file holds the whole text of its tab
   *
   * @param content - the content of the tab
   * @returns whether nothing would be lost
   * @example
   * Input: a text with a conflict
   * Output: false
   */
  #isSaved(content: TextContent): boolean {
    return content.file.getSnapshot().saveState.status === "saved";
  }

  /**
   * - Finds an open tab
   *
   * @param id - its id
   * @returns the tab, or undefined when it is closed
   * @example
   * Input: #findTab(9) with no such tab
   * Output: undefined
   */
  #findTab(id: number): OpenTab | undefined {
    return this.#snapshot.tabList.find((tab) => tab.id === id);
  }

  /**
   * - Gives the text of a tab
   *
   * @param id - the tab
   * @returns its content, or null when it holds no text
   * @example
   * Input: #textOf(1) while the file is opening
   * Output: null
   */
  #textOf(id: number): TextContent | null {
    const content = this.#findTab(id)?.content;
    return content?.kind === "text" ? content : null;
  }

  /**
   * - Makes the next wish to move the focus
   *
   * @param place - where it goes
   * @returns the wish, with a new number
   * @example
   * Input: #nextFocus("text") after wish 4
   * Output: { number: 5, place: "text" }
   */
  #nextFocus(place: FocusPlace): FocusRequest {
    return { number: this.#snapshot.focusRequest.number + 1, place };
  }

  /**
   * - Changes parts of one tab, when it is still open
   *
   * @param id - the tab
   * @param change - the parts
   * @example
   * Input: #changeTab(1, { saveState: { status: "saved" } })
   * Output: the dot of tab 1 is gone
   */
  #changeTab(id: number, change: Partial<OpenTab>): void {
    if (this.#findTab(id) !== undefined) {
      this.#change({
        tabList: this.#snapshot.tabList.map((tab) =>
          tab.id === id ? { ...tab, ...change } : tab,
        ),
      });
    }
  }

  /**
   * - Gives the listeners a new snapshot with these parts changed
   *
   * @param change - the parts that change
   * @example
   * Input: #change({ news: null })
   * Output: every listener runs once
   */
  #change(change: Partial<WorkspaceSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
