//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { isolateHistory, redo, undo, undoDepth } from "@codemirror/commands";
import { StreamLanguage } from "@codemirror/language";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  openSearchPanel,
  replaceAll,
  replaceNext,
  searchPanelOpen,
  setSearchQuery,
} from "@codemirror/search";
import {
  Annotation,
  EditorState,
  type StateEffect,
  type Text,
  Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";

import {
  CoreError,
  CoreManager,
  type DocumentHead,
  type EntryArgs,
} from "../bridge_client";
import { type CodeLanguage, findLanguage } from "../code_colors";
import { logger as rootLogger } from "../sysconf";

import { PAIR_LANGUAGE } from "./auto_pairs";
import { systemClock } from "./clock";
import {
  createEditorState,
  LANGUAGE_SLOT,
  READ_ONLY_SLOT,
} from "./editor_state";
import { codeColors } from "./editor_theme";
import type {
  AttachOptions,
  EditorFileOptions,
  EditorSnapshot,
  FindCount,
  FindRequest,
  FindState,
  LoadPoint,
  SaveState,
  TextSource,
} from "./editor_types";
import { countMatches, type MatchList } from "./find_count";
import { buildQuery, explainPattern } from "./find_query";
import { HandOverRhythm } from "./hand_over_rhythm";
import { loadMark, setLoad } from "./load_mark";
import { indentFolding } from "./reading_helps";
import { smallestChange } from "./text_change";

const logger = rootLogger.bind({ src: "src/editor/editor_file.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** Marks a change that puts a text of the file into the editor, and is no edit. */
const isLoad = Annotation.define<true>();

/** Marks a change that brings in the text of a source, whose edit was noted before. */
const isFromSource = Annotation.define<true>();

/** A selection longer than this is not what the operator looks for. */
const MAX_FIND_SEED_CHARS = 100;

/** A find bar that was never opened. */
const EMPTY_FIND: FindState = {
  query: "",
  replacement: "",
  isMatchCase: false,
  isRegex: false,
  isOpen: false,
  isReplaceShown: false,
  errorMessage: null,
  count: null,
  focusRequest: 0,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A save state that stays until the core gives a better answer. */
type Problem = Extract<SaveState, { readonly status: "conflict" | "failed" }>;

/** The two calls that send the text. */
type SendName = "save_file" | "keep_my_version";

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** One open file: its text and undo history, its saves, and its find, on the screen or not. */
export class EditorFile {
  readonly folderNumber: number;
  readonly path: string;

  readonly #language: CodeLanguage | null;
  readonly #rhythm: HandOverRhythm;
  readonly #listeners = new Set<() => void>();
  readonly #textListeners = new Set<() => void>();

  // The state lives here while no view draws it
  #state: EditorState;
  #view: EditorView | null = null;
  #scroll: StateEffect<unknown> | null = null;
  #isLanguageWanted = false;
  #isTabLeaving = false;

  // The text that the file holds; null while it holds none that the editor knows
  #savedDoc: Text | null;
  #problem: Problem | null = null;
  #isSaving = false;
  #isClosed = false;
  #editNumber = 0;

  // Another holder of the newest text, and whether it changed since its text was taken in
  #source: TextSource | null = null;
  #isSourceNewer = false;
  #queue: Promise<unknown> = Promise.resolve();

  // The load that the core knows, and the oldest one whose text may be saved over it
  #coreLoad: number;
  #oldestCurrentLoad: number;

  #find: FindState = EMPTY_FIND;
  #matches: MatchList | null = null;
  #stopCount: (() => void) | null = null;

  #snapshot: EditorSnapshot;

  /**
   * - Starts from the answer of `open_file`, or from an edit that `restore_edits` brought back
   *
   * @param options - the file, its text, the head of the answer, and the clock of a test
   * @example
   * Input: new EditorFile({ folderNumber: 1, path: "a.py", text: "a = 1\n", head: { load_number: 1, is_read_only: false } })
   * Output: a file whose save state is "saved"
   */
  constructor(options: EditorFileOptions) {
    const { folderNumber, path, text, head } = options;
    const { isRestored = false, clock = systemClock } = options;
    this.folderNumber = folderNumber;
    this.path = path;
    this.#language = findLanguage(path, text);
    this.#coreLoad = head.load_number;
    this.#oldestCurrentLoad = head.load_number;
    this.#rhythm = new HandOverRhythm(clock, () => {
      void this.handOver();
    });
    this.#state = createEditorState({
      text,
      loadNumber: head.load_number,
      isReadOnly: head.is_read_only,
      isWrapped: this.#language?.id === "markdown",
      label: `Text of ${path.slice(path.lastIndexOf("/") + 1)}`,
      commands: {
        save: () => {
          void this.handOver();
          return true;
        },
        openFind: () => this.openFind(false),
        openReplace: () => this.openFind(true),
        closeFind: () => this.closeFind(),
        findNext: () => this.findNext(),
        findPrevious: () => this.findPrevious(),
        toggleMatchCase: () =>
          this.#find.isOpen &&
          this.changeFind({ isMatchCase: !this.#find.isMatchCase }),
        toggleRegex: () =>
          this.#find.isOpen &&
          this.changeFind({ isRegex: !this.#find.isRegex }),
        toggleTabLeaving: () => this.#toggleTabLeaving(),
        undo: () => this.undo(),
      },
    });
    this.#savedDoc = isRestored ? null : this.#state.doc;
    this.#snapshot = this.#buildSnapshot();
    if (isRestored) {
      this.#rhythm.noteChange();
    }
  }

  /**
   * - Gives what a screen shows of the file; the same object until something changes
   *
   * @returns the save state, the find bar, and whether the file takes edits
   * @example
   * Input: getSnapshot() after a key
   * Output: { saveState: { status: "waiting" }, isReadOnly: false, isTabLeaving: false, find }
   */
  readonly getSnapshot = (): EditorSnapshot => this.#snapshot;

  /**
   * - Runs a function after each change of the snapshot
   *
   * @param listener - what to run
   * @returns what stops it
   * @example
   * Input: subscribe(draw), then a key
   * Output: draw runs once, since the save state is now "waiting"
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Runs a function after each change of the text, such as for the rendered page
   *
   * @param listener - what to run; it calls `readText` when it wants the text
   * @returns what stops it
   * @example
   * Input: subscribeText(update), then the word "hi" typed
   * Output: update runs twice
   */
  subscribeText(listener: () => void): () => void {
    this.#textListeners.add(listener);
    return () => {
      this.#textListeners.delete(listener);
    };
  }

  /**
   * - Gives the whole text, with `\n` between its lines
   * - Takes the newest text of a connected source in first
   *
   * @returns the text
   * @example
   * Input: readText() of a file with two lines
   * Output: "a\nb"
   */
  readText(): string {
    this.#takeSourceText();
    return this.#current.doc.toString();
  }

  /**
   * - Gives how long the text is, without putting it together as `readText` does
   *
   * @returns the letters of the text, as the editor holds it
   * @example
   * Input: textLength of a file that holds "a = 1\n"
   * Output: 6
   */
  get textLength(): number {
    return this.#current.doc.length;
  }

  /**
   * - Tells which load the text grew from, so a caller can tell a loaded
   *   version, or the undo of one, from typing
   *
   * @returns the number of the load
   * @example
   * Input: readLoadNumber() after another program's version was loaded
   * Output: 2
   */
  readLoadNumber(): number {
    return this.#current.field(loadMark);
  }

  /**
   * - Draws the file in a shadow root, at the place where it was left
   * - Loads the language of the file on the first call
   *
   * @param options - the shadow root, the focus, and what gets the first line after a scroll
   * @returns what takes the file off the screen, which also hands the text over
   * @throws Error when the file is on the screen already
   * @example
   * Input: attach({ root, isFocused: true, onScroll })
   * Output: the text with the cursor in it
   */
  attach(options: AttachOptions): () => void {
    if (this.#view !== null) {
      throw new Error(`${this.path} is on the screen already`);
    }
    const view = new EditorView({
      state: this.#state,
      parent: options.root,
      root: options.root,
      dispatchTransactions: (transactions, target) => {
        target.update(transactions);
        this.#noteTransactions(transactions);
      },
      ...(this.#scroll === null ? {} : { scrollTo: this.#scroll }),
    });
    this.#view = view;
    view.setTabFocusMode(this.#isTabLeaving);
    if (this.#find.isOpen !== searchPanelOpen(view.state)) {
      this.#setFind({});
    }
    const handleScroll = (): void => {
      options.onScroll(this.readTopLine());
    };
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });
    if (options.isFocused) {
      view.focus();
    }
    let isDrawn = false;
    view.requestMeasure({
      read: () => {
        isDrawn = true;
      },
    });
    void this.#loadLanguage();
    return () => {
      void this.handOver();
      view.scrollDOM.removeEventListener("scroll", handleScroll);
      // A view that leaves before its first drawing knows no place yet
      this.#scroll = isDrawn ? view.scrollSnapshot() : this.#scroll;
      this.#state = view.state;
      this.#view = null;
      view.destroy();
    };
  }

  /**
   * - Puts the focus into the text, when it is on the screen
   *
   * @example
   * Input: focus() after a dialog closed
   * Output: the cursor blinks where it was
   */
  focus(): void {
    this.#view?.focus();
  }

  /**
   * - Tells which line is the first on the screen
   *
   * @returns the line, counted from 1; 1 when the file is not on the screen
   * @example
   * Input: readTopLine() after a scroll by 100 lines
   * Output: 101
   */
  readTopLine(): number {
    const view = this.#view;
    let line = 1;
    if (view !== null) {
      const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
      const block = view.lineBlockAtHeight(Math.max(0, top));
      line = view.state.doc.lineAt(block.from).number;
    }
    return line;
  }

  /**
   * - Scrolls a line to the top of the screen, and leaves the cursor where it is
   *
   * @param line - the line, counted from 1; one past the end means the last
   * @example
   * Input: scrollToLine(40)
   * Output: line 40 is the first on the screen
   */
  scrollToLine(line: number): void {
    const { doc } = this.#current;
    const { from } = doc.line(Math.min(Math.max(1, line), doc.lines));
    const effect = EditorView.scrollIntoView(from, { y: "start", yMargin: 0 });
    if (this.#view === null) {
      this.#scroll = effect;
    } else {
      this.#view.dispatch({ effects: effect });
    }
  }

  /**
   * - Puts the cursor at the start of a line, and scrolls the line to the middle of the screen
   * - Works with the file on the screen or off it, and the next drawing shows the place
   *
   * @param line - the line, counted from 1; one past the end means the last
   * @example
   * Input: revealLine(40) in a file of 100 lines
   * Output: the cursor is at the start of line 40, which is in the middle of the screen
   */
  revealLine(line: number): void {
    const { doc } = this.#current;
    const { from } = doc.line(Math.min(Math.max(1, line), doc.lines));
    const effect = EditorView.scrollIntoView(from, { y: "center" });
    if (this.#view === null) {
      this.#dispatch({ selection: { anchor: from } });
      this.#scroll = effect;
    } else {
      this.#dispatch({ selection: { anchor: from }, effects: effect });
    }
  }

  /**
   * - Gives the selected text, so a search can start from it
   *
   * @returns the text, or an empty text when nothing is selected, the selection spans lines, or it is long
   * @example
   * Input: readSelectedText() with "loadOrders" selected
   * Output: "loadOrders"
   */
  readSelectedText(): string {
    const { from, to } = this.#current.selection.main;
    const text =
      to - from > MAX_FIND_SEED_CHARS ? "" : this.#current.sliceDoc(from, to);
    return text.includes("\n") ? "" : text;
  }

  /**
   * - Measures the text anew, after the font or its size changed
   * - A view keeps the width of a character and the height of a line, so it starts
   *   again from its state, at the place where it was
   * - A file off the screen is measured when it is drawn
   *
   * @example
   * Input: remeasure() after --text-editor became 1.25rem
   * Output: the line numbers and the cursor fit the larger lines
   */
  remeasure(): void {
    const view = this.#view;
    if (view !== null) {
      const scroll = view.scrollSnapshot();
      view.setState(view.state);
      view.setTabFocusMode(this.#isTabLeaving);
      view.dispatch({ effects: scroll });
    }
  }

  /**
   * - Takes the last change back, also when that change brought a text that takes no edits
   *
   * @returns whether there was one
   * @example
   * Input: undo() after the word "hi" typed without a pause
   * Output: true, and the word is gone
   */
  undo(): boolean {
    if (this.#current.readOnly && undoDepth(this.#current) > 0) {
      this.#dispatch({
        effects: READ_ONLY_SLOT.reconfigure(EditorState.readOnly.of(false)),
      });
    }
    return undo(this.#target);
  }

  /**
   * - Brings back the change that the last undo took
   *
   * @returns whether there was one
   * @example
   * Input: redo() after undo()
   * Output: true, and the text is as before the undo
   */
  redo(): boolean {
    return redo(this.#target);
  }

  /**
   * - Lets a source hold the newest text, such as the cells of a notebook, so
   *   the file asks for it only when it saves, or when its text is read
   *
   * @param source - what gives the text and hears of a loaded one
   * @returns what takes its last text in and disconnects it; the undo history
   *   stays, so one undo brings an older text back
   * @throws Error when a source is connected already
   * @example
   * Input: connectSource({ readText, onLoad }), then noteSourceChange()
   * Output: 1 second later the core gets save_file with what readText gives
   */
  connectSource(source: TextSource): () => void {
    if (this.#source !== null) {
      throw new Error(`${this.path} has a source already`);
    }
    this.#source = source;
    return () => {
      this.#takeSourceText();
      this.#source = null;
    };
  }

  /**
   * - Notes a change that the source holds, so the text is due as after a typed letter
   *
   * @example
   * Input: noteSourceChange() after a cell was deleted
   * Output: the save state is "waiting", and the text is due in 1 second
   */
  noteSourceChange(): void {
    this.#isSourceNewer = true;
    this.#noteEdit();
    this.#publish();
  }

  /**
   * - Puts an earlier text back with the load it grew from, as an undo of a
   *   loaded version does; the core then finds the conflict by itself
   * - The source hears no `onLoad`, since it asked for this step
   *
   * @param point - the text and its load
   * @returns the point it took the place of, for the way back
   * @example
   * Input: returnToLoad({ text: "mine", loadNumber: 1, isReadOnly: false }) after load 2
   * Output: { text: "theirs", loadNumber: 2, isReadOnly: false }, and the text is "mine"
   */
  returnToLoad(point: LoadPoint): LoadPoint {
    const before = this.#readPoint();
    const change = smallestChange(before.text, point.text);
    this.#dispatch({
      ...(change === null ? {} : { changes: change }),
      effects: [
        setLoad.of(point.loadNumber),
        READ_ONLY_SLOT.reconfigure(EditorState.readOnly.of(point.isReadOnly)),
      ],
      annotations: Transaction.addToHistory.of(false),
    });
    return before;
  }

  /**
   * - Hands the text to the core now, when it changed since the last save
   *
   * @returns once every change made before the call is handled; the save state says how it went
   * @example
   * Input: await handOver() 200 ms after a key
   * Output: the core got save_file, and the save state is "saved"
   */
  handOver(): Promise<void> {
    return this.#enqueue(async () => {
      this.#takeSourceText();
      if (this.#isWaiting) {
        await this.#send("save_file");
      } else {
        this.#rhythm.reset();
        // A cell that was changed and changed back leaves nothing to save
        this.#publish();
      }
    });
  }

  /**
   * - Writes the operator's text over a file that another program changed or deleted
   * - Brings that text back first while the other version is on the screen
   *
   * @returns once the core answered; the save state says how it went
   * @example
   * Input: await keepMyVersion() with the save state "conflict"
   * Output: the core got keep_my_version, and the save state is "saved"
   */
  keepMyVersion(): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#problem?.status === "conflict" && this.#problem.isOtherShown) {
        const before = this.#readPoint();
        this.undo();
        this.#source?.onLoad(before);
      }
      await this.#send("keep_my_version");
    });
  }

  /**
   * - Shows the text that another program wrote; one undo brings the operator's text back
   * - The save state stays "conflict" until the operator edits that text or keeps their own
   *
   * @returns once the text is on the screen
   * @throws CoreError when the file cannot be read, such as `not_found`; the text stays as it is
   * @example
   * Input: await loadOtherVersion() with the save state "conflict"
   * Output: the text of the file, and { status: "conflict", change: "changed", isOtherShown: true }
   */
  loadOtherVersion(): Promise<void> {
    return this.#enqueue(async () => {
      const { answer, payload } = await coreManager.request(
        "load_other_version",
        this.#entry,
      );
      const isSame = payload === this.readText();
      this.#showLoad(payload, answer);
      this.#problem = isSame
        ? null
        : { status: "conflict", change: "changed", isOtherShown: true };
      this.#publish();
    });
  }

  /**
   * - Asks the core whether another program changed the file
   * - Loads the new text when no edit waits; otherwise the save state becomes "conflict"
   * - A new text that cannot be read leaves the state at "conflict" too
   *
   * @returns once the answer is dealt with
   * @throws CoreError when the core cannot look at the file, or cannot read its new text
   * @example
   * Input: await checkFile() after another program wrote "b = 2\n", with no edit waiting
   * Output: the text is "b = 2\n", and the save state is "saved"
   */
  checkFile(): Promise<void> {
    return this.#enqueue(async () => {
      const { answer: change } = await coreManager.request(
        "check_file",
        this.#entry,
      );
      const isConflict = this.#problem?.status === "conflict";
      const isOtherShown =
        this.#problem?.status === "conflict" && this.#problem.isOtherShown;
      if (change === null) {
        // The file holds what it held before, so the reason to ask is gone
        this.#problem = isConflict ? null : this.#problem;
        if (isConflict && this.#isWaiting) {
          await this.#send("save_file");
        }
      } else {
        const isReloaded =
          change === "changed" && !isConflict && !this.#isWaiting;
        this.#problem = { status: "conflict", change, isOtherShown };
        if (change === "deleted" && !isOtherShown) {
          this.#savedDoc = null;
        }
        if (isReloaded) {
          await this.#reload().finally(() => {
            this.#publish();
          });
        }
      }
      this.#publish();
    });
  }

  /**
   * - Ends the file: the core forgets it, and gives up an edit that still waits
   * - A caller that wants the edit saved awaits `handOver` first
   *
   * @returns once the core forgot the file
   * @throws CoreError when the core cannot give the edit up
   * @example
   * Input: await close() with the save state "saved"
   * Output: the core got discard_file, and later calls of the file send nothing
   */
  close(): Promise<void> {
    this.#rhythm.reset();
    this.#stopCount?.();
    return this.#enqueue(async () => {
      this.#isClosed = true;
      await coreManager.request("discard_file", this.#entry);
    });
  }

  /**
   * - Opens the find bar, and puts the focus into its field
   * - A short selection inside one line becomes the query
   *
   * @param isReplaceShown - whether the replace row shows too; a read-only file has none
   * @returns true, since the bar can always open
   * @example
   * Input: openFind(false) with "load" selected
   * Output: the bar with the query "load" and its count
   */
  openFind(isReplaceShown: boolean): boolean {
    const { selection, readOnly } = this.#current;
    const { from, to } = selection.main;
    const seed =
      to - from > MAX_FIND_SEED_CHARS ? "" : this.#current.sliceDoc(from, to);
    const isSeed = seed !== "" && !seed.includes("\n");
    this.#setFind({
      isOpen: true,
      isReplaceShown:
        (isReplaceShown || this.#find.isReplaceShown) && !readOnly,
      query: isSeed && !this.#find.isRegex ? seed : this.#find.query,
      focusRequest: this.#find.focusRequest + 1,
    });
    return true;
  }

  /**
   * - Changes what the bar looks for, and selects the first match from the cursor on
   *
   * @param change - the parts that change
   * @returns true, since a change always counts
   * @example
   * Input: changeFind({ query: "load" })
   * Output: the next "load" is selected, and the bar counts them all
   */
  changeFind(change: Partial<FindRequest>): boolean {
    this.#setFind(change);
    if (change.replacement === undefined) {
      this.#selectFirstMatch();
    }
    return true;
  }

  /**
   * - Selects the next match, and starts again at the top after the last
   *
   * @returns whether there is a match
   * @example
   * Input: findNext() with the last of 3 matches selected
   * Output: true, and the count says 1 of 3
   */
  findNext(): boolean {
    return this.#runFind(findNext);
  }

  /**
   * - Selects the match before the cursor, and goes on from the end after the first
   *
   * @returns whether there is a match
   * @example
   * Input: findPrevious() with the first of 3 matches selected
   * Output: true, and the count says 3 of 3
   */
  findPrevious(): boolean {
    return this.#runFind(findPrevious);
  }

  /**
   * - Replaces the selected match and selects the next one
   *
   * @returns whether there is a match
   * @example
   * Input: replaceNext() on "a a" with the query "a", the replacement "b", and the first match selected
   * Output: true, and the text is "b a"
   */
  replaceNext(): boolean {
    return this.#runFind(replaceNext);
  }

  /**
   * - Replaces every match in one step, which one undo takes back
   *
   * @returns whether there is a match
   * @example
   * Input: replaceAll() on "a a" with the query "a" and the replacement "b"
   * Output: true, and the text is "b b"
   */
  replaceAll(): boolean {
    return this.#runFind(replaceAll);
  }

  /**
   * - Closes the find bar and gives the focus back to the text
   *
   * @returns whether the bar was open
   * @example
   * Input: closeFind() with the bar open
   * Output: true, and the last match is still selected
   */
  closeFind(): boolean {
    const isOpen = this.#find.isOpen;
    if (isOpen) {
      this.#setFind({ isOpen: false, isReplaceShown: false });
      this.focus();
    }
    return isOpen;
  }

  /**
   * - Runs the shortcut of a key that was pressed in the find bar
   *
   * @param event - the key press
   * @returns whether the key is a shortcut, so the page must not use it again
   * @example
   * Input: runFindKey(the press of F3)
   * Output: true, and the next match is selected
   */
  runFindKey(event: KeyboardEvent): boolean {
    return (
      this.#view !== null && runScopeHandlers(this.#view, event, "find-bar")
    );
  }

  /** The state of the text, wherever it lives now. */
  get #current(): EditorState {
    return this.#view?.state ?? this.#state;
  }

  /** What a command of CodeMirror works on, with or without a view. */
  get #target(): {
    readonly state: EditorState;
    readonly dispatch: (transaction: Transaction) => void;
  } {
    return {
      state: this.#current,
      dispatch: (transaction) => {
        this.#dispatch(transaction);
      },
    };
  }

  /** The file as the core names it. */
  get #entry(): EntryArgs {
    return { folder_number: this.folderNumber, path: this.path };
  }

  /** Whether the text holds a change that is not in the file. */
  get #isWaiting(): boolean {
    return this.#isSourceNewer || this.#current.doc !== this.#savedDoc;
  }

  /** Whether the text is older than the version the core knows, so the core must ask. */
  get #isStale(): boolean {
    return this.#current.field(loadMark) < this.#oldestCurrentLoad;
  }

  /**
   * - Gives the text as it is now, with its load
   *
   * @returns the point to which `returnToLoad` can go back
   * @example
   * Input: #readPoint() of a file that was opened with "a"
   * Output: { text: "a", loadNumber: 1, isReadOnly: false }
   */
  #readPoint(): LoadPoint {
    const text = this.readText();
    const { readOnly: isReadOnly } = this.#current;
    return { text, loadNumber: this.#current.field(loadMark), isReadOnly };
  }

  /**
   * - Brings the newest text of a connected source into the state, outside the undo history
   *
   * @example
   * Input: #takeSourceText() after noteSourceChange()
   * Output: the state holds the text of the source
   */
  #takeSourceText(): void {
    if (this.#source !== null && this.#isSourceNewer) {
      this.#isSourceNewer = false;
      const change = smallestChange(
        this.#current.doc.toString(),
        this.#source.readText(),
      );
      if (change !== null) {
        this.#dispatch({
          changes: change,
          annotations: [
            isFromSource.of(true),
            Transaction.addToHistory.of(false),
          ],
        });
      }
    }
  }

  /**
   * - Notes an edit of the operator: the other version of a conflict is now
   *   their text or their own came back, and the text is due after the pause
   *
   * @example
   * Input: #noteEdit() after a typed letter
   * Output: the text is due in 1 second
   */
  #noteEdit(): void {
    if (this.#problem?.status === "conflict" && this.#problem.isOtherShown) {
      this.#problem = this.#isStale
        ? { ...this.#problem, isOtherShown: false }
        : null;
    }
    this.#rhythm.noteChange();
  }

  /**
   * - Changes the state, on the screen or off it
   *
   * @param change - one transaction or its description
   * @example
   * Input: #dispatch({ changes: { from: 0, insert: "a" } })
   * Output: the text starts with "a", and the listeners know
   */
  #dispatch(change: Transaction | TransactionSpec): void {
    const transaction =
      change instanceof Transaction ? change : this.#current.update(change);
    if (this.#view === null) {
      this.#state = transaction.state;
      this.#scroll = this.#scroll?.map(transaction.changes) ?? null;
      this.#noteTransactions([transaction]);
    } else {
      this.#view.dispatch(transaction);
    }
  }

  /**
   * - Follows what happened to the text: the save state, the rhythm, the count, and the listeners
   *
   * @param transactions - the changes that the state now holds
   * @example
   * Input: #noteTransactions([a typed letter])
   * Output: the save state is "waiting", and the text is due in 1 second
   */
  #noteTransactions(transactions: readonly Transaction[]): void {
    const isEdit = transactions.some(
      (transaction) =>
        transaction.docChanged &&
        transaction.annotation(isLoad) === undefined &&
        transaction.annotation(isFromSource) === undefined,
    );
    if (isEdit) {
      this.#noteEdit();
    }
    if (transactions.some((transaction) => transaction.docChanged)) {
      this.#recount();
      for (const listener of this.#textListeners) {
        listener();
      }
    } else if (transactions.some((transaction) => transaction.selection)) {
      this.#setCount();
    }
    this.#publish();
  }

  /**
   * - Runs jobs of the file one after another, so two answers of the core cannot cross
   *
   * @param job - the next job; none runs once the file is closed
   * @returns the end of the job, with its error
   * @example
   * Input: two calls of handOver in a row
   * Output: the second starts when the core has answered the first
   */
  #enqueue(job: () => Promise<void>): Promise<void> {
    const end = this.#queue.then(() => (this.#isClosed ? undefined : job()));
    // The caller gets the error, and the next job runs all the same
    this.#queue = end.catch(() => undefined);
    return end;
  }

  /**
   * - Sends the whole text to the core, and keeps its answer as the save state
   * - Is the entry point of every save, so an error ends here as a state
   *
   * @param name - `save_file`, or `keep_my_version` to write over an outside change
   * @returns once the core answered
   * @example
   * Input: #send("save_file") while the disk is full
   * Output: the save state is { status: "failed", failure: { kind: "failed", reason: "no space left" } }
   */
  async #send(name: SendName): Promise<void> {
    this.#takeSourceText();
    this.#rhythm.reset();
    const { doc } = this.#current;
    const isForced = name === "keep_my_version";
    const isStale = this.#isStale;
    // A stale text keeps its own number, which makes the core ask
    const loadNumber = isStale ? this.#current.field(loadMark) : this.#coreLoad;
    this.#editNumber += 1;
    this.#isSaving = true;
    this.#publish();
    try {
      const { answer } = await coreManager.request(
        name,
        {
          ...this.#entry,
          load_number: loadNumber,
          edit_number: this.#editNumber,
        },
        doc.toString(),
      );
      if (answer.kind === "saved") {
        this.#savedDoc = doc;
        this.#problem = null;
        this.#coreLoad = loadNumber;
      } else {
        // The core drops a text older than one it holds, and then the operator decides too
        const change = answer.kind === "conflict" ? answer.change : "changed";
        this.#problem = { status: "conflict", change, isOtherShown: false };
      }
      if (isForced && answer.kind !== "conflict") {
        // The operator chose, so every text up to here may go over the file
        this.#oldestCurrentLoad = 0;
      }
      if (isForced && isStale && answer.kind === "superseded") {
        await this.#send(name);
      }
    } catch (error) {
      logger.warn("text_not_saved", { path: this.path, error });
      const failure =
        error instanceof CoreError
          ? error.failure
          : ({ kind: "failed", reason: String(error) } as const);
      this.#problem = { status: "failed", failure };
    }
    this.#isSaving = false;
    this.#publish();
  }

  /**
   * - Loads the file again after an outside change, when no edit waits
   * - An edit typed while the text was on its way stays, and becomes a conflict
   *
   * @returns once the text is shown
   * @throws CoreError when the new text cannot be read
   * @example
   * Input: #reload() after another program wrote "b"
   * Output: the text is "b", and one undo shows the text before
   */
  async #reload(): Promise<void> {
    const { answer, payload } = await coreManager.request(
      "open_file",
      this.#entry,
    );
    if (this.#isWaiting) {
      this.#coreLoad = answer.load_number;
      this.#oldestCurrentLoad = answer.load_number;
      this.#problem = {
        status: "conflict",
        change: "changed",
        isOtherShown: false,
      };
    } else {
      this.#showLoad(payload, answer);
      this.#problem = null;
    }
  }

  /**
   * - Puts a text of the file into the editor as one step of the undo history, which carries the load
   *
   * @param text - the text of the file
   * @param head - what came with it
   * @example
   * Input: #showLoad("b", { load_number: 2, is_read_only: false })
   * Output: the text is "b" from load 2; undo gives the text before, from load 1
   */
  #showLoad(text: string, head: DocumentHead): void {
    const before = this.#readPoint();
    const change = smallestChange(before.text, text);
    this.#rhythm.reset();
    this.#coreLoad = head.load_number;
    this.#oldestCurrentLoad = head.load_number;
    this.#dispatch({
      ...(change === null ? {} : { changes: change }),
      effects: [
        setLoad.of(head.load_number),
        READ_ONLY_SLOT.reconfigure(EditorState.readOnly.of(head.is_read_only)),
      ],
      annotations: [isLoad.of(true), isolateHistory.of("full")],
    });
    this.#savedDoc = this.#current.doc;
    this.#source?.onLoad(before);
  }

  /**
   * - Loads the language of the file once, and colors the text with it
   * - Is an entry point: without its language the text stays plain and can be edited
   *
   * @returns once the colors are there
   * @example
   * Input: #loadLanguage() for "a.py"
   * Output: `def` is drawn in the color of keywords
   */
  async #loadLanguage(): Promise<void> {
    if (this.#language === null || this.#isLanguageWanted) {
      return;
    }
    this.#isLanguageWanted = true;
    try {
      const language = await this.#language.load();
      // A parser of the old CodeMirror knows no blocks, so its lines fold by their indent
      const folding = language instanceof StreamLanguage ? indentFolding : [];
      this.#dispatch({
        effects: LANGUAGE_SLOT.reconfigure([
          language,
          folding,
          codeColors(this.#language),
          PAIR_LANGUAGE.of(this.#language.id),
        ]),
      });
    } catch (error) {
      logger.error("language_not_loaded", { id: this.#language.id, error });
    }
  }

  /**
   * - Lets Tab move the focus out of the editor, or indent again
   *
   * @returns true, since the key always has something to do
   * @example
   * Input: #toggleTabLeaving(), then Tab
   * Output: the focus is on the next control of the window
   */
  #toggleTabLeaving(): boolean {
    this.#isTabLeaving = !this.#isTabLeaving;
    this.#view?.setTabFocusMode(this.#isTabLeaving);
    this.#publish();
    return true;
  }

  /**
   * - Runs a find command of CodeMirror when the query works; an unfinished one does nothing
   *
   * @param command - the command
   * @returns whether it found something
   * @example
   * Input: #runFind(findNext) with the query "("  as an expression
   * Output: false
   */
  #runFind(command: (view: EditorView) => boolean): boolean {
    const isReady = buildQuery(this.#find).valid && this.#find.isOpen;
    return this.#view !== null && isReady && command(this.#view);
  }

  /**
   * - Changes the find bar, and tells CodeMirror what to mark
   *
   * @param change - the parts that change
   * @example
   * Input: #setFind({ query: "a" })
   * Output: every "a" on the screen has a mark, and the count runs
   */
  #setFind(change: Partial<FindState>): void {
    const next = { ...this.#find, ...change };
    const errorMessage =
      next.isRegex && next.query !== "" ? explainPattern(next.query) : null;
    this.#find = { ...next, errorMessage };
    const view = this.#view;
    if (view !== null) {
      if (next.isOpen && !searchPanelOpen(view.state)) {
        openSearchPanel(view);
      } else if (!next.isOpen) {
        closeSearchPanel(view);
      }
    }
    this.#dispatch({ effects: setSearchQuery.of(buildQuery(next)) });
    this.#recount();
    this.#publish();
  }

  /**
   * - Selects the first match at or after the start of the selection, or the first of the text
   *
   * @example
   * Input: #selectFirstMatch() with the query "lo" and "l" selected in "load"
   * Output: "lo" of the same word is selected
   */
  #selectFirstMatch(): void {
    const state = this.#current;
    const query = buildQuery(this.#find);
    if (query.valid) {
      const { from } = state.selection.main;
      const after = query.getCursor(state, from).next();
      const match = after.done === true ? query.getCursor(state).next() : after;
      if (match.done !== true) {
        const { from: anchor, to: head } = match.value;
        this.#dispatch({
          selection: { anchor, head },
          effects: EditorView.scrollIntoView(anchor, { y: "center" }),
          userEvent: "select.search",
        });
      }
    }
  }

  /**
   * - Starts the count of the matches again, because the text or the query changed
   *
   * @example
   * Input: #recount() after a key in a text of 10 MB
   * Output: the bar shows the last count for a moment, then the new one
   */
  #recount(): void {
    this.#stopCount?.();
    this.#stopCount = null;
    this.#matches = null;
    const query = buildQuery(this.#find);
    if (this.#find.isOpen && query.valid) {
      this.#stopCount = countMatches(this.#current, query, (matches) => {
        this.#matches = matches;
        this.#setCount();
        this.#publish();
      });
    } else if (this.#find.count !== null) {
      this.#find = { ...this.#find, count: null };
    }
  }

  /**
   * - Works out which match is selected
   *
   * @example
   * Input: #setCount() with matches at 0, 4, and 9, and the selection at 4
   * Output: { total: 3, index: 2, isCut: false }
   */
  #setCount(): void {
    if (this.#matches !== null) {
      const { startList, isCut } = this.#matches;
      const { from, empty } = this.#current.selection.main;
      const index = empty ? 0 : startList.indexOf(from) + 1;
      const count: FindCount = { total: startList.length, index, isCut };
      this.#find = { ...this.#find, count };
    }
  }

  /**
   * - Builds the snapshot from the parts of the file
   *
   * @returns a new snapshot
   * @example
   * Input: #buildSnapshot() while a save runs and nothing failed before
   * Output: a snapshot whose save state is "saving"
   */
  #buildSnapshot(): EditorSnapshot {
    const calmState: SaveState = this.#isSaving
      ? { status: "saving" }
      : { status: this.#isWaiting ? "waiting" : "saved" };
    return {
      saveState: this.#problem ?? calmState,
      isReadOnly: this.#current.readOnly,
      isTabLeaving: this.#isTabLeaving,
      find: this.#find,
    };
  }

  /**
   * - Gives the listeners a new snapshot, unless nothing they show has changed
   *
   * @example
   * Input: #publish() after the second of two typed letters
   * Output: no listener runs, since the save state was "waiting" already
   */
  #publish(): void {
    const next = this.#buildSnapshot();
    const last = this.#snapshot;
    const isSame =
      next.isReadOnly === last.isReadOnly &&
      next.isTabLeaving === last.isTabLeaving &&
      next.find === last.find &&
      (next.saveState === last.saveState ||
        (next.saveState.status === last.saveState.status &&
          this.#problem === null));
    if (!isSame) {
      this.#snapshot = next;
      for (const listener of this.#listeners) {
        listener();
      }
    }
  }
}
