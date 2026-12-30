//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type CallError,
  CoreError,
  type CoreStandIn,
  type NotebookEnvironment,
  type NotebookEnvironments,
  type NotebookEvent,
  type StandInHandlers,
} from "../src/bridge_client";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The number of the one notebook that a test opens. */
export const NOTEBOOK_NUMBER = 1;

/** An environment in the opened folder, without ipykernel. */
export const NEAR_ENVIRONMENT: NotebookEnvironment = {
  folder: "",
  name: "prices",
  python_version: "3.12.8",
  has_ipykernel: false,
  is_broken: false,
};

/** What a search finds in a project after `uv sync`. */
export const FOUND_SEARCH: NotebookEnvironments = {
  host: null,
  environment_list: [NEAR_ENVIRONMENT],
  used_folder: "",
  fix: null,
  first_folder: "notes",
  has_uv: true,
};

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/**
 * What the core answers about one notebook, with a test in the place of its
 * Python: the test hands over each event, and reads what the page asked for.
 */
export class NotebookPython {
  /** Each request about the notebook, in order, with the cell and its code for a run. */
  readonly callList: string[] = [];
  /** What the next searches answer. */
  environments: NotebookEnvironments = FOUND_SEARCH;
  /** What the next run is refused with, or null. */
  refusal: CallError | null = null;
  #standIn: CoreStandIn | null = null;
  #waitingEvents: NotebookEvent[] = [];
  #giveEvents: (() => void) | null = null;

  /** The handlers for `installCoreStandIn`. */
  get handlers(): StandInHandlers {
    const done = { answer: null, payload: null } as const;
    return {
      open_notebook: () => {
        this.callList.push("open_notebook");
        // The core says the number once the stream is there
        setTimeout(() => {
          this.#standIn?.send("open_notebook", {
            kind: "started",
            notebook_number: NOTEBOOK_NUMBER,
          });
        }, 0);
      },
      search_notebook_environments: () => {
        this.callList.push("search");
        return { answer: this.environments, payload: null };
      },
      pick_notebook_environment: ({ environment_folder: folder }) => {
        this.callList.push(`pick ${folder}`);
        return done;
      },
      run_notebook_cell: ({ cell_id: cellId }, code) => {
        this.callList.push(`run ${cellId}: ${code}`);
        if (this.refusal !== null) {
          throw new CoreError(this.refusal);
        }
        return done;
      },
      stop_notebook_cell: () => {
        this.callList.push("stop");
        return done;
      },
      restart_notebook_python: () => {
        this.callList.push("restart");
        return { answer: this.environments, payload: null };
      },
      close_notebook_python: () => {
        this.callList.push("close_python");
        return done;
      },
      read_notebook_events: async () => {
        if (this.#waitingEvents.length === 0) {
          await new Promise<void>((resolve) => {
            this.#giveEvents = resolve;
          });
        }
        const answer = this.#waitingEvents;
        this.#waitingEvents = [];
        return { answer, payload: null };
      },
    };
  }

  /**
   * - Connects the stand-in, which carries the number of the notebook
   *
   * @param standIn - the installed stand-in
   * @example
   * Input: attach(installCoreStandIn(python.handlers))
   * Output: open_notebook gets its first message
   */
  attach(standIn: CoreStandIn): void {
    this.#standIn = standIn;
  }

  /**
   * - Hands events over to the page, and waits until it has taken them in
   *
   * @param events - what Python reports
   * @returns once the page asks for more
   * @example
   * Input: await report(started("a", 1))
   * Output: the cell a shows [1]
   */
  async report(...events: readonly NotebookEvent[]): Promise<void> {
    this.#waitingEvents.push(...events);
    this.#giveEvents?.();
    this.#giveEvents = null;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  /** The runs that the page asked for, in order. */
  get runList(): string[] {
    return this.callList.filter((call) => call.startsWith("run "));
  }
}

//////////////////////////////////////////////////////////////////////
// EVENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** The event of a Python that answers. */
export const READY: NotebookEvent = {
  kind: "ready",
  python_version: "3.12.8",
  environment_folder: "",
};

/**
 * - Makes the event of a cell that Python took
 *
 * @param key - the cell
 * @param runNumber - its run number
 * @returns the event
 * @example
 * Input: started("a", 1)
 * Output: { kind: "run_started", cell_id: "a", run_number: 1 }
 */
export function started(key: string, runNumber: number): NotebookEvent {
  return { kind: "run_started", cell_id: key, run_number: runNumber };
}

/**
 * - Makes the event of a printed text
 *
 * @param key - the cell
 * @param text - what it printed
 * @returns the event
 * @example
 * Input: wrote("a", "1\n")
 * Output: an output event with the stream stdout
 */
export function wrote(key: string, text: string): NotebookEvent {
  return {
    kind: "output",
    cell_id: key,
    output: { output_type: "stream", name: "stdout", text },
  };
}

/**
 * - Makes the event of a cell that ended
 *
 * @param key - the cell
 * @param runNumber - its run number
 * @param outcome - how it ended
 * @returns the event
 * @example
 * Input: ended("a", 1, "error")
 * Output: { kind: "run_done", cell_id: "a", run_number: 1, outcome: "error" }
 */
export function ended(
  key: string,
  runNumber: number,
  outcome: "ok" | "error" = "ok",
): NotebookEvent {
  return { kind: "run_done", cell_id: key, run_number: runNumber, outcome };
}
