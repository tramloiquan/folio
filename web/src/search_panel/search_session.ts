//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  CoreError,
  CoreManager,
  type CoreStream,
  type SearchMessage,
} from "../bridge_client";
import { logger as rootLogger } from "../sysconf";
import {
  addFound,
  type ResultFile,
  type ResultTotals,
  totalOf,
} from "./search_results";
import { failureWords, missingWords } from "./search_words";

const logger = rootLogger.bind({ src: "src/search_panel/search_session.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The wait after the last key. */
const TYPE_DELAY_MS = 300;

/** Found lines redraw the list at most this often. */
const FLUSH_DELAY_MS = 50;

const NO_TOTALS: ResultTotals = { matchCount: 0, fileCount: 0 };

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Where the search is in its life. */
export type SearchStatus =
  | "idle"
  | "waiting"
  | "searching"
  | "done"
  | "unfinished"
  | "stopped"
  | "failed";

/** What a component draws. */
export interface SearchSnapshot {
  readonly pattern: string;
  readonly isCaseSensitive: boolean;
  readonly isRegex: boolean;
  readonly status: SearchStatus;
  readonly fileList: readonly ResultFile[];
  readonly totals: ResultTotals;
  /** Whether the core stopped at its limit with more matches left. */
  readonly isCut: boolean;
  /** Whether the server read the pattern in a simpler form. */
  readonly isSimpler: boolean;
  /** What is missing in an unfinished pattern; empty otherwise. */
  readonly missingText: string;
  /** Why a search could not end; empty otherwise. */
  readonly failureText: string;
  /** The machine of a remote folder, or null for this computer. */
  readonly machineName: string | null;
  /** Grows each time the keyboard is asked for the field. */
  readonly focusCount: number;
}

/** What waits for the end of typing; the clock of the machine, or one a test moves. */
export interface SearchTimer {
  startTimer(run: () => void, delayMs: number): () => void;
}

//////////////////////////////////////////////////////////////////////
// SEARCH SESSION CLASS
//////////////////////////////////////////////////////////////////////

/** The search of one open folder, which lives longer than the panel that draws it. */
export class SearchSession {
  readonly #folderNumber: number;
  readonly #timer: SearchTimer;
  readonly #listeners = new Set<() => void>();
  #snapshot: SearchSnapshot;
  #stream: CoreStream | null = null;
  /** Grows at each new search, so a message of an older one is dropped. */
  #generation = 0;
  #stopTimer: (() => void) | null = null;
  #stopFlush: (() => void) | null = null;
  #isDisposed = false;

  /**
   * - Starts idle with no pattern
   *
   * @param folderNumber - the open folder
   * @param machineName - the server that holds the folder, or `null` for this computer
   * @param timer - waits for the end of typing; the clock of the machine unless a test gives one
   * @example
   * Input: new SearchSession(1, "web-01")
   * Output: a session whose snapshot has the status "idle"
   */
  constructor(
    folderNumber: number,
    machineName: string | null,
    timer: SearchTimer = {
      startTimer: (run, delayMs) => {
        const handle = setTimeout(run, delayMs);
        return () => {
          clearTimeout(handle);
        };
      },
    },
  ) {
    this.#folderNumber = folderNumber;
    this.#timer = timer;
    this.#snapshot = {
      pattern: "",
      isCaseSensitive: false,
      isRegex: false,
      status: "idle",
      fileList: [],
      totals: NO_TOTALS,
      isCut: false,
      isSimpler: false,
      missingText: "",
      failureText: "",
      machineName,
      focusCount: 0,
    };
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
   * Input: session.getSnapshot() before any key
   * Output: { pattern: "", status: "idle", ... }
   */
  getSnapshot = (): SearchSnapshot => this.#snapshot;

  /**
   * - Takes a new pattern, stops the running search, and starts another
   *   after the wait
   *
   * @param pattern - what the operator typed
   * @example
   * Input: session.setPattern("todo")
   * Output: the status is "waiting"; 0.3 seconds later the search starts
   */
  setPattern(pattern: string): void {
    if (!this.#isDisposed && pattern !== this.#snapshot.pattern) {
      this.#ssChange({ pattern });
      this.#ssSchedule();
    }
  }

  /**
   * - Turns Match case on or off, and searches again
   *
   * @param isCaseSensitive - the new state of the switch
   * @example
   * Input: session.setCaseSensitive(true)
   * Output: the search runs again after the wait, matching case
   */
  setCaseSensitive(isCaseSensitive: boolean): void {
    if (!this.#isDisposed) {
      this.#ssChange({ isCaseSensitive });
      this.#ssSchedule();
    }
  }

  /**
   * - Turns Regular expression on or off, and searches again
   *
   * @param isRegex - the new state of the switch
   * @example
   * Input: session.setRegex(true)
   * Output: the search runs again after the wait, reading the pattern as a regular expression
   */
  setRegex(isRegex: boolean): void {
    if (!this.#isDisposed) {
      this.#ssChange({ isRegex });
      this.#ssSchedule();
    }
  }

  /**
   * - Starts the search now, with no wait
   *
   * @example
   * Input: session.searchNow() after typing "todo"
   * Output: the stream opens at once
   */
  searchNow(): void {
    if (!this.#isDisposed && this.#snapshot.pattern !== "") {
      this.#stopTimer?.();
      this.#stopTimer = null;
      void this.#ssStart();
    }
  }

  /**
   * - Ends the search of a server, and keeps what it found
   *
   * @example
   * Input: session.stop() while web-01 searches
   * Output: the status is "stopped" and the results stay
   */
  stop(): void {
    if (this.#snapshot.status === "searching") {
      this.#generation += 1;
      void this.#ssCloseStream();
      this.#ssChange({ status: "stopped" });
    }
  }

  /**
   * - Asks the panel to take the keyboard in its field
   *
   * @example
   * Input: session.requestFocus()
   * Output: focusCount is one more, and a drawn panel focuses its field
   */
  requestFocus(): void {
    this.#ssChange({ focusCount: this.#snapshot.focusCount + 1 });
  }

  /**
   * - Stops the search and the timers for good
   *
   * @example
   * Input: session.dispose() when the folder closes
   * Output: no stream stays open and no timer runs
   */
  dispose(): void {
    this.#isDisposed = true;
    this.#generation += 1;
    this.#stopTimer?.();
    this.#stopTimer = null;
    this.#stopFlush?.();
    this.#stopFlush = null;
    void this.#ssCloseStream();
  }

  /**
   * - Changes the snapshot, and tells the listeners at once, or after the
   *   flush delay for a soft change
   *
   * @param patch - the fields that change
   * @param isSoft - true for a found line, which many follow at once
   * @example
   * Input: #ssChange({ status: "done" })
   * Output: the listeners run now
   */
  #ssChange(patch: Partial<SearchSnapshot>, isSoft = false): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    if (!isSoft) {
      this.#stopFlush?.();
      this.#stopFlush = null;
      this.#listeners.forEach((listener) => {
        listener();
      });
    } else if (this.#stopFlush === null) {
      this.#stopFlush = this.#timer.startTimer(() => {
        this.#stopFlush = null;
        this.#listeners.forEach((listener) => {
          listener();
        });
      }, FLUSH_DELAY_MS);
    }
  }

  /**
   * - Stops the running search, then waits for the end of typing before
   *   the next, or clears the results when no pattern is left
   *
   * @example
   * Input: #ssSchedule() after a letter
   * Output: the status is "waiting" and the timer runs
   */
  #ssSchedule(): void {
    this.#generation += 1;
    this.#stopTimer?.();
    this.#stopTimer = null;
    void this.#ssCloseStream();
    if (this.#snapshot.pattern === "") {
      this.#ssChange({
        status: "idle",
        fileList: [],
        totals: NO_TOTALS,
        isCut: false,
        isSimpler: false,
        missingText: "",
        failureText: "",
      });
    } else {
      this.#ssChange({ status: "waiting" });
      this.#stopTimer = this.#timer.startTimer(() => {
        this.#stopTimer = null;
        void this.#ssStart();
      }, TYPE_DELAY_MS);
    }
  }

  /**
   * - Closes the stream of the running search, which stops it in the core
   *
   * @example
   * Input: await #ssCloseStream() with a search running
   * Output: the stream is closed and the field holds none
   */
  async #ssCloseStream(): Promise<void> {
    const stream = this.#stream;
    this.#stream = null;
    try {
      await stream?.close();
    } catch (error) {
      logger.warn("search_close_failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * - Opens the stream of a new search with the pattern and the switches
   *
   * @example
   * Input: await #ssStart() with the pattern "todo"
   * Output: the status is "searching" and the messages of the core fill the snapshot
   */
  async #ssStart(): Promise<void> {
    this.#generation += 1;
    const generation = this.#generation;
    await this.#ssCloseStream();
    if (generation === this.#generation) {
      const { pattern, isCaseSensitive, isRegex } = this.#snapshot;
      this.#ssChange({ status: "searching" });
      try {
        const stream = await coreManager.openStream(
          "search_text",
          {
            folder_number: this.#folderNumber,
            pattern,
            is_case_sensitive: isCaseSensitive,
            is_regex: isRegex,
          },
          (message) => {
            this.#ssReceive(generation, message);
          },
        );
        if (generation === this.#generation) {
          this.#stream = stream;
        } else {
          await stream.close();
        }
      } catch (error) {
        logger.error("search_open_failed", {
          reason: error instanceof Error ? error.message : String(error),
        });
        if (generation === this.#generation) {
          this.#ssChange({
            status: "failed",
            failureText:
              error instanceof CoreError
                ? failureWords(error.failure)
                : failureWords({ kind: "failed", reason: "" }),
          });
        }
      }
    }
  }

  /**
   * - Applies one message of the stream to the snapshot, unless a newer
   *   search has begun
   *
   * @param generation - the search that the message belongs to
   * @param message - what the core sent
   * @example
   * Input: #ssReceive(3, { kind: "done", is_cut: false })
   * Output: the status is "done"
   */
  #ssReceive(generation: number, message: SearchMessage): void {
    if (generation !== this.#generation) {
      return;
    }
    if (message.kind === "found") {
      const fileList = addFound(this.#snapshot.fileList, message);
      this.#ssChange({ fileList, totals: totalOf(fileList) }, true);
    } else if (message.kind === "started") {
      this.#ssChange({
        status: "searching",
        fileList: [],
        totals: NO_TOTALS,
        isCut: false,
        isSimpler: message.uses_extended_patterns,
        missingText: "",
        failureText: "",
      });
    } else {
      this.#ssChange(
        message.kind === "bad_pattern"
          ? {
              status: "unfinished",
              missingText: missingWords(message.reason),
            }
          : message.kind === "done"
            ? { status: "done", isCut: message.is_cut }
            : {
                status: "failed",
                failureText: failureWords(message.error),
              },
      );
      void this.#ssCloseStream();
    }
  }
}
