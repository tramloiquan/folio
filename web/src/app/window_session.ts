//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type ConnectionState,
  CoreError,
  CoreManager,
  type MenuCommand,
  type Notice,
  type OpenedFolder,
  type RecentFolder,
} from "../bridge_client";
import { cssFontFamily } from "../controls";
import { openingFailureText } from "../start";
import { logger as rootLogger } from "../sysconf";
import type { Workspace, WorkspaceOptions } from "../workspace";

import { loadWorkspace } from "./workspace_loader";

const logger = rootLogger.bind({ src: "src/app/window_session.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** The font and size until `load_window` answers, as `global.css` says too. */
const DEFAULT_FONT = "JetBrains Mono";
const DEFAULT_FONT_SIZE_PX = 14;

/** The sentence of a window that the program could not open. */
const WINDOW_FAILURE = "Folio could not open a new window.";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the window shows. */
export type SessionState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | {
      readonly status: "start";
      readonly recentFolders: readonly RecentFolder[];
    }
  | {
      readonly status: "connect";
      /** The host to log in to at once; null to ask for one. */
      readonly address: string | null;
      /** The folder to open once logged in; null to choose one. */
      readonly path: string | null;
      /** What Start shows again on Cancel. */
      readonly recentFolders: readonly RecentFolder[];
    }
  | { readonly status: "workspace"; readonly workspace: Workspace };

/** The state, the panels over it, the notice of a failed opening, and the font, which the page draws. */
export interface SessionSnapshot {
  readonly state: SessionState;
  readonly openingFailure: string | null;
  /** The server that the reconnect panel logs in to; null when it is closed. */
  readonly reconnectHost: string | null;
  /** The font of the settings, by its name. */
  readonly font: string;
  /** In px. */
  readonly fontSize: number;
  /** The rendered Markdown view shows the light page. */
  readonly isPageLight: boolean;
  /** The contents stand beside the rendered Markdown page when there is room. */
  readonly isContentsShown: boolean;
  readonly isSettingsShown: boolean;
}

/** Choices of a test; the program passes none. */
export interface WindowSessionOptions {
  /** Given to each new workspace, such as a clock or the place of the frames. */
  readonly workspaceOptions?: Omit<
    WorkspaceOptions,
    "folder" | "isConnectionLost"
  >;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The window of this page: its start, its news, and its folder. */
export class WindowSession {
  #snapshot: SessionSnapshot = {
    state: { status: "loading" },
    openingFailure: null,
    reconnectHost: null,
    font: DEFAULT_FONT,
    fontSize: DEFAULT_FONT_SIZE_PX,
    isPageLight: false,
    isContentsShown: true,
    isSettingsShown: false,
  };
  readonly #listeners = new Set<() => void>();
  readonly #options: Readonly<WindowSessionOptions>;
  #started: Promise<void> | null = null;
  #isClosing = false;
  #isOpening = false;
  /** The server whose connection the core last reported as gone, so a workspace made later knows. */
  #lostHost: string | null = null;
  /** The folder that the core last said it cannot watch, which it may say before the workspace is made. */
  #unwatchedNumber: number | null = null;
  /** The recent folders of the last notice, which may come before the answer of `load_window` is drawn; null until one comes. */
  #noticedRecent: readonly RecentFolder[] | null = null;

  /**
   * - Starts with nothing loaded; `start` asks the core what to show
   *
   * @param options - the choices of a test, or nothing
   * @example
   * Input: new WindowSession()
   * Output: a session whose state is { status: "loading" }
   */
  constructor(options: Readonly<WindowSessionOptions> = {}) {
    this.#options = options;
  }

  /**
   * - Gives what the page draws; the same object until something changes
   *
   * @returns the state, the panels, the notice of a failed opening, and the font
   * @example
   * Input: getSnapshot().state of a new session
   * Output: { status: "loading" }
   */
  readonly getSnapshot = (): SessionSnapshot => this.#snapshot;

  /**
   * - Runs a function after each change of the snapshot
   *
   * @param listener - what to run
   * @returns what stops it
   * @example
   * Input: subscribe(draw), then start()
   * Output: draw runs once Start or the workspace shows
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Calls `load_window`, then opens the notices, then shows Start or the
   *   workspace of the open folder; runs once however often it is called
   * - A failure shows a plain message, since a window with no stream of news
   *   must hold no edit
   *
   * @returns once the first screen is known
   * @example
   * Input: start() in a new window
   * Output: { status: "start", recentFolders: [{ path: "/home/an/notes", host: null }] }
   */
  start(): Promise<void> {
    this.#started ??= this.#begin();
    return this.#started;
  }

  /**
   * - Loads the workspace module, then shows a new workspace of the folder,
   *   which restores the edits of an earlier run before it opens a file
   * - A module that cannot load shows the plain message, since the core has
   *   opened the folder already
   * - No command of the menu replaces a folder; a workspace that is replaced
   *   all the same is disposed
   *
   * @param folder - the folder the core has just opened
   * @returns once the workspace or the message is the state
   * @example
   * Input: showFolder({ folder_number: 1, path: "/home/an/notes", host: null })
   * Output: { status: "workspace", workspace } with no tab yet
   */
  async showFolder(folder: OpenedFolder): Promise<void> {
    try {
      const { Workspace } = await loadWorkspace();
      const { font, fontSize, isPageLight, isContentsShown } = this.#snapshot;
      const workspace = new Workspace({
        ...this.#options.workspaceOptions,
        folder,
        font: { family: cssFontFamily(font), sizePx: fontSize },
        isPageLight,
        isContentsShown,
        // Read after the load, since the connection may have gone meanwhile
        isConnectionLost:
          folder.host !== null && folder.host === this.#lostHost,
      });
      if (folder.folder_number === this.#unwatchedNumber) {
        workspace.applyNotice({
          kind: "folder_not_watched",
          folder_number: folder.folder_number,
        });
      }
      const { state: previous } = this.#snapshot;
      this.#change({
        state: { status: "workspace", workspace },
        reconnectHost: null,
      });
      if (previous.status === "workspace") {
        // Its shell and its search end now; no answer waits for them
        void previous.workspace.dispose();
      }
    } catch (error: unknown) {
      logger.error("workspace_not_loaded", { error });
      this.#change({
        state: {
          status: "failed",
          message:
            "Folio could not show the folder. Close the window and start Folio again.",
        },
      });
    }
  }

  /**
   * - Shows the Connect screen in the place of Start
   *
   * @param address - the host to log in to at once, or null to ask for one
   * @param path - the folder to open once logged in, or null to choose one
   * @example
   * Input: openConnect("web-01", "/srv/notes") on Start
   * Output: { status: "connect", address: "web-01", path: "/srv/notes", recentFolders }
   */
  openConnect(address: string | null, path: string | null): void {
    const { state } = this.#snapshot;
    if (state.status === "start") {
      const { recentFolders } = state;
      this.#change({
        state: { status: "connect", address, path, recentFolders },
        openingFailure: null,
      });
    }
  }

  /**
   * - Goes from the Connect screen back to Start
   *
   * @example
   * Input: closeConnect() on a click on Cancel
   * Output: { status: "start", recentFolders }
   */
  closeConnect(): void {
    const { state } = this.#snapshot;
    if (state.status === "connect") {
      const { recentFolders } = state;
      this.#change({ state: { status: "start", recentFolders } });
    }
  }

  /**
   * - Shows the reconnect panel over the workspace of a server folder
   *
   * @example
   * Input: openReconnect() on a click on Reconnect in a folder of web-01
   * Output: reconnectHost is "web-01"
   */
  openReconnect(): void {
    const { state } = this.#snapshot;
    if (state.status === "workspace") {
      this.#change({ reconnectHost: state.workspace.folder.host });
    }
  }

  /**
   * - Hides the reconnect panel; the workspace keeps its waiting edits
   *
   * @example
   * Input: closeReconnect() on a click on Close
   * Output: reconnectHost is null
   */
  closeReconnect(): void {
    this.#change({ reconnectHost: null });
  }

  /**
   * - Ends the reconnect panel after its login: the workspace hands the waiting
   *   edits over, and the cursor goes back into the open text
   *
   * @example
   * Input: finishReconnect() with one edit of a.py that waits
   * Output: the panel is gone, and the file on the server holds the edit
   */
  finishReconnect(): void {
    const { state } = this.#snapshot;
    this.#lostHost = null;
    // The page draws both changes at once, so the panel is gone before the cursor moves
    this.#change({ reconnectHost: null });
    if (state.status === "workspace") {
      const { workspace } = state;
      void workspace.noteConnected();
      const { activeId } = workspace.getSnapshot();
      if (activeId !== null) {
        workspace.activateTab(activeId, "text");
      }
    }
  }

  /**
   * - Shows the Settings panel over the screen
   *
   * @example
   * Input: openSettings() on Start
   * Output: isSettingsShown is true
   */
  openSettings(): void {
    this.#change({ isSettingsShown: true });
  }

  /**
   * - Hides the Settings panel
   *
   * @example
   * Input: closeSettings() on a click on Close
   * Output: isSettingsShown is false
   */
  closeSettings(): void {
    this.#change({ isSettingsShown: false });
  }

  /**
   * - Takes one notice of the core, and sends it where the open screen needs it
   * - Keeps the font of the settings, which server is gone, and which folder is
   *   not watched, so a workspace made later knows them
   *
   * @param notice - the news
   * @example
   * Input: { kind: "menu_command", command: "toggle_sidebar" } with a folder open
   * Output: the sidebar of the workspace hides
   */
  applyNotice(notice: Notice): void {
    const { state } = this.#snapshot;
    const workspace = state.status === "workspace" ? state.workspace : null;
    switch (notice.kind) {
      case "close_requested":
        void this.#close(workspace);
        break;
      case "menu_command":
        this.#runCommand(notice);
        break;
      case "settings_changed":
        this.#noticedRecent = notice.recent_folder_list;
        this.#change({
          font: notice.font,
          fontSize: notice.font_size,
          isPageLight: notice.page_light,
          isContentsShown: notice.contents_shown,
          ...this.#withRecent(notice.recent_folder_list),
        });
        break;
      case "folder_not_watched":
        this.#unwatchedNumber = notice.folder_number;
        workspace?.applyNotice(notice);
        break;
      case "connection_changed":
        this.#noteConnection(notice.host, notice.state);
        workspace?.applyNotice(notice);
        break;
      case "folder_changed":
      case "notebook_python_changed":
        workspace?.applyNotice(notice);
        break;
    }
  }

  /**
   * - Gives the change of state that puts a new recent list on Start, or on the
   *   Connect screen that returns to it; no other screen shows the list
   *
   * @param recentFolders - the list of the notice, newest first
   * @returns the new state, or nothing to change
   * @example
   * Input: #withRecent([]) on Start
   * Output: { state: { status: "start", recentFolders: [] } }
   */
  #withRecent(
    recentFolders: readonly RecentFolder[],
  ): Partial<SessionSnapshot> {
    const { state } = this.#snapshot;
    return state.status === "start" || state.status === "connect"
      ? { state: { ...state, recentFolders } }
      : {};
  }

  /**
   * - Hides the notice of a folder that did not open
   *
   * @example
   * Input: dismissOpeningFailure() with a notice shown
   * Output: openingFailure is null
   */
  dismissOpeningFailure(): void {
    this.#change({ openingFailure: null });
  }

  /**
   * - Keeps which server is gone, from the news of a connection
   *
   * @param host - the server
   * @param state - how its connection stands
   * @example
   * Input: #noteConnection("web-01", "lost")
   * Output: a workspace of web-01 made later starts as lost
   */
  #noteConnection(host: string, state: ConnectionState): void {
    if (state === "connected") {
      this.#lostHost = this.#lostHost === host ? null : this.#lostHost;
    } else if (state !== "logging_in") {
      this.#lostHost = host;
    }
  }

  /**
   * - Runs a command that came as a key, on Ubuntu, where the menu bar has no line for it
   * - Leaves the key to the web view where no open folder can take it: on Start
   *   and Connect, behind the reconnect panel, and behind Settings
   *
   * @param command - the command of the key
   * @returns whether the workspace took it
   * @example
   * Input: runKeyCommand("find") with a file open
   * Output: true, and the find bar opens
   */
  runKeyCommand(command: MenuCommand): boolean {
    const { state, reconnectHost, isSettingsShown } = this.#snapshot;
    const isTaken =
      state.status === "workspace" &&
      reconnectHost === null &&
      !isSettingsShown;
    if (isTaken) {
      state.workspace.runCommand(command);
    }
    return isTaken;
  }

  /**
   * - Runs a command of the menu that belongs to the window, and hands every
   *   other one to the workspace
   * - Nothing reaches the workspace behind the reconnect panel or Settings
   *
   * @param notice - the command
   * @example
   * Input: the command connect_to_server with a folder open
   * Output: a second window opens on Connect
   */
  #runCommand(notice: Extract<Notice, { kind: "menu_command" }>): void {
    const { state, reconnectHost, isSettingsShown } = this.#snapshot;
    if (state.status === "loading" || state.status === "failed") {
      return;
    }
    const workspace = state.status === "workspace" ? state.workspace : null;
    const { command } = notice;
    if (command === "open_folder") {
      this.closeSettings();
      void this.#openFolder(workspace !== null);
    } else if (command === "connect_to_server") {
      this.closeSettings();
      if (workspace === null) {
        this.openConnect(null, null);
      } else {
        void this.#openConnectWindow();
      }
    } else if (command === "open_settings") {
      const shown = workspace?.getSnapshot();
      const isAsking =
        shown !== undefined && (shown.isLocked || shown.questionList !== null);
      if (reconnectHost === null && !isAsking) {
        this.openSettings();
      }
    } else if (reconnectHost === null && !isSettingsShown) {
      workspace?.applyNotice(notice);
    }
  }

  /**
   * - The work of `start`, caught here since nobody awaits it but the page
   *
   * @returns once the first screen is known
   * @example
   * Input: #begin() with no folder open in the window
   * Output: the state Start, with the recent folders
   */
  async #begin(): Promise<void> {
    try {
      const { answer } = await coreManager.request("load_window", null);
      await coreManager.openStream("notices", null, (notice) => {
        this.applyNotice(notice);
      });
      const { folder, connection } = answer;
      // The first notice of the stream is never older than the answer, so it wins
      const recentFolders = this.#noticedRecent ?? answer.recent_folder_list;
      // A page that loads again may find the folder of a server that is gone
      if (
        folder !== null &&
        folder.host !== null &&
        !(connection?.host === folder.host && connection.state === "connected")
      ) {
        this.#lostHost = folder.host;
      }
      // The notices of the stream may be newer, and are the same when not
      this.#change({
        font: answer.font,
        fontSize: answer.font_size,
        isPageLight: answer.page_light,
        isContentsShown: answer.contents_shown,
      });
      if (folder !== null) {
        await this.showFolder(folder);
      } else if (answer.first_screen === "connect") {
        this.#change({
          state: {
            status: "connect",
            address: null,
            path: null,
            recentFolders,
          },
        });
      } else {
        this.#change({ state: { status: "start", recentFolders } });
        this.#prepareWorkspace();
      }
      logger.info("window_started", {
        hasFolder: folder !== null,
        recentCount: answer.recent_folder_list.length,
      });
    } catch (error: unknown) {
      logger.error("window_start_failed", { error });
      const reason = error instanceof Error ? error.message : String(error);
      this.#change({
        state: {
          status: "failed",
          message: `Folio could not start this window. ${reason}`,
        },
      });
    }
  }

  /**
   * - Loads the workspace module once Start stands on the screen, so a click on
   *   a folder does not wait for it
   * - A failure is left to the opening of a folder, which tries again
   *
   * @example
   * Input: #prepareWorkspace() on Start
   * Output: the next showFolder finds the module there
   */
  #prepareWorkspace(): void {
    requestAnimationFrame(() => {
      setTimeout(() => {
        loadWorkspace().catch((error: unknown) => {
          logger.warn("workspace_not_prepared", { error });
        });
      });
    });
  }

  /**
   * - Answers `close_requested`: closes at once without a folder, and after
   *   every edit is saved with one, unless the operator chose to stay
   *
   * @param workspace - the open workspace, or null
   * @returns once the window closes or stays
   * @example
   * Input: #close(null) on Start
   * Output: close_window
   */
  async #close(workspace: Workspace | null): Promise<void> {
    if (this.#isClosing) {
      return;
    }
    this.#isClosing = true;
    // The question about unsaved files must not sit behind a panel
    this.closeReconnect();
    this.closeSettings();
    try {
      const mayClose = workspace === null || (await workspace.leave());
      if (mayClose) {
        void workspace?.dispose();
        await coreManager.request("close_window", null);
      }
      logger.info("close_answered", { mayClose });
    } catch (error: unknown) {
      logger.error("close_failed", { error });
      workspace?.stay();
    } finally {
      this.#isClosing = false;
    }
  }

  /**
   * - Runs Open Folder… of the menu: in a window with no folder the choice opens
   *   here, and in a window with one it opens in a new window, so nothing of
   *   this one changes
   *
   * @param hasFolder - whether the window holds a folder
   * @returns once a folder is shown, a window is open, or the failure is told
   * @example
   * Input: #openFolder(false) on Start, and the operator picks /home/an/notes
   * Output: the workspace of notes
   */
  async #openFolder(hasFolder: boolean): Promise<void> {
    if (this.#isOpening) {
      return;
    }
    this.#isOpening = true;
    try {
      if (hasFolder) {
        const { answer: isOpened } = await coreManager.request(
          "pick_folder_in_new_window",
          null,
        );
        if (isOpened) {
          this.#change({ openingFailure: null });
        }
      } else {
        const folder = (await coreManager.request("pick_folder", null)).answer;
        if (folder !== null) {
          this.#change({ openingFailure: null });
          await this.showFolder(folder);
        }
      }
    } catch (error: unknown) {
      logger.error("folder_not_opened", { error });
      const failure = error instanceof CoreError ? error.failure : null;
      this.#change({ openingFailure: openingFailureText(null, failure) });
    } finally {
      this.#isOpening = false;
    }
  }

  /**
   * - Opens a new window on Connect, for Connect to Server… in a window with a folder
   *
   * @returns once the window is there, or the failure is told
   * @example
   * Input: #openConnectWindow()
   * Output: open_window with first_screen "connect"
   */
  async #openConnectWindow(): Promise<void> {
    if (this.#isOpening) {
      return;
    }
    this.#isOpening = true;
    try {
      await coreManager.request("open_window", { first_screen: "connect" });
      this.#change({ openingFailure: null });
    } catch (error: unknown) {
      logger.error("window_not_opened", { error });
      this.#change({ openingFailure: WINDOW_FAILURE });
    } finally {
      this.#isOpening = false;
    }
  }

  /**
   * - Publishes a new snapshot and tells every listener
   *
   * @param change - the fields that change
   * @example
   * Input: #change({ openingFailure: null })
   * Output: a new snapshot, and each listener runs
   */
  #change(change: Partial<SessionSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
