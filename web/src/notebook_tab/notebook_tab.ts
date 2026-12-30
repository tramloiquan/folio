//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  CoreManager,
  type NotebookEvent,
  type NotebookPythonState,
} from "../bridge_client";
import type { CodeFont } from "../controls";
import type { CellEditorMemory, EditorFile, LoadPoint } from "../editor";
import type {
  BlockHeight,
  FramePlace,
  NotebookBlockContent,
  NotebookBoxState,
  TabKey,
} from "../frame_link";
import { describeFailure, readLinkTarget, showTarget } from "../markdown_tab";
import { logger as rootLogger } from "../sysconf";

import {
  type CellChange,
  type CellFace,
  CellHistory,
  changeCells,
  type HistoryStep,
  makeCell,
} from "./cell_changes";
import { findHeading } from "./cell_headings";
import { addOutput, toFrameContent, toFrameOutput } from "./cell_outputs";
import { isSourceOpen } from "./cell_layout";
import { findCellPlace } from "./cell_places";
import { NotebookContents } from "./notebook_contents";
import { type CellMatch, NotebookFind } from "./notebook_find";
import type { NotebookCommand } from "./notebook_keys";
import type { MarkRequest, NotebookPageFrame } from "./notebook_page_frame";
import {
  isObject,
  type NotebookReading,
  type NotebookShell,
  readNotebook,
  writeNotebook,
} from "./notebook_text";
import type {
  CellKind,
  NotebookCell,
  NotebookMode,
  NotebookSnapshot,
  NotebookTextReason,
} from "./notebook_types";
import {
  describeRunBlock,
  type NoticeAction,
  showHiddenMarks,
} from "./notebook_words";
import { PythonSession, type QueuedRun } from "./python_session";

