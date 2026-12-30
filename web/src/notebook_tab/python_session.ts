//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  CoreError,
  CoreManager,
  type CoreStream,
  type NotebookEvent,
  type NotebookPythonState,
} from "../bridge_client";
import { describeFailure } from "../markdown_tab";
import { logger as rootLogger } from "../sysconf";

import type { PythonProblem, PythonSnapshot } from "./notebook_types";

const logger = rootLogger.bind({ src: "src/notebook_tab/python_session.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** A notebook that nothing has asked about yet. */
const FIRST_SNAPSHOT: PythonSnapshot = {
  state: "not_started",
  isSearching: false,
  environments: null,
  running: null,
  runningKey: null,
  waitingKeys: [],
  problem: null,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One cell that waits, with the code of the moment it was asked for. */
export interface QueuedRun {
  readonly key: string;
  readonly code: string;
}

/** What makes the session of a notebook. */
export interface PythonSessionOptions {
  readonly folderNumber: number;
  readonly path: string;
  /** Called with each event, in order, after the session has taken it in. */
  readonly onEvent: (event: NotebookEvent) => void;
  /** Called after each change of the snapshot. */
  readonly onChange: () => void;
}

/** A notebook that opens at the core. */
interface NotebookOpening {
  /** Closes the notebook, also before its number has come. */
  readonly stream: Promise<CoreStream>;
  /** The number that every request about the notebook names. */
  readonly number: Promise<number>;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/**
 * The Python of one notebook, seen from the window page: its environment, the
 * queue of its runs, and its events. The one place that asks the core to run a cell.
 */
export class PythonSession {
  readonly #options: Readonly<PythonSessionOptions>;
  #snapshot: PythonSnapshot = FIRST_SNAPSHOT;
  /** Opens once, for whatever asks first; null while the notebook is closed at the core. */
  #opening: NotebookOpening | null = null;
  /** The number of the open notebook, which its notices name. */
  #number: number | null = null;
  #waitingRuns: readonly QueuedRun[] = [];
  /** The run that Python has, with its code. */
  #sentRun: QueuedRun | null = null;
  /** Settles once the core has the last run, or has refused it. */
  #sending: Promise<void> | null = null;
  /** The cells that an end of Python took off. */
  #failedRuns: readonly QueuedRun[] = [];
  /** A restart is on its way, so what Python still says is about the old one. */
  #isRestarting = false;
  /** The operator ended Python, so its stop is no news. */
  #isEndAsked = false;

  /**
   * - Prepares the session; nothing is asked of the core yet
   *
   * @param options - the notebook, and who hears its events and changes
   * @example
   * Input: new PythonSession({ folderNumber: 1, path: "a.ipynb", onEvent, onChange })
   * Output: a session whose state is "not_started"
   */
  constructor(options: Readonly<PythonSessionOptions>) {
    this.#options = options;
  }

  /**
   * - Gives what a screen shows; the same object until something changes
   *
   * @returns the state, the environments, the queue, and the problem
   * @example
   * Input: getSnapshot() while the second of three cells runs
   * Output: { state: "busy", runningKey: "b", waitingKeys: ["c"], ... }
   */
  getSnapshot(): PythonSnapshot {
    return this.#snapshot;
  }

  /**
   * - Looks for the environments of the notebook, and starts no Python
   * - Is an entry point, so a failure ends here as a problem
   *
   * @returns once the answer is in the snapshot
   * @example
   * Input: await search() in a project after `uv sync`
   * Output: environments with one entry
   */
  async search(): Promise<void> {
    this.#publish({ isSearching: true });
    try {
      const number = await this.#open();
      const { answer } = await coreManager.request(
        "search_notebook_environments",
        { notebook_number: number },
      );
      const { problem } = this.#snapshot;
      this.#publish({
        environments: answer,
        // What the last search or a missing environment said is answered now
        problem:
          problem?.kind === "search_failed" || problem?.kind === "refused"
            ? null
            : problem,
      });
    } catch (error) {
      logger.warn("environments_not_searched", {
        path: this.#options.path,
        error,
      });
      this.#publish({
        problem: { kind: "search_failed", message: describeFailure(error) },
      });
    }
    this.#publish({ isSearching: false });
  }

  /**
   * - Uses another environment from the next run on; a Python that runs in the
   *   old one ends
   * - Is an entry point, so a failure ends here as a problem
   *
   * @param folder - the folder of the environment, as the search names it
   * @returns once the core has kept the pick
   * @example
   * Input: await pick("") while Python runs in "notebooks"
   * Output: used_folder is "", and no Python runs
   */
  async pick(folder: string): Promise<void> {
    const { running, state } = this.#snapshot;
    const isLeaving =
      state !== "not_started" &&
      state !== "stopped" &&
      running?.folder !== folder;
    if (isLeaving) {
      this.#isEndAsked = true;
      this.#clearQueue();
    }
    try {
      const number = await this.#open();
      await coreManager.request("pick_notebook_environment", {
        notebook_number: number,
        environment_folder: folder,
      });
      const { environments } = this.#snapshot;
      if (environments !== null) {
        this.#publish({
          environments: { ...environments, used_folder: folder },
          problem: null,
        });
      }
    } catch (error) {
      this.#refuse("environment_not_picked", error);
    }
  }

  /**
   * - Puts cells at the end of the queue, and sends the first when nothing runs
   * - A cell that runs or waits already is not added again
   *
   * @param runs - the cells in their order, each with its code
   * @example
   * Input: run([{ key: "a", code: "1" }, { key: "b", code: "2" }])
   * Output: a is sent, and b waits
   */
  run(runs: readonly QueuedRun[]): void {
    const busyKeys = new Set(
      [this.#sentRun, ...this.#waitingRuns].map((run) => run?.key),
    );
    this.#failedRuns = [];
    this.#waitingRuns = [
      ...this.#waitingRuns,
      ...runs.filter(({ key }) => !busyKeys.has(key)),
    ];
    this.#publish({
      // Another cell in the queue does not make the running one stop
      problem:
        this.#snapshot.problem?.kind === "stop_ignored"
          ? this.#snapshot.problem
          : null,
    });
    this.#sendNext();
  }

  /**
   * - Takes the waiting cells off and interrupts the running one
   * - A Python that is still starting ends instead, since no cell runs in it
   *   that an interrupt could reach
   * - Is an entry point, so a failure ends here as a problem
   *
   * @returns once the core has the stop
   * @example
   * Input: await stop() while a cell sleeps
   * Output: waitingKeys is empty, and run_done follows
   */
  async stop(): Promise<void> {
    this.#waitingRuns = [];
    this.#publish({});
    // The interrupt must not reach Python before the cell does
    await this.#sending;
    const run = this.#sentRun;
    if (run === null || this.#number === null) {
      return;
    }
    const isStarting = this.#snapshot.running === null;
    const args = { notebook_number: this.#number };
    try {
      if (isStarting) {
        this.#isEndAsked = true;
        await coreManager.request("close_notebook_python", args);
        this.#sentRun = null;
        this.#publish({});
      } else {
        await coreManager.request("stop_notebook_cell", args);
      }
    } catch (error) {
      this.#refuse("cell_not_stopped", error);
    }
  }

  /**
   * - Ends Python and starts it afresh, also when none ran
   * - Is an entry point, so a failure ends here as a problem
   *
   * @returns once the core has begun the start
   * @example
   * Input: await restart() after a cell ignored Stop
   * Output: a Python with no variables, and no cell that waits
   */
  async restart(): Promise<void> {
    if (this.#isRestarting) {
      return;
    }
    this.#isRestarting = true;
    this.#isEndAsked = true;
    this.#clearQueue();
    this.#publish({ problem: null });
    try {
      const number = await this.#open();
      const { answer } = await coreManager.request("restart_notebook_python", {
        notebook_number: number,
      });
      this.#publish({ environments: answer });
    } catch (error) {
      this.#isRestarting = false;
      this.#refuse("python_not_restarted", error);
    }
  }

  /**
   * - Runs again the cells that a failed start took off, or searches again
   *   when there is none
   *
   * @example
   * Input: tryAgain() once the internet is back
   * Output: uv fetches ipykernel, and the cell runs
   */
  tryAgain(): void {
    if (this.#failedRuns.length > 0) {
      this.run(this.#failedRuns);
    } else {
      void this.search();
    }
  }

  /**
   * - Takes the state of a Python from the notice of the core
   *
   * @param notebookNumber - the notebook it is about; another one changes nothing
   * @param state - the state
   * @example
   * Input: applyNotice(1, "busy")
   * Output: the chip says Busy
   */
  applyNotice(notebookNumber: number, state: NotebookPythonState): void {
    if (notebookNumber !== this.#number) {
      return;
    }
    if (state === "stopped") {
      this.#publish({ state: this.#isEndAsked ? "not_started" : "stopped" });
    } else {
      this.#isEndAsked = false;
      this.#publish({ state });
    }
  }

  /**
   * - Closes the notebook at the core, which ends its Python; the next run or
   *   search opens it again
   * - Is an entry point, so a failure ends here in the log
   *
   * @returns once the Python has ended
   * @example
   * Input: await end() before the tab closes
   * Output: no Python, and no late output
   */
  async end(): Promise<void> {
    const opening = this.#opening;
    this.#opening = null;
    this.#number = null;
    this.#isRestarting = false;
    this.#clearQueue();
    this.#publish({ state: "not_started", running: null, problem: null });
    try {
      await (await opening?.stream)?.close();
    } catch (error) {
      logger.warn("notebook_not_closed", { path: this.#options.path, error });
    }
  }

  /**
   * - Opens the notebook at the core once; calls made meanwhile share it
   *
   * @returns the number of the open notebook
   * @throws CoreError when the core refuses it, and then the next call tries again
   * @example
   * Input: #open() twice
   * Output: one stream open_notebook, and the same number twice
   */
  #open(): Promise<number> {
    if (this.#opening === null) {
      const opening = this.#connect();
      this.#opening = opening;
      void opening.number.then(
        (number) => {
          // A session that ended meanwhile reads no events
          if (this.#opening === opening) {
            this.#number = number;
            void this.#readEvents(number);
          }
        },
        () => {
          if (this.#opening === opening) {
            this.#opening = null;
          }
        },
      );
    }
    return this.#opening.number;
  }

  /**
   * - Opens the stream of the notebook, whose first message gives the number;
   *   it can come before the answer of the call itself
   *
   * @returns the stream and the number, once each has come
   * @example
   * Input: #connect() of a.ipynb
   * Output: a stream, and the number 1
   */
  #connect(): NotebookOpening {
    let takeNumber: (value: number) => void = () => undefined;
    const started = new Promise<number>((resolve) => {
      takeNumber = resolve;
    });
    const stream = coreManager.openStream(
      "open_notebook",
      { folder_number: this.#options.folderNumber, path: this.#options.path },
      (message) => {
        takeNumber(message.notebook_number);
      },
    );
    return { stream, number: stream.then(() => started) };
  }

  /**
   * - Reads the events of the notebook until it closes, one batch after
   *   another, so a slow page holds Python back
   * - Is the entry point of this loop
   *
   * @param notebookNumber - the open notebook
   * @returns once the notebook is closed
   * @example
   * Input: #readEvents(1)
   * Output: onEvent runs for each event
   */
  async #readEvents(notebookNumber: number): Promise<void> {
    try {
      while (this.#number === notebookNumber) {
        const { answer } = await coreManager.request("read_notebook_events", {
          notebook_number: notebookNumber,
        });
        // The session may have ended while the answer was on its way
        for (const event of this.#number === notebookNumber ? answer : []) {
          this.#takeEvent(event);
        }
      }
    } catch (error) {
      const isClosed =
        error instanceof CoreError && error.failure.kind === "notebook_gone";
      if (this.#number === notebookNumber) {
        // The core closed the notebook, so the next run opens it again
        this.#number = null;
        this.#opening = null;
        this.#clearQueue();
        this.#publish({ state: "not_started", running: null });
      }
      if (!isClosed) {
        logger.error("notebook_events_ended", {
          path: this.#options.path,
          error,
        });
      }
    }
  }

  /**
   * - Moves the running cell and the queue with one event, then passes it on
   * - While a restart is on its way, the events of the old Python pass without
   *   a change of the queue
   *
   * @param event - the event
   * @example
   * Input: #takeEvent({ kind: "run_done", cell_id: "a", run_number: 1, outcome: "ok" })
   * Output: the next waiting cell is sent
   */
  #takeEvent(event: NotebookEvent): void {
    switch (event.kind) {
      case "ready":
        this.#isRestarting = false;
        this.#publish({
          running: {
            folder: event.environment_folder,
            version: event.python_version,
          },
          problem: null,
        });
        break;
      case "run_done":
        if (!this.#isRestarting && event.cell_id === this.#sentRun?.key) {
          this.#sentRun = null;
          if (event.outcome !== "ok") {
            this.#waitingRuns = [];
          }
          this.#publish({ problem: null });
        }
        break;
      case "stop_ignored":
        if (event.cell_id === this.#sentRun?.key) {
          this.#publish({ problem: { kind: "stop_ignored" } });
        }
        break;
      case "restarted":
        this.#isRestarting = false;
        this.#publish({});
        break;
      case "ended":
        this.#takeEnd(event.end);
        break;
      case "run_started":
      case "output":
      case "cleared":
        break;
    }
    this.#options.onEvent(event);
    this.#sendNext();
  }

  /**
   * - Takes the end of a Python: its cells leave the queue, and an end that
   *   the operator did not ask for becomes a problem
   *
   * @param end - how it ended
   * @example
   * Input: #takeEnd({ kind: "no_internet" }) while the cell a waited for the start
   * Output: problem names the end, and tryAgain runs a
   */
  #takeEnd(end: Extract<PythonProblem, { kind: "ended" }>["end"]): void {
    const isNews = end.kind !== "stopped";
    // Whoever stops Python empties the queue, which may hold a new run by now
    if (isNews) {
      const runs = [this.#sentRun, ...this.#waitingRuns];
      this.#clearQueue();
      this.#failedRuns = runs.filter((run) => run !== null);
      this.#isRestarting = false;
    }
    this.#publish({
      running: null,
      problem: isNews ? { kind: "ended", end } : this.#snapshot.problem,
    });
  }

  /**
   * - Sends the first waiting cell when none runs, none is on its way, and no
   *   restart is
   * - Is the entry point of the send, so a refusal ends here as a problem
   *
   * @example
   * Input: #sendNext() with the cells b and c waiting
   * Output: run_notebook_cell goes out for b
   */
  #sendNext(): void {
    const [run, ...rest] = this.#waitingRuns;
    if (run === undefined || this.#sentRun !== null || this.#isRestarting) {
      return;
    }
    this.#sentRun = run;
    this.#waitingRuns = rest;
    this.#publish({});
    const psSend = async (): Promise<void> => {
      try {
        const number = await this.#open();
        await coreManager.request(
          "run_notebook_cell",
          { notebook_number: number, cell_id: run.key },
          run.code,
        );
      } catch (error) {
        // A restart or an end may have emptied the queue meanwhile
        if (this.#sentRun === run) {
          const runs = [run, ...this.#waitingRuns];
          this.#clearQueue();
          this.#failedRuns = runs;
          this.#refuse("cell_not_run", error);
        }
      }
    };
    this.#sending = psSend();
  }

  /**
   * - Forgets every cell that runs or waits
   *
   * @example
   * Input: #clearQueue() while a runs and b waits
   * Output: runningKey is null, and waitingKeys is empty
   */
  #clearQueue(): void {
    this.#sentRun = null;
    this.#waitingRuns = [];
    this.#failedRuns = [];
    this.#publish({});
  }

  /**
   * - Keeps a refused call as the problem of the notebook
   * - An environment that is gone is looked for again, so the picker is right
   *
   * @param event - what failed, for the log
   * @param error - what was thrown
   * @example
   * Input: #refuse("cell_not_run", a CoreError with too_many_pythons)
   * Output: problem holds that failure
   */
  #refuse(event: string, error: unknown): void {
    const failure = error instanceof CoreError ? error.failure : null;
    logger.warn(event, { path: this.#options.path, kind: failure?.kind });
    if (
      failure?.kind === "environment_gone" ||
      failure?.kind === "no_environment" ||
      failure?.kind === "environment_broken"
    ) {
      void this.search();
    } else {
      this.#publish({
        problem: {
          kind: "refused",
          failure,
          message: describeFailure(error),
        },
      });
    }
  }

  /**
   * - Keeps a new snapshot with these parts changed and the queue as it is now
   *
   * @param change - the parts that change
   * @example
   * Input: #publish({ state: "busy" })
   * Output: onChange runs, and getSnapshot() holds the new state
   */
  #publish(change: Partial<PythonSnapshot>): void {
    this.#snapshot = {
      ...this.#snapshot,
      ...change,
      runningKey: this.#sentRun?.key ?? null,
      waitingKeys: this.#waitingRuns.map(({ key }) => key),
    };
    this.#options.onChange();
  }
}
