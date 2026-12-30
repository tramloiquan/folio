//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreManager, type TextRange } from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({
  src: "src/search_panel/quick_open_session.ts",
});

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The files opened last that the box lists when nothing is typed. */
const MAX_RECENT_ROW_COUNT = 10;

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One file of the box, with where the typed text stands in its path. */
export interface QuickOpenRow {
  readonly path: string;
  /** Null for a file listed because it was opened last. */
  readonly range: TextRange | null;
}

/** What the box draws. */
export interface QuickOpenSnapshot {
  readonly text: string;
  readonly rowList: readonly QuickOpenRow[];
  readonly selectedIndex: number;
  /** Whether the core is still listing the files of the folder. */
  readonly isPreparing: boolean;
  /** Whether the folder holds more files than Folio lists. */
  readonly isListCut: boolean;
  /** Why the files could not be listed or searched; empty otherwise. */
  readonly failureText: string;
}

//////////////////////////////////////////////////////////////////////
// QUICK OPEN SESSION CLASS
//////////////////////////////////////////////////////////////////////

/** Quick open of one open folder. */
export class QuickOpenSession {
  readonly #folderNumber: number;
  readonly #listeners = new Set<() => void>();
  #snapshot: QuickOpenSnapshot = {
    text: "",
    rowList: [],
    selectedIndex: 0,
    isPreparing: false,
    isListCut: false,
    failureText: "",
  };
  #recentPaths: readonly string[] = [];
  /** Grows at each opening and each close, so a late listing is dropped. */
  #openCount = 0;
  /** Grows at each opening, close, and letter, so a late answer is dropped. */
  #generation = 0;

  /**
   * - Starts closed with nothing typed
   *
   * @param folderNumber - the open folder
   * @example
   * Input: new QuickOpenSession(1)
   * Output: a session whose snapshot has no text and no rows
   */
  constructor(folderNumber: number) {
    this.#folderNumber = folderNumber;
  }

  /**
   * - Calls a function after each change
   *
   * @param listener - the function
   * @returns the function that stops the calls
   * @example
   * Input: const stop = quickOpen.subscribe(redraw)
   * Output: redraw runs after each change until stop()
   */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Gives what the box draws; the same object until something changes
   *
   * @returns the snapshot
   * @example
   * Input: quickOpen.getSnapshot() after open(["a.md"])
   * Output: { text: "", rowList: [{ path: "a.md", range: null }], ... }
   */
  getSnapshot = (): QuickOpenSnapshot => this.#snapshot;

  /**
   * - Clears the text, lists the files opened last, and asks the core to
   *   list the folder
   *
   * @param recentPaths - the files opened last in this window, the newest first
   * @example
   * Input: quickOpen.open(["notes/a.md", "b.md"])
   * Output: the box lists both, and the core lists the folder in the background
   */
  open(recentPaths: readonly string[]): void {
    this.#openCount += 1;
    this.#generation += 1;
    this.#recentPaths = recentPaths.slice(0, MAX_RECENT_ROW_COUNT);
    this.#qoChange({
      text: "",
      rowList: this.#recentPaths.map((path) => ({ path, range: null })),
      selectedIndex: 0,
      isPreparing: true,
      isListCut: false,
      failureText: "",
    });
    void this.#qoPrepare(this.#openCount);
  }

  /**
   * - Ignores the answers that are still on their way
   *
   * @example
   * Input: quickOpen.close() while a find is out
   * Output: its answer changes nothing
   */
  close(): void {
    this.#openCount += 1;
    this.#generation += 1;
  }

  /**
   * - Takes the typed text, and asks the core for the files that hold it
   *
   * @param text - what the operator typed
   * @example
   * Input: quickOpen.setText("tre")
   * Output: the rows become the files with "tre" in their path, once the core answers
   */
  setText(text: string): void {
    this.#generation += 1;
    if (text === "") {
      this.#qoChange({
        text,
        rowList: this.#recentPaths.map((path) => ({ path, range: null })),
        selectedIndex: 0,
        failureText: "",
      });
    } else {
      this.#qoChange({ text });
      void this.#qoFind(this.#generation, text);
    }
  }

  /**
   * - Moves the chosen row by a step, without going round
   *
   * @param step - plus one for down, minus one for up
   * @example
   * Input: quickOpen.moveSelection(1) with the first of three rows chosen
   * Output: selectedIndex is 1
   */
  moveSelection(step: number): void {
    const last = Math.max(0, this.#snapshot.rowList.length - 1);
    const selectedIndex = Math.min(
      Math.max(this.#snapshot.selectedIndex + step, 0),
      last,
    );
    if (selectedIndex !== this.#snapshot.selectedIndex) {
      this.#qoChange({ selectedIndex });
    }
  }

  /**
   * - Changes the snapshot and tells the listeners
   *
   * @param patch - the fields that change
   * @example
   * Input: #qoChange({ selectedIndex: 2 })
   * Output: the listeners run
   */
  #qoChange(patch: Partial<QuickOpenSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    this.#listeners.forEach((listener) => {
      listener();
    });
  }

  /**
   * - Asks the core to list the folder, and asks for the typed text again
   *   once the list is ready
   *
   * @param openCount - the opening that asked
   * @example
   * Input: await #qoPrepare(1)
   * Output: isPreparing is false
   */
  async #qoPrepare(openCount: number): Promise<void> {
    try {
      await coreManager.request("prepare_quick_open", {
        folder_number: this.#folderNumber,
      });
      if (openCount === this.#openCount) {
        this.#qoChange({ isPreparing: false });
      }
    } catch (error) {
      logger.error("quick_open_prepare_failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
      if (openCount === this.#openCount) {
        this.#qoChange({
          isPreparing: false,
          failureText: "The files of the folder could not be listed",
        });
      }
    }
    // A letter typed while the list was out went to a list that was not ready
    if (openCount === this.#openCount && this.#snapshot.text !== "") {
      this.setText(this.#snapshot.text);
    }
  }

  /**
   * - Asks the core for the files that hold the text, and uses the answer
   *   unless a later letter or a close has made it late
   *
   * @param generation - the letter that asked
   * @param text - the typed text
   * @example
   * Input: await #qoFind(5, "tre")
   * Output: the rows are the files of the answer, the best first
   */
  async #qoFind(generation: number, text: string): Promise<void> {
    try {
      const { answer } = await coreManager.request("find_files", {
        folder_number: this.#folderNumber,
        text,
      });
      if (generation === this.#generation) {
        this.#qoChange({
          rowList: answer.file_list.map((found) => ({
            path: found.path,
            range: found.range,
          })),
          selectedIndex: 0,
          isListCut: answer.is_list_cut,
          failureText: "",
        });
      }
    } catch (error) {
      logger.error("quick_open_find_failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
      if (generation === this.#generation) {
        this.#qoChange({ failureText: "The files could not be searched" });
      }
    }
  }
}