const logger = rootLogger.bind({ src: "src/notebook_tab/notebook_tab.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** A start that takes longer is named in the status bar. */
const SLOW_START_MS = 1_000;

/** The largest notebook that the core opens, 20 MiB; a text has at most as many letters as bytes. */
const MAX_NOTEBOOK_CHARS = 20 * 1024 * 1024;

/** The changes of a folder rest this long before a notebook looks for its environment again. */
const SEARCH_REST_MS = 500;

/** What a uv environment or its project is made of. */
const ENVIRONMENT_PATTERN =
  /(?:^|\/)(?:\.venv|pyproject\.toml|uv\.lock)(?:\/|$)/;

/** What the status bar says to a change that would take a cell from under Python. */
const CELL_BUSY_WORDS = "Stop the cell first";

/** The box of an output that is not being written: at its first line, limited, and not following. */
const IDLE_BOX_STATE: NotebookBoxState = {
  top: 0,
  isFollowing: false,
  isExpanded: false,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A button beside a line of news. */
export interface StatusAction {
  readonly label: string;
  readonly run: () => void;
}

/** What the workspace gives to make a tab. */
export interface NotebookTabOptions {
  readonly file: EditorFile;
  /** The name of the opened folder, which the sentences name. */
  readonly rootName: string;
  /** Open a file of the folder in a tab. */
  readonly onOpenFile: (path: string) => void;
  /** Show one line of news in the status bar, with a button when it has one. */
  readonly onStatus: (message: string, action?: StatusAction) => void;
  /** Show the target of a link in the status bar, or take it away. */
  readonly onLinkHover: (target: string | null) => void;
  /** Step through the recent tabs, asked for with the focus inside the frame. */
  readonly onTabKey: (key: TabKey) => void;
  readonly font?: CodeFont;
  /** Whether the contents stand beside the cells, from the settings when the tab opens; true when left out. */
  readonly isContentsShown?: boolean;
  /** Ask the core to show or hide the contents; its notice then reaches every tab of every window. */
  readonly onContentsShownChange?: (isShown: boolean) => void;
  /** Another address and origin of the frame, for a test only. */
  readonly framePlace?: FramePlace;
  /** Another address and origin of the contents frame, for a test only. */
  readonly contentsPlace?: FramePlace;
}

/** Where a new cell goes: at an index, or under the chosen cell. */
export type NewCellPlace = { readonly index: number } | "under_chosen";

/** What follows a run of one cell. */
export type AfterRun = "stay" | "go_on" | "add";

/** What the view on the screen does for its tab. */
export interface NotebookScreen {
  /** Reach the frame of the cells; null while the file shows as text. */
  readonly readFrame: () => NotebookPageFrame | null;
  /** Undo or redo inside the cell in edit mode, and tell whether there was something. */
  readonly stepTyping: (direction: "undo" | "redo") => boolean;
  /** Give the text selected in the cell in edit mode, or an empty one. */
  readonly readSelectedText: () => string;
}

/** A place that the screen should bring into view: a heading of a drawn cell, or a part of the text of a cell. */
export type PlaceWish =
  | { readonly kind: "heading"; readonly key: string; readonly index: number }
  | {
      readonly kind: "text";
      readonly key: string;
      readonly from: number;
      readonly to: number;
    };

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the file of a tab as a notebook; a text that is not UTF-8 would
 *   show damaged cells, so it is none
 *
 * @param file - the file
 * @returns its cells, or why it shows as text
 * @example
 * Input: readFile(a file with the bytes of Latin-1)
 * Output: { status: "refused", reason: { kind: "not_utf8" } }
 */
function readFile(file: EditorFile): NotebookReading {
  return file.getSnapshot().isReadOnly
    ? { status: "refused", reason: { kind: "not_utf8" } }
    : readNotebook(file.readText());
}

/**
 * - Tells whether two states of a cell draw the same block
 *
 * @param one - the cell the frame has
 * @param other - the cell as it is now
 * @returns whether nothing of the block changed
 * @example
 * Input: isSameBlock(a code cell, the same one with other code)
 * Output: true, since the frame holds outputs only
 */
function isSameBlock(one: NotebookCell, other: NotebookCell): boolean {
  return (
    one.kind === other.kind &&
    one.outputs === other.outputs &&
    one.attachments === other.attachments &&
    (one.kind === "code" || one.source === other.source)
  );
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** One notebook tab: its cells, its two modes, its find, its contents, its Python, and its commands. */
export class NotebookTab {
  readonly file: EditorFile;
  readonly title: string;
  readonly rootName: string;
  readonly framePlace: FramePlace | undefined;
  readonly contentsPlace: FramePlace | undefined;
  readonly find: NotebookFind;
  readonly contents: NotebookContents;

  readonly #options: Readonly<NotebookTabOptions>;
  readonly #listeners = new Set<() => void>();
  readonly #history = new CellHistory();
  readonly #editorMemoryMap = new Map<string, CellEditorMemory>();
  readonly #python: PythonSession;
  /** The code of the last run of each cell, for the mark "edited". */
  readonly #sentCodeMap = new Map<string, string>();
  #slowTimer: ReturnType<typeof setTimeout> | null = null;
  #searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** The status bar names a start that takes long, until Python answers. */
  #isSlowStartShown = false;
  #shell: NotebookShell;
  /** The cells of the file; the snapshot shows a draft when there is none. */
  #cellList: readonly NotebookCell[] = [];
  #screen: NotebookScreen | null = null;
  /** The cells whose block the frame has. */
  #drawnMap: ReadonlyMap<string, NotebookCell> = new Map();
  #scrollTop = 0;
  /** The place of the output box of each cell, which the frame sends back and forth; never written to the file. */
  readonly #boxMap = new Map<string, NotebookBoxState>();
  /** Where the headings of each drawn Markdown cell stand under its top. */
  readonly #headingTopMap = new Map<string, readonly number[]>();
  /** The place that the screen should bring into view, until it takes it. */
  #placeWish: PlaceWish | null = null;
  /** Whether the chosen cell should take the focus once the cells are drawn. */
  #isFocusWanted = false;
  #font: CodeFont | undefined;
  /** Disconnects the cells from the file; null while the file shows as text. */
  #stopSource: (() => void) | null = null;
  /** Stops waiting for a version that is a notebook; null while the cells show. */
  #stopWatch: (() => void) | null = null;
  #snapshot: NotebookSnapshot;

  /**
   * - Reads the file, and shows its cells, or its text with the reason
   * - Runs nothing and changes nothing
   *
   * @param options - the file, and what the workspace does for the tab
   * @example
   * Input: new NotebookTab({ file, rootName, onOpenFile, onStatus, onLinkHover, onTabKey })
   * Output: a tab in the cells view, in command mode, with the first cell chosen
   */
  constructor(options: Readonly<NotebookTabOptions>) {
    const { file } = options;
    this.#options = options;
    this.file = file;
    this.title = file.path.slice(file.path.lastIndexOf("/") + 1);
    this.rootName = options.rootName;
    this.#python = new PythonSession({
      folderNumber: file.folderNumber,
      path: file.path,
      onEvent: (event) => {
        this.#hearPython(event);
      },
      onChange: () => {
        this.#takePython();
      },
    });
    this.framePlace = options.framePlace;
    this.contentsPlace = options.contentsPlace;
    this.find = new NotebookFind({
      readCells: () => this.#cellList,
      readChosenKey: () => this.#snapshot.chosenKey,
      onChange: () => {
        this.#publish({ find: this.find.state });
        this.#screen?.readFrame()?.markText(this.readMark());
      },
      onGo: (match) => {
        this.#goToMatch(match);
      },
    });
    this.contents = new NotebookContents({
      isShown: options.isContentsShown ?? true,
      onShownChange: (isShown) => {
        options.onContentsShownChange?.(isShown);
      },
      onChange: () => {
        this.#publish({ contents: this.contents.state });
      },
    });
    this.#font = options.font;
    this.#shell = {
      openText: "",
      gapList: [],
      closeText: "",
      indent: "",
      hasIds: false,
      language: null,
    };
    this.#snapshot = {
      viewKind: "text",
      textReason: null,
      cellList: [],
      isDraft: false,
      language: null,
      chosenKey: null,
      mode: "command",
      python: this.#python.getSnapshot(),
      runBlock: null,
      isTooLarge: false,
      isConnected: true,
      blockHeightMap: new Map(),
      focusRequest: 0,
      placeRequest: 0,
      problem: null,
      fontSizePx: options.font?.sizePx ?? null,
      find: this.find.state,
      contents: this.contents.state,
    };
    this.#openReading(readFile(file));
  }

  /**
   * - Gives what a screen shows; the same object until something changes
   *
   * @returns the view, the cells, the chosen one, and the mode
   * @example
   * Input: getSnapshot() of a notebook with two cells
   * Output: { viewKind: "cells", cellList: [a, b], chosenKey: "a", mode: "command", ... }
   */
  readonly getSnapshot = (): NotebookSnapshot => this.#snapshot;

  /**
   * - Runs a function after each change of the snapshot
   *
   * @param listener - what to run
   * @returns what stops it
   * @example
   * Input: subscribe(draw), then a cell is added
   * Output: draw runs once
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Connects the view on the screen
   *
   * @param screen - what the view does for the tab
   * @returns what disconnects it
   * @example
   * Input: attachScreen({ readFrame, stepTyping })
   * Output: changes of the cells reach the frame
   */
  attachScreen(screen: NotebookScreen): () => void {
    this.#screen = screen;
    return () => {
      this.#screen = null;
    };
  }

  /**
   * - Gives the content of every block, for a frame that starts
   *
   * @returns the blocks by the key of their cell
   * @example
   * Input: readBlocks() of a notebook with a Markdown cell and a cell that never ran
   * Output: one block, of the Markdown cell
   */
  readBlocks(): ReadonlyMap<string, NotebookBlockContent> {
    this.#drawnMap = this.#listBlocks();
    return new Map(
      [...this.#drawnMap].flatMap(([key, cell]) => {
        const content = toFrameContent(cell);
        return content === null ? [] : [[key, content] as const];
      }),
    );
  }

  /** Give the last font set. */
  get font(): CodeFont | undefined {
    return this.#font;
  }

  /**
   * - Gives the scroll place of the cells as it was left
   *
   * @returns the first px on the screen
   * @example
   * Input: readScrollTop() after the tab was left at 1,200 px
   * Output: 1200
   */
  readScrollTop(): number {
    return this.#scrollTop;
  }

  /**
   * - Keeps the scroll place of the cells
   *
   * @param top - the first px on the screen
   * @example
   * Input: noteScrollTop(1200)
   * Output: the tab opens there the next time it shows
   */
  noteScrollTop(top: number): void {
    this.#scrollTop = top;
  }

  /**
   * - Tells whether the chosen cell should take the focus and come into view,
   *   and forgets the wish
   *
   * @returns whether it should
   * @example
   * Input: takeFocusRequest() twice after chooseCell("a1")
   * Output: true, then false
   */
  takeFocusRequest(): boolean {
    const isWanted = this.#isFocusWanted;
    this.#isFocusWanted = false;
    return isWanted;
  }

  /**
   * - Puts the focus into the notebook: into the chosen cell, or into the text
   *
   * @example
   * Input: focus() after the notebook was opened from the tree
   * Output: the notebook keys act on the chosen cell
   */
  focus(): void {
    if (this.#snapshot.viewKind === "text") {
      this.file.focus();
    } else {
      this.#publish(this.#askFocus());
    }
  }

  /**
   * - Gives the undo history and the cursor that the editor of a cell left
   *
   * @param key - the key of the cell
   * @returns them, or null
   * @example
   * Input: readEditorMemory("a1") of a cell that was never drawn
   * Output: null
   */
  readEditorMemory(key: string): CellEditorMemory | null {
    return this.#editorMemoryMap.get(key) ?? null;
  }

  /**
   * - Keeps what the editor of a cell leaves
   *
   * @param key - the key of the cell
   * @param memory - its history and cursor
   * @example
   * Input: keepEditorMemory("a1", editor.close())
   * Output: the next editor of the cell can undo what this one typed
   */
  keepEditorMemory(key: string, memory: CellEditorMemory): void {
    this.#editorMemoryMap.set(key, memory);
  }

  /**
   * - Looks for the environments of the notebook; starts no Python
   *
   * @example
   * Input: start() of a notebook in a project after `uv sync`
   * Output: the chip names the environment, and no Python runs
   */
  start(): void {
    void this.#python.search();
  }

  /**
   * - Ends Python and takes no output from then on, before the last save
   * - The next run starts a fresh one, when the tab stays after all
   *
   * @returns once the Python has ended
   * @example
   * Input: await endPython() while a cell prints without end
   * Output: the text of the file rests, and can be saved
   */
  async endPython(): Promise<void> {
    await this.#python.end();
  }

  /**
   * - Takes the state of a Python from the notice of the core
   *
   * @param notebookNumber - the notebook it is about, which may be another tab's
   * @param state - the state
   * @example
   * Input: applyPythonNotice(1, "idle")
   * Output: the chip says Idle
   */
  applyPythonNotice(notebookNumber: number, state: NotebookPythonState): void {
    this.#python.applyNotice(notebookNumber, state);
  }

  /**
   * - Looks for environments again when a change in the folder may have made
   *   the one that was missing, such as `uv sync` in the terminal
   * - Waits until the changes rest, since uv writes many files
   *
   * @param paths - what changed, or null when anything may have
   * @example
   * Input: noteFolderChange([".venv"]) while no cell can run
   * Output: the notice goes by itself, and the cells can run
   */
  noteFolderChange(paths: readonly string[] | null): void {
    const isLikely =
      paths === null || paths.some((path) => ENVIRONMENT_PATTERN.test(path));
    if (this.#snapshot.runBlock !== null && isLikely) {
      clearTimeout(this.#searchTimer ?? undefined);
      this.#searchTimer = setTimeout(() => {
        void this.#python.search();
      }, SEARCH_REST_MS);
    }
  }

  /**
   * - Notes that the connection to the server is gone
   *
   * @example
   * Input: noteConnectionLost()
   * Output: the notebook says nothing of its own under the bar of the workspace
   */
  noteConnectionLost(): void {
    this.#publish({ isConnected: false });
  }

  /**
   * - Looks for the environments again after a new login
   *
   * @example
   * Input: noteConnected() after the connection was lost during a run
   * Output: the notebook says that a run starts a fresh Python
   */
  noteConnected(): void {
    this.#publish({ isConnected: true });
    void this.#python.search();
  }

  /**
   * - Lets go of the file and of Python, when the tab closes
   *
   * @example
   * Input: close()
   * Output: the file no longer asks the cells for its text
   */
  close(): void {
    this.#stopSlowTimer();
    clearTimeout(this.#searchTimer ?? undefined);
    void this.#python.end();
    this.#stopSource?.();
    this.#stopSource = null;
    this.#stopWatch?.();
    this.#stopWatch = null;
    this.#listeners.clear();
  }

  /**
   * - Draws the cells with another font
   *
   * @param font - the font of the settings
   * @example
   * Input: setFont({ family: "monospace", sizePx: 20 })
   * Output: the code, the outputs, and the Markdown cells are larger
   */
  setFont(font: CodeFont): void {
    this.#font = font;
    this.#screen?.readFrame()?.setFont(font);
    this.#publish({ fontSizePx: font.sizePx });
  }

  /**
   * - Opens the find bar over the cells, with the text selected in the cell
   *   that is edited, or the bar of the editor for a file that shows as text
   *
   * @param isReplaceShown - whether Replace was asked for, which only the editor can do
   * @example
   * Input: openFind(false) with "load" selected in a code cell
   * Output: the bar over the cells counts every "load"
   */
  openFind(isReplaceShown: boolean): void {
    if (this.#snapshot.viewKind === "text") {
      this.file.openFind(isReplaceShown);
    } else {
      this.find.open(isReplaceShown, this.#screen?.readSelectedText() ?? "");
    }
  }

  /**
   * - Closes the bar over the cells, and gives the focus back to the chosen cell
   *
   * @example
   * Input: closeFind() on the third match
   * Output: the cell of that match is chosen and has the focus
   */
  closeFind(): void {
    this.find.close();
    this.#publish(this.#askFocus());
  }

  /**
   * - Gives what the frame should mark in its drawings
   *
   * @returns what Find looks for, or null when the bar is closed or its query does not work
   * @example
   * Input: readMark() with "load" in the open bar
   * Output: { query: "load", isMatchCase: false, isRegex: false }
   */
  readMark(): MarkRequest {
    const { count, query, isMatchCase, isRegex } = this.find.state;
    return count === null ? null : { query, isMatchCase, isRegex };
  }

  /**
   * - Stands the contents beside the cells when there is room, or not, as the
   *   settings of every window say
   *
   * @param isShown - beside the cells when true
   * @example
   * Input: setContentsShown(false)
   * Output: the column beside the cells goes
   */
  setContentsShown(isShown: boolean): void {
    this.contents.setShown(isShown);
  }

  /**
   * - Brings a heading to the top of the view, and chooses its cell in command
   *   mode with the focus on it
   *
   * @param key - the key of its cell, as the contents name it; one that is not there is dropped
   * @param index - its place among the headings of the cell
   * @example
   * Input: goToHeading("a1", 1)
   * Output: the second heading of a1 stands at the top, and the notebook keys act on a1
   */
  goToHeading(key: string, index: number): void {
    if (this.#cellList.some((cell) => cell.key === key)) {
      this.#goTo({ kind: "heading", key, index }, true);
    }
  }

  /**
   * - Shows the cell that holds a line of the file, such as a match of the
   *   folder search, with the line of its text in view
   *
   * @param line - the line of the file, counted from 1
   * @example
   * Input: revealLine(40) where line 40 is the last line of the code of a1
   * Output: a1 is chosen, and its last line is in view
   */
  revealLine(line: number): void {
    if (this.#snapshot.viewKind === "text") {
      this.file.revealLine(line);
      return;
    }
    const text = this.file.readText();
    const place = text.trim() === "" ? null : findCellPlace(text, line);
    const key = this.#cellList[place?.index ?? -1]?.key;
    if (key !== undefined && place !== null && place.at !== null) {
      const { at } = place;
      this.#goTo({ kind: "text", key, from: at, to: at }, true);
    } else if (key !== undefined) {
      this.chooseCell(key);
    }
  }

  /**
   * - Gives the place that the screen should bring into view, and forgets it
   *
   * @returns the place, or null
   * @example
   * Input: takePlaceWish() twice after goToHeading("a1", 0)
   * Output: the heading, then null
   */
  takePlaceWish(): PlaceWish | null {
    const wish = this.#placeWish;
    this.#placeWish = null;
    return wish;
  }

  /**
   * - Gives where the headings of a drawn Markdown cell stand
   *
   * @param key - the key of the cell
   * @returns the px of each under the top of the cell; null for a cell that is not drawn
   * @example
   * Input: readHeadingTops("a1") of a cell with two headings
   * Output: [0, 240]
   */
  readHeadingTops(key: string): readonly number[] | null {
    return this.#headingTopMap.get(key) ?? null;
  }

  /**
   * - Chooses a cell, in command mode unless told otherwise
   *
   * @param key - the key of the cell
   * @param mode - the mode to be in
   * @param isFocusMoved - whether the cell takes the focus and comes into view; false when it has the focus already
   * @example
   * Input: chooseCell("a1", "edit")
   * Output: the cursor is in the cell a1
   */
  chooseCell(
    key: string,
    mode: NotebookMode = "command",
    isFocusMoved = true,
  ): void {
    const { chosenKey, cellList } = this.#snapshot;
    const isChange = key !== chosenKey || mode !== this.#snapshot.mode;
    if (
      cellList.some((cell) => cell.key === key) &&
      (isChange || isFocusMoved)
    ) {
      this.#publish({
        chosenKey: key,
        mode,
        ...(isFocusMoved ? this.#askFocus() : {}),
      });
    }
  }

  /**
   * - Keeps what was typed into a cell; the first letter of a draft puts it into the file
   *
   * @param key - the key of the cell
   * @param source - its text
   * @example
   * Input: changeSource("a1", "x = 2")
   * Output: the file is saved 1 second later, with this cell changed
   */
  changeSource(key: string, source: string): void {
    const cell = this.#snapshot.cellList.find((one) => one.key === key);
    if (cell !== undefined && cell.source !== source) {
      const changed = { ...cell, source };
      this.#cellList = this.#snapshot.isDraft
        ? [changed]
        : this.#cellList.map((one) => (one.key === key ? changed : one));
      this.#publishCells({});
      this.file.noteSourceChange();
    }
  }

  /**
   * - Adds an empty cell, chooses it, and edits it unless told otherwise
   * - In command mode the draft goes into the file before the new cell, so
   *   the key adds a cell that shows
   *
   * @param kind - what it holds
   * @param place - where it goes
   * @param mode - the mode to be in
   * @example
   * Input: addCell("markdown", "under_chosen")
   * Output: a new Markdown cell under the chosen one, with the cursor in it
   */
  addCell(
    kind: CellKind,
    place: NewCellPlace,
    mode: NotebookMode = "edit",
  ): void {
    if (mode === "command" && this.#snapshot.isDraft) {
      this.#cellList = this.#snapshot.cellList;
    }
    const cell = makeCell(
      kind,
      this.#shell.hasIds,
      new Set(this.#snapshot.cellList.map(({ key }) => key)),
    );
    const index =
      place === "under_chosen"
        ? this.#cellList.length === 0
          ? 0
          : this.#chosenIndex + 1
        : Math.min(place.index, this.#cellList.length);
    this.#change({ kind: "add", index, cell }, cell.key, mode);
  }

  /**
   * - Deletes a cell, and offers to undo it in the status bar
   *
   * @param key - the key of the cell
   * @example
   * Input: deleteCell("a1")
   * Output: the cell is gone, the next one is chosen, and the status bar says Cell deleted · Undo
   */
  deleteCell(key: string): void {
    const index = this.#cellList.findIndex((cell) => cell.key === key);
    if (this.#isInQueue(key)) {
      this.#options.onStatus(CELL_BUSY_WORDS);
    } else if (index !== -1) {
      const next = this.#cellList[index + 1] ?? this.#cellList[index - 1];
      this.#change({ kind: "delete", key }, next?.key ?? null, "command");
      this.#options.onStatus("Cell deleted", {
        label: "Undo",
        run: () => {
          this.#step("undo");
        },
      });
    }
  }

  /**
   * - Moves a cell one place up or down
   *
   * @param key - the key of the cell
   * @param step - 1 for down, -1 for up
   * @example
   * Input: moveCell("b", -1) in the cells a, b
   * Output: the cells are b, a
   */
  moveCell(key: string, step: 1 | -1): void {
    const index = this.#cellList.findIndex((cell) => cell.key === key);
    if (index !== -1) {
      const change = { kind: "move", key, toIndex: index + step } as const;
      this.#change(change, key, "command");
    }
  }

  /**
   * - Makes a cell code or Markdown; its text stays, and the outputs of code go
   *
   * @param key - the key of the cell
   * @param kind - what it holds from now on
   * @example
   * Input: switchCell("a1", "markdown")
   * Output: the text of a1 is drawn as Markdown
   */
  switchCell(key: string, kind: CellKind): void {
    if (this.#isInQueue(key)) {
      this.#options.onStatus(CELL_BUSY_WORDS);
    } else if (this.#snapshot.isDraft) {
      const draft = this.#snapshot.cellList[0];
      if (draft !== undefined && draft.kind !== kind) {
        this.#publish({ cellList: [{ ...draft, kind }] });
      }
    } else {
      const face: CellFace = {
        kind,
        outputs: [],
        runNumber: null,
        ranSource: null,
      };
      this.#change({ kind: "switch", key, face }, key, this.#snapshot.mode);
    }
  }

  /**
   * - Takes back typing in edit mode, and the last change of the cells in command mode
   *
   * @returns whether there was something
   * @example
   * Input: undo() in command mode after a cell was deleted
   * Output: true, and the cell is back with its outputs
   */
  undo(): boolean {
    return this.#undoOrRedo("undo");
  }

  /**
   * - Brings back what the last undo took
   *
   * @returns whether there was something
   * @example
   * Input: redo() after the undo of a deletion
   * Output: true, and the cell is gone again
   */
  redo(): boolean {
    return this.#undoOrRedo("redo");
  }

  /**
   * - Carries out a notebook key on the chosen cell
   *
   * @param command - what the key asks for
   * @example
   * Input: runKey("add_below")
   * Output: a new code cell under the chosen one
   */
  runKey(command: NotebookCommand): void {
    const { chosenKey: key, cellList } = this.#snapshot;
    if (key === null) {
      return;
    }
    const index = this.#chosenIndex;
    switch (command) {
      case "run":
        this.runCell(key, "stay");
        break;
      case "run_and_go_on":
        this.runCell(key, "go_on");
        break;
      case "run_and_add":
        this.runCell(key, "add");
        break;
      case "edit":
        this.chooseCell(key, "edit");
        break;
      case "leave_edit":
        this.chooseCell(key, "command");
        break;
      case "add_above":
        this.addCell("code", { index }, "command");
        break;
      case "add_below":
        this.addCell("code", { index: index + 1 }, "command");
        break;
      case "delete":
        this.deleteCell(key);
        break;
      case "make_markdown":
        this.switchCell(key, "markdown");
        break;
      case "make_code":
        this.switchCell(key, "code");
        break;
      case "choose_next":
        this.chooseCell(cellList[index + 1]?.key ?? key);
        break;
      case "choose_previous":
        this.chooseCell(cellList[index - 1]?.key ?? key);
        break;
      case "move_up":
        this.moveCell(key, -1);
        break;
      case "move_down":
        this.moveCell(key, 1);
        break;
      case "undo":
        this.#step("undo");
        break;
      case "held_key":
        break;
    }
  }

  /**
   * - Runs a code cell, or draws a Markdown cell again, and does what follows
   * - A run keeps the code of this moment, whatever is typed while it waits
   * - An empty cell is not sent, and a cell that cannot run says why
   *
   * @param key - the key of the cell
   * @param after - whether to stay, go on to the next cell, or add one
   * @example
   * Input: runCell("a1", "go_on") on the last cell
   * Output: a1 runs, and a new code cell under it takes the cursor
   */
  runCell(key: string, after: AfterRun): void {
    const { cellList } = this.#snapshot;
    const index = cellList.findIndex((cell) => cell.key === key);
    const next = cellList[index + 1];
    this.#runCells(cellList.filter((cell) => cell.key === key));
    if (after === "add" || (after === "go_on" && next === undefined)) {
      // A draft is no cell of the file, so the new one takes its place
      this.addCell("code", { index: index + 1 });
    } else {
      this.chooseCell(after === "go_on" ? (next?.key ?? key) : key);
    }
  }

  /**
   * - Runs every code cell from the top, each after the one before it ended well
   *
   * @example
   * Input: runAll() of a notebook whose second code cell fails
   * Output: the third one never runs
   */
  runAll(): void {
    this.#runCells(this.#cellList);
  }

  /**
   * - Stops the running cell, and takes the waiting ones off
   *
   * @returns once the core has the stop
   * @example
   * Input: await stopRun() while a cell sleeps
   * Output: the cell shows KeyboardInterrupt
   */
  async stopRun(): Promise<void> {
    await this.#python.stop();
  }

  /**
   * - Ends Python and starts it afresh; the outputs stay until their cells run
   *
   * @returns once the start has begun
   * @example
   * Input: await restart()
   * Output: the next run is number 1, with no variables
   */
  async restart(): Promise<void> {
    await this.#python.restart();
  }

  /**
   * - Looks for environments once more, such as after `uv sync` in the terminal
   *
   * @returns once the search has answered
   * @example
   * Input: await searchAgain() after `uv sync`
   * Output: the notice goes, and the cells can run
   */
  async searchAgain(): Promise<void> {
    await this.#python.search();
  }

  /**
   * - Uses another environment from the next run on
   *
   * @param folder - its folder, as the search names it
   * @returns once the pick is kept
   * @example
   * Input: await pickEnvironment("")
   * Output: the chip names the environment of the opened folder
   */
  async pickEnvironment(folder: string): Promise<void> {
    await this.#python.pick(folder);
  }

  /**
   * - Carries out the button of a notice
   * - Is the entry point of the copy, so a failure ends here as news
   *
   * @param action - the button
   * @param command - the command of the notice, when it has one
   * @returns once it is done
   * @example
   * Input: await runNoticeAction("copy_command", "uv sync")
   * Output: the clipboard holds "uv sync"
   */
  async runNoticeAction(
    action: NoticeAction,
    command: string | null,
  ): Promise<void> {
    switch (action) {
      case "copy_command":
        try {
          await navigator.clipboard.writeText(command ?? "");
          this.#options.onStatus("Command copied");
        } catch (error) {
          logger.warn("command_not_copied", { error });
          this.#options.onStatus("The command could not be copied.");
        }
        break;
      case "search_again":
        await this.searchAgain();
        break;
      case "try_again":
        this.#python.tryAgain();
        break;
      case "restart_python":
      case "start_python":
        await this.restart();
        break;
    }
  }

  /**
   * - Keeps the heights that the frame reported, and where the headings of a
   *   drawn Markdown cell stand
   *
   * @param heights - the blocks and their heights
   * @example
   * Input: noteHeights([{ key: "a1", height: 240 }])
   * Output: the list leaves 240 px for the block of a1
   */
  noteHeights(heights: readonly BlockHeight[]): void {
    const keySet = new Set(this.#cellList.map(({ key }) => key));
    const known = heights.filter(({ key }) => keySet.has(key));
    if (known.length > 0) {
      const blockHeightMap = new Map(this.#snapshot.blockHeightMap);
      for (const { key, height, headingTops } of known) {
        blockHeightMap.set(key, height);
        if (headingTops === undefined) {
          this.#headingTopMap.delete(key);
        } else {
          this.#headingTopMap.set(key, headingTops);
        }
      }
      this.#publish({ blockHeightMap });
    }
  }

  /**
   * - Chooses the cell of a click in the frame, and opens the source of a
   *   Markdown cell on a double click
   * - With text selected, or after a click in an output box, the focus stays
   *   in the frame, so the text can be copied and the box scrolled by key
   *
   * @param key - the cell the frame names; one that is not there is dropped
   * @param isDouble - whether it was a double click
   * @param hasSelection - whether text is selected in the frame
   * @param isInBox - whether the click fell in an output box or on its button
   * @example
   * Input: noteCellClick("a1", true, true, false) on a Markdown cell
   * Output: the source of a1 is open, with the cursor in it
   */
  noteCellClick(
    key: string,
    isDouble: boolean,
    hasSelection: boolean,
    isInBox: boolean,
  ): void {
    const cell = this.#cellList.find((one) => one.key === key);
    if (isDouble && cell?.kind === "markdown") {
      this.chooseCell(key, "edit");
    } else {
      this.chooseCell(key, "command", !hasSelection && !isInBox);
    }
  }

  /**
   * - Keeps the place of the output box of a cell, which the frame reports
   *   and takes back when it starts again
   *
   * @param key - the cell the frame names; one that is not there is dropped
   * @param state - where the box is scrolled, whether it follows, and whether it shows all
   * @example
   * Input: noteBox("a1", { top: 400, isFollowing: false, isExpanded: false })
   * Output: readBox("a1") gives it, also after the tab was left and shown again
   */
  noteBox(key: string, state: NotebookBoxState): void {
    if (this.#cellList.some((cell) => cell.key === key)) {
      this.#boxMap.set(key, state);
    }
  }

  /**
   * - Gives the place kept for the output box of a cell
   * - A box that was never touched starts at its first line, and only the
   *   box of a cell that runs or waits starts at its newest line
   *
   * @param key - the key of the cell
   * @returns the place; undefined for a cell that is none, and for a running one that was never touched, whose box follows
   * @example
   * Input: readBox("a1") for an idle cell whose box was never scrolled
   * Output: { top: 0, isFollowing: false, isExpanded: false }
   */
  readBox(key: string): NotebookBoxState | undefined {
    const kept = this.#boxMap.get(key);
    const isCell = this.#cellList.some((cell) => cell.key === key);
    return (
      kept ?? (isCell && !this.#isInQueue(key) ? IDLE_BOX_STATE : undefined)
    );
  }

  /**
   * - Gives the focus back to the cell of an output box, in command mode
   *
   * @param key - the cell the frame names; one that is not there is dropped
   * @example
   * Input: escapeBox("a1") with the focus in the box of a1
   * Output: the cell a1 is chosen and has the focus
   */
  escapeBox(key: string): void {
    this.chooseCell(key, "command");
  }

  /**
   * - Does what a clicked link asks for: a web or mail address opens outside,
   *   a file of the folder in a tab, and a heading brings its cell into view
   * - Is the entry point of the click, so a failure ends here as news
   *
   * @param target - the `href` of the link, as the frame reported it
   * @returns once it is done
   * @example
   * Input: await openLink("#daily-prices")
   * Output: the cell with the heading Daily prices is chosen
   */
  async openLink(target: string): Promise<void> {
    const link = readLinkTarget(target);
    try {
      switch (link.kind) {
        case "heading": {
          const key = findHeading(this.#cellList, link.anchor);
          if (key !== null) {
            this.chooseCell(key);
          }
          break;
        }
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
   * - Passes a step through the recent tabs to the workspace
   *
   * @param key - the step
   * @example
   * Input: runTabKey("next_tab")
   * Output: the tab used before this one shows
   */
  runTabKey(key: TabKey): void {
    this.#options.onTabKey(key);
  }

  /**
   * - Shows a problem over the cells, or takes it away
   *
   * @param problem - one sentence, or null
   * @example
   * Input: showProblem(null)
   * Output: the notice bar is gone
   */
  showProblem(problem: string | null): void {
    if (problem !== this.#snapshot.problem) {
      this.#publish({ problem });
    }
  }

  /**
   * - Asks the screen, now or when it is drawn next, to bring the chosen cell
   *   into view with the focus
   *
   * @returns the part of the snapshot that tells the screen
   * @example
   * Input: #askFocus() after 2 earlier ones
   * Output: { focusRequest: 3 }
   */
  #askFocus(): Pick<NotebookSnapshot, "focusRequest"> {
    this.#isFocusWanted = true;
    return { focusRequest: this.#snapshot.focusRequest + 1 };
  }

  /**
   * - Chooses a cell in command mode, and asks the screen to bring a place of
   *   it into view
   *
   * @param wish - the place
   * @param isFocusMoved - whether the cell takes the focus; false leaves it in the find bar
   * @example
   * Input: #goTo({ kind: "text", key: "a1", from: 40, to: 44 }, false)
   * Output: a1 is chosen, and the line of its 40th letter comes into view
   */
  #goTo(wish: PlaceWish, isFocusMoved: boolean): void {
    this.#placeWish = wish;
    this.#publish({
      chosenKey: wish.key,
      mode: "command",
      placeRequest: this.#snapshot.placeRequest + 1,
      ...(isFocusMoved ? this.#askFocus() : {}),
    });
  }

  /**
   * - Shows a match of Find, and leaves the focus in the bar
   *
   * @param match - the match
   * @example
   * Input: #goToMatch({ key: "a1", from: 40, to: 44 })
   * Output: the cell a1 is chosen, and the match is in view
   */
  #goToMatch(match: CellMatch): void {
    this.#goTo({ kind: "text", ...match }, false);
  }

  /**
   * - Tells whether a cell runs or waits its turn
   *
   * @param key - the key of the cell
   * @returns whether it does
   * @example
   * Input: #isInQueue("b") while a runs and b waits
   * Output: true
   */
  #isInQueue(key: string): boolean {
    const { runningKey, waitingKeys } = this.#snapshot.python;
    return key === runningKey || waitingKeys.includes(key);
  }

  /**
   * - Sends the code cells of a list to Python, or says why none can run
   *
   * @param cells - the cells; a Markdown cell, a raw one, and an empty one are passed over
   * @example
   * Input: #runCells([a Markdown cell, a code cell "x = 1"])
   * Output: the code cell runs
   */
  #runCells(cells: readonly NotebookCell[]): void {
    const { runBlock, isConnected } = this.#snapshot;
    const runs: QueuedRun[] = cells
      .filter(({ kind, source }) => kind === "code" && source.trim() !== "")
      .map(({ key, source }) => ({ key, code: source }));
    if (runs.length > 0) {
      if (!isConnected) {
        this.#options.onStatus("The server is not connected, so no cell runs");
      } else if (runBlock !== null) {
        this.#options.onStatus(runBlock.reason);
      } else {
        for (const { key, code } of runs.filter(
          (run) => !this.#isInQueue(run.key),
        )) {
          this.#sentCodeMap.set(key, code);
        }
        this.#python.run(runs);
      }
    }
  }

  /**
   * - Shows what the session of Python says now, and names a slow start in
   *   the status bar
   *
   * @example
   * Input: #takePython() a second after the state became "starting"
   * Output: the status bar says Starting Python in research…
   */
  #takePython(): void {
    const python = this.#python.getSnapshot();
    const wasStarting = this.#snapshot.python.state === "starting";
    const isStarting = python.state === "starting";
    this.#publish({ python });
    if (isStarting && !wasStarting) {
      this.#slowTimer = setTimeout(() => {
        const { environments } = this.#snapshot.python;
        const used = environments?.environment_list.find(
          ({ folder }) => folder === environments.used_folder,
        );
        const name = showHiddenMarks(used?.name ?? this.rootName);
        this.#options.onStatus(`Starting Python in ${name}…`);
        this.#isSlowStartShown = true;
      }, SLOW_START_MS);
    } else if (!isStarting) {
      this.#stopSlowTimer();
      if (this.#isSlowStartShown && python.running !== null) {
        // Takes the place of the line about the start, which would still show
        this.#options.onStatus(`Python ${python.running.version} is ready`);
      }
      this.#isSlowStartShown &&= python.running === null;
    }
  }

  /**
   * - Forgets the line about a slow start
   *
   * @example
   * Input: #stopSlowTimer() once Python is ready after 600 ms
   * Output: the status bar says nothing
   */
  #stopSlowTimer(): void {
    if (this.#slowTimer !== null) {
      clearTimeout(this.#slowTimer);
      this.#slowTimer = null;
    }
  }

  /**
   * - Puts what Python reported into the cells: a run that begins empties the
   *   outputs of its cell, and each output joins them
   * - An event for a cell that is gone, or while the file shows as text, is dropped
   *
   * @param event - the event
   * @example
   * Input: #hearPython({ kind: "output", cell_id: "a1", output: a printed line })
   * Output: the line shows under a1, and the file is saved with it
   */
  #hearPython(event: NotebookEvent): void {
    const key = "cell_id" in event ? event.cell_id : null;
    const cell = this.#cellList.find((one) => one.key === key);
    if (cell === undefined || this.#snapshot.viewKind === "text") {
      return;
    }
    if (event.kind === "run_started") {
      this.#setCell({
        ...cell,
        outputs: [],
        runNumber: event.run_number,
        ranSource: this.#sentCodeMap.get(cell.key) ?? cell.source,
      });
    } else if (event.kind === "cleared" && cell.outputs.length > 0) {
      this.#setCell({ ...cell, outputs: [] });
    } else if (event.kind === "output" && isObject(event.output)) {
      const outputs = addOutput(cell.outputs, event.output);
      const changed = { ...cell, outputs };
      if (this.#drawnMap.get(cell.key)?.outputs === cell.outputs) {
        // The frame has the outputs before this one, so it gets the new one alone
        this.#screen
          ?.readFrame()
          ?.appendOutput(cell.key, toFrameOutput(event.output));
        this.#drawnMap = new Map(this.#drawnMap).set(cell.key, changed);
      }
      this.#setCell(changed);
    }
  }

  /**
   * - Puts a changed cell in the place of the old one, and tells the file
   *
   * @param changed - the cell, with the key it had
   * @example
   * Input: #setCell({ ...cell, runNumber: 4 })
   * Output: the gutter shows [4], and the file is saved a moment later
   */
  #setCell(changed: NotebookCell): void {
    this.#cellList = this.#cellList.map((cell) =>
      cell.key === changed.key ? changed : cell,
    );
    this.#publishCells({});
    this.file.noteSourceChange();
  }

  /** The place of the chosen cell in the list, or -1. */
  get #chosenIndex(): number {
    const { cellList, chosenKey } = this.#snapshot;
    return cellList.findIndex(({ key }) => key === chosenKey);
  }

  /**
   * - Shows what a reading of the file gave: its cells, connected to the
   *   file, or its text with the reason
   *
   * @param reading - the reading
   * @example
   * Input: #openReading(readFile(file)) of a broken file
   * Output: the text view, with the reason not_a_notebook
   */
  #openReading(reading: NotebookReading): void {
    if (reading.status === "refused") {
      this.#openText(reading.reason);
    } else {
      this.#stopWatch?.();
      this.#stopWatch = null;
      this.#stopSource ??= this.file.connectSource({
        readText: () => this.#writeText(),
        onLoad: (before) => {
          this.#takeLoad(before);
        },
      });
      this.#shell = reading.shell;
      this.#cellList = reading.cellList;
      const { chosenKey } = this.#snapshot;
      const index = Math.max(0, this.#chosenIndex);
      const isKept = this.#cellList.some(({ key }) => key === chosenKey);
      this.#publishCells({
        viewKind: "cells",
        textReason: null,
        language: reading.shell.language,
        mode: isKept ? this.#snapshot.mode : "command",
        chosenKey: isKept
          ? chosenKey
          : (this.#cellList[Math.min(index, this.#cellList.length - 1)]?.key ??
            null),
      });
    }
  }

  /**
   * - Writes the text of the file for a save, and notes whether Folio could
   *   open it again
   *
   * @returns the text
   * @example
   * Input: #writeText() after five cells kept 12 MB each
   * Output: the text, and isTooLarge is true
   */
  #writeText(): string {
    const text = writeNotebook(this.#shell, this.#cellList);
    const isTooLarge = text.length > MAX_NOTEBOOK_CHARS;
    if (isTooLarge !== this.#snapshot.isTooLarge) {
      // The file asks in the middle of its own work, so the screens hear of it after that
      queueMicrotask(() => {
        this.#publish({ isTooLarge });
      });
    }
    return text;
  }

  /**
   * - Shows the text of a file that is no notebook in the editor, disconnects
   *   the cells, and waits for a version that is one
   * - The undo of the text can bring an older version back
   *
   * @param textReason - why
   * @example
   * Input: #openText({ kind: "not_a_notebook" })
   * Output: the text shows with its notice
   */
  #openText(textReason: NotebookTextReason): void {
    this.#stopSource?.();
    this.#stopSource = null;
    this.#history.clear();
    this.#editorMemoryMap.clear();
    this.find.close();
    this.#publish({ viewKind: "text", textReason, mode: "command" });
    let loadNumber = this.file.readLoadNumber();
    this.#stopWatch ??= this.file.subscribeText(() => {
      // The file is in the middle of its own work, so its new version is read after that
      queueMicrotask(() => {
        const next = this.file.readLoadNumber();
        if (this.#stopWatch !== null && next !== loadNumber) {
          loadNumber = next;
          this.#openReading(readFile(this.file));
        }
      });
    });
  }

  /**
   * - Reads the cells of a text that came from outside, which one undo takes back
   *
   * @param before - the text it took the place of, with its load
   * @example
   * Input: #takeLoad(before) after another program changed a cell
   * Output: the cells are those of the new text, and the chosen cell is the same one
   */
  #takeLoad(before: LoadPoint): void {
    const reading = readFile(this.file);
    if (reading.status === "read") {
      this.#history.note({ kind: "load", point: before });
    }
    this.#openReading(reading);
  }

  /**
   * - Lists the cells that have a block: a Markdown cell whose source is not
   *   open, and a code cell with outputs
   *
   * @returns the cells by their key
   * @example
   * Input: #listBlocks() while the only Markdown cell is edited
   * Output: the code cells with outputs
   */
  #listBlocks(): ReadonlyMap<string, NotebookCell> {
    return new Map(
      this.#cellList
        .filter((cell) =>
          cell.kind === "markdown"
            ? !isSourceOpen(cell, this.#snapshot) && cell.source.trim() !== ""
            : cell.kind === "code" && cell.outputs.length > 0,
        )
        .map((cell) => [cell.key, cell]),
    );
  }

  /**
   * - Forgets where the box of a block was scrolled, since its outputs are
   *   gone and the next ones begin at the first line; whether it showed
   *   everything stays
   *
   * @param key - the key of the cell
   * @example
   * Input: #forgetBoxPlace("a1") when a1 runs again
   * Output: the box of a1 follows from its first line, and keeps isExpanded
   */
  #forgetBoxPlace(key: string): void {
    const kept = this.#boxMap.get(key);
    if (kept?.isExpanded === true) {
      this.#boxMap.set(key, { top: 0, isFollowing: true, isExpanded: true });
    } else {
      this.#boxMap.delete(key);
    }
  }

  /**
   * - Brings the blocks of the frame up to the cells, sending only what changed
   *
   * @param frame - the frame
   * @example
   * Input: #syncBlocks(frame) after a Markdown cell was opened
   * Output: the frame gets remove_block for that cell
   */
  #syncBlocks(frame: NotebookPageFrame): void {
    const next = this.#listBlocks();
    for (const key of this.#drawnMap.keys()) {
      if (!next.has(key)) {
        frame.removeBlock(key);
        this.#headingTopMap.delete(key);
        this.#forgetBoxPlace(key);
      }
    }
    for (const [key, cell] of next) {
      const drawn = this.#drawnMap.get(key);
      const content =
        drawn !== undefined && isSameBlock(drawn, cell)
          ? null
          : toFrameContent(cell);
      if (content !== null) {
        frame.putBlock(key, content);
      }
    }
    this.#drawnMap = next;
  }

  /**
   * - Carries out a change of the cells, keeps the way back, and tells the file
   *
   * @param change - what to do
   * @param chosenKey - the cell that is chosen after it
   * @param mode - the mode after it
   * @example
   * Input: #change({ kind: "delete", key: "a1" }, "b2", "command")
   * Output: a1 is gone, b2 is chosen, and undo brings a1 back
   */
  #change(
    change: CellChange,
    chosenKey: string | null,
    mode: NotebookMode,
  ): void {
    const changed = changeCells(this.#cellList, change);
    if (changed !== null) {
      this.#cellList = changed.cellList;
      this.#history.note(this.#stepBack(changed.inverse));
      this.#publishCells({
        chosenKey,
        mode,
        ...this.#askFocus(),
      });
      this.file.noteSourceChange();
    }
  }

  /**
   * - Gives the step of the history that takes a change back; one that takes
   *   an added cell away keeps the cell that was chosen before it
   *
   * @param inverse - the change back
   * @returns the step
   * @example
   * Input: #stepBack({ kind: "delete", key: "n1" }) while a1 is still chosen
   * Output: { kind: "cells", change: { kind: "delete", key: "n1", backKey: "a1" } }
   */
  #stepBack(inverse: CellChange): HistoryStep {
    const { chosenKey } = this.#snapshot;
    return {
      kind: "cells",
      change:
        inverse.kind === "delete"
          ? { ...inverse, backKey: chosenKey }
          : inverse,
    };
  }

  /**
   * - Undoes or redoes in the view and the mode of the tab
   *
   * @param direction - undo or redo
   * @returns whether there was something
   * @example
   * Input: #undoOrRedo("undo") in edit mode
   * Output: the last typing of the cell is gone
   */
  #undoOrRedo(direction: "undo" | "redo"): boolean {
    const { viewKind, mode } = this.#snapshot;
    let isDone: boolean;
    if (viewKind === "text") {
      isDone = this.file[direction]();
    } else if (mode === "edit") {
      isDone = this.#screen?.stepTyping(direction) ?? false;
    } else {
      isDone = this.#step(direction);
    }
    return isDone;
  }

  /**
   * - Runs one step of the history of the cells
   * - A step whose cell is gone is passed over
   *
   * @param direction - undo or redo
   * @returns whether a step ran
   * @example
   * Input: #step("undo") after a move
   * Output: the cell is back at its place, and chosen
   */
  #step(direction: "undo" | "redo"): boolean {
    let isDone = false;
    let step = this.#history.take(direction);
    while (step !== null && !isDone) {
      if (step.kind === "load") {
        const point = this.file.returnToLoad(step.point);
        this.#history.keepOpposite(direction, { kind: "load", point });
        this.#openReading(readNotebook(step.point.text));
        isDone = true;
      } else {
        const { change } = step;
        const index = this.#chosenIndex;
        const changed = changeCells(this.#cellList, change);
        if (changed === null) {
          step = this.#history.take(direction);
        } else {
          this.#cellList = changed.cellList;
          this.#history.keepOpposite(
            direction,
            this.#stepBack(changed.inverse),
          );
          const wanted = change.kind === "add" ? change.cell.key : change.key;
          const key = [
            wanted,
            change.kind === "delete" ? change.backKey : null,
          ].find((one) => this.#cellList.some((cell) => cell.key === one));
          const near = Math.min(index, this.#cellList.length - 1);
          this.#publishCells({
            chosenKey: key ?? this.#cellList[near]?.key ?? null,
            mode: "command",
            ...this.#askFocus(),
          });
          this.file.noteSourceChange();
          isDone = true;
        }
      }
    }
    return isDone;
  }

  /**
   * - Gives the listeners the cells as they are now; a notebook with no cell
   *   shows one empty draft, which is not in the file
   *
   * @param change - what else changes
   * @example
   * Input: #publishCells({}) after the last cell was deleted
   * Output: a snapshot with isDraft true and one empty code cell
   */
  #publishCells(change: Partial<NotebookSnapshot>): void {
    const isDraft = this.#cellList.length === 0;
    let cellList = this.#cellList;
    let { chosenKey } = { ...this.#snapshot, ...change };
    if (isDraft) {
      cellList = this.#snapshot.isDraft
        ? this.#snapshot.cellList
        : [makeCell("code", this.#shell.hasIds, new Set())];
      chosenKey = cellList[0]?.key ?? null;
    }
    this.#publish({ ...change, cellList, isDraft, chosenKey });
    this.contents.noteCells(cellList);
    this.find.noteCells();
  }

  /**
   * - Gives the listeners a new snapshot with these parts changed, and the
   *   frame the blocks that changed with them
   *
   * @param change - the parts that change
   * @example
   * Input: #publish({ mode: "edit" })
   * Output: every listener runs, and getSnapshot() holds the new mode
   */
  #publish(change: Partial<NotebookSnapshot>): void {
    const next = { ...this.#snapshot, ...change };
    this.#snapshot = {
      ...next,
      runBlock: describeRunBlock(next.python, next.language),
    };
    const frame = this.#screen?.readFrame() ?? null;
    if (frame !== null && this.#snapshot.viewKind === "cells") {
      this.#syncBlocks(frame);
    }
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
