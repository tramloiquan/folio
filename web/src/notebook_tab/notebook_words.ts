//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { NotebookEnvironments, PythonEnd } from "../bridge_client";
import { splitHiddenMarks } from "../controls";

import type {
  NotebookCell,
  NotebookSnapshot,
  NotebookTextReason,
  PythonProblem,
  PythonSnapshot,
  RunBlock,
} from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The word and the dot of each state of Python. */
const STATE_WORDS: Readonly<
  Record<PythonSnapshot["state"], { word: string; dot: ChipDot }>
> = {
  not_started: { word: "Not started", dot: "ring" },
  starting: { word: "Starting", dot: "amber" },
  fetching_ipykernel: { word: "Starting", dot: "amber" },
  idle: { word: "Idle", dot: "green" },
  busy: { word: "Busy", dot: "amber" },
  stopped: { word: "Stopped", dot: "red" },
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The sign beside the state of Python. */
export type ChipDot = "ring" | "amber" | "green" | "red";

/** Whether a cell runs, waits its turn, or neither. */
export type CellRunState = "running" | "waiting" | "none";

/** What the Python chip shows. */
export interface ChipWords {
  readonly text: string;
  readonly dot: ChipDot | null;
}

/** What a button of a notice does. */
export type NoticeAction =
  | "copy_command"
  | "search_again"
  | "try_again"
  | "restart_python"
  | "start_python";

/** The one line or bar under the toolbar. */
export interface NotebookNoticeContent {
  readonly tone: "info" | "amber" | "red";
  readonly message: string;
  /** A command in the code font after the message, with the folder to run it in. */
  readonly command: { readonly text: string; readonly folder: string } | null;
  readonly actions: readonly NoticeAction[];
  readonly isWaiting: boolean;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes each control or direction character of a text as its code, so a
 *   folder, an environment, or the words of uv cannot hide what they say
 *
 * @param text - the text
 * @returns the text to show
 * @example
 * Input: showHiddenMarks("a\u202Eb")
 * Output: "a⟨U+202E⟩b"
 */
export function showHiddenMarks(text: string): string {
  return splitHiddenMarks(text).join("");
}

/**
 * - Writes a folder of the search with a slash at its end, and the opened
 *   folder by its name
 *
 * @param folder - the folder relative to the opened one
 * @param rootName - the name of the opened folder
 * @returns the folder to show
 * @example
 * Input: showFolder("", "research")
 * Output: "research/"
 */
export function showFolder(folder: string, rootName: string): string {
  return `${showHiddenMarks(folder === "" ? rootName : folder)}/`;
}

/**
 * - Tells whether the environment that a run uses lacks ipykernel on a
 *   machine that has no uv to add it
 *
 * @param environments - the last search
 * @returns whether it cannot run for that reason
 * @example
 * Input: isUvMissing(a search with has_uv false and no ipykernel in the used one)
 * Output: true
 */
function isUvMissing(environments: NotebookEnvironments): boolean {
  const used = environments.environment_list.find(
    ({ folder }) => folder === environments.used_folder,
  );
  return used !== undefined && !used.has_ipykernel && !environments.has_uv;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE NOTICE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a notice with no command and no wait
 *
 * @param tone - how much it matters
 * @param message - one or two sentences
 * @param actions - its buttons
 * @returns the notice
 * @example
 * Input: dnMake("red", "Python stopped by itself.", ["start_python"])
 * Output: a red bar with Start Python
 */
function dnMake(
  tone: NotebookNoticeContent["tone"],
  message: string,
  ...actions: readonly NoticeAction[]
): NotebookNoticeContent {
  return { tone, message, command: null, actions, isWaiting: false };
}

/**
 * - Says that uv is missing, and on which machine
 *
 * @param host - the server, or null for this computer
 * @returns the notice
 * @example
 * Input: dnUvMissing("web-01")
 * Output: "uv is not installed on web-01, so Folio cannot add ipykernel to this environment. ..."
 */
function dnUvMissing(host: string | null): NotebookNoticeContent {
  const place = host === null ? "this computer" : showHiddenMarks(host);
  const rest = host === null ? "" : " Folio installs nothing on a server.";
  return dnMake(
    "amber",
    `uv is not installed on ${place}, so Folio cannot add ipykernel to this environment.${rest}`,
    "search_again",
  );
}

/**
 * - Writes the notice of a Python that ended
 *
 * @param end - how it ended
 * @param cellList - the cells, among which a notice names one by its place
 * @returns the notice, or null when nothing went wrong
 * @example
 * Input: dnEnd({ kind: "died", cell_id: "c" }, [a, b, c])
 * Output: "Python stopped while running cell 3." with Start Python
 */
function dnEnd(
  end: PythonEnd,
  cellList: readonly NotebookCell[],
): NotebookNoticeContent | null {
  let notice: NotebookNoticeContent | null = null;
  const withWords = (start: string, words: string): string =>
    words === "" ? `${start}.` : `${start}: ${showHiddenMarks(words)}`;
  switch (end.kind) {
    case "stopped":
      break;
    case "died": {
      const index = cellList.findIndex(({ key }) => key === end.cell_id);
      notice = dnMake(
        "red",
        index === -1
          ? "Python stopped by itself."
          : `Python stopped while running cell ${String(index + 1)}.`,
        "start_python",
      );
      break;
    }
    case "quiet_stop":
    case "connection_lost":
      notice = dnMake(
        "info",
        "Python stopped when the connection was lost. Run a cell to start it again.",
      );
      break;
    case "no_internet":
      notice = dnMake(
        "red",
        "ipykernel is not in uv's cache, and the internet cannot be reached. Connect once, then run the cell again.",
        "try_again",
      );
      break;
    case "uv_failed":
    case "python_failed":
      notice = dnMake(
        "red",
        withWords("Python did not start", end.message),
        "try_again",
      );
      break;
    case "helper_failed":
      notice = dnMake(
        "red",
        withWords("Python stopped", end.message),
        "start_python",
      );
      break;
    case "folder_missing":
      notice = dnMake(
        "red",
        "Python did not start: the folder of this notebook is gone.",
        "try_again",
      );
      break;
    case "timed_out":
      notice = dnMake(
        "red",
        "Python did not start: it gave no answer within 5 minutes.",
        "try_again",
      );
      break;
  }
  return notice;
}

/**
 * - Writes the notice of a problem of Python
 *
 * @param problem - the problem
 * @param cellList - the cells
 * @returns the notice, or null when nothing went wrong
 * @example
 * Input: dnProblem({ kind: "stop_ignored" }, cellList)
 * Output: "Python did not stop this cell." with Restart Python
 */
function dnProblem(
  problem: PythonProblem,
  cellList: readonly NotebookCell[],
): NotebookNoticeContent | null {
  let notice: NotebookNoticeContent | null;
  switch (problem.kind) {
    case "stop_ignored":
      notice = dnMake(
        "amber",
        "Python did not stop this cell.",
        "restart_python",
      );
      break;
    case "ended":
      notice = dnEnd(problem.end, cellList);
      break;
    case "search_failed":
      notice = dnMake(
        "amber",
        `Folio could not look for a uv environment: ${showHiddenMarks(problem.message)}.`,
        "search_again",
      );
      break;
    case "refused":
      if (problem.failure?.kind === "too_many_pythons") {
        const limit = String(problem.failure.limit);
        notice = dnMake(
          "amber",
          `${limit} notebooks already run Python in this window. Close one of them, then run the cell again.`,
        );
      } else if (problem.failure?.kind === "uv_missing") {
        notice = dnUvMissing(problem.failure.host);
      } else {
        notice = dnMake(
          "amber",
          `Python did not take that: ${showHiddenMarks(problem.message)}.`,
          "try_again",
        );
      }
      break;
  }
  return notice;
}

/**
 * - Names the command that makes an environment, when none can run
 *
 * @param environments - the last search
 * @param rootName - the name of the opened folder
 * @returns the notice, or null when one can run
 * @example
 * Input: dnMissing(a search from notebooks that found a project in the opened folder, "research")
 * Output: "No uv environment between notebooks/ and research/." with `uv sync` in research/
 */
function dnMissing(
  environments: NotebookEnvironments,
  rootName: string,
): NotebookNoticeContent | null {
  const { fix, first_folder: first, environment_list: list } = environments;
  if (fix === null) {
    return null;
  }
  const folder = showFolder(fix.folder, rootName);
  const from = showFolder(first, rootName);
  const place =
    first === ""
      ? `in ${from}`
      : `between ${from} and ${showFolder("", rootName)}`;
  return {
    tone: "amber",
    message:
      list.length === 0
        ? `No uv environment ${place}.`
        : `The Python of the uv environment in ${folder} is missing.`,
    command: {
      text: fix.command === "uv_sync" ? "uv sync" : "uv venv",
      folder,
    },
    actions: ["copy_command", "search_again"],
    isWaiting: false,
  };
}

/**
 * - Chooses the one notice of a tab, the most pressing first: what became of
 *   Python, then the fetch of ipykernel, then what keeps Python from starting
 * - Says nothing about Python while the server is away, since the bar of the
 *   workspace does
 *
 * @param snapshot - what the tab shows
 * @param rootName - the name of the opened folder
 * @returns the notice, or null
 * @example
 * Input: describeNotice(a notebook with no environment, "research")
 * Output: the amber bar that names `uv sync`
 */
export function describeNotice(
  snapshot: NotebookSnapshot,
  rootName: string,
): NotebookNoticeContent | null {
  const { viewKind, textReason, python, cellList, isConnected } = snapshot;
  const { isTooLarge } = snapshot;
  const { problem, state, environments } = python;
  let notice: NotebookNoticeContent | null = null;
  if (viewKind === "text") {
    const words = textReason === null ? null : describeTextReason(textReason);
    notice = words === null ? null : dnMake("amber", words);
  } else if (isConnected) {
    notice = problem === null ? null : dnProblem(problem, cellList);
    if (notice === null && state === "fetching_ipykernel") {
      notice = {
        ...dnMake(
          "info",
          "This environment has no ipykernel. uv is fetching it from the internet once and keeps it in its own cache; your project stays as it is.",
        ),
        isWaiting: true,
      };
    } else if (notice === null && environments !== null) {
      notice = isUvMissing(environments)
        ? dnUvMissing(environments.host)
        : dnMissing(environments, rootName);
    }
    if (notice === null && isTooLarge) {
      notice = dnMake(
        "amber",
        "With its outputs this notebook is over 20 MB, and Folio could not open it again. Run its largest cells with less output before you close it.",
      );
    }
  }
  return notice;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE RUN BLOCK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says why no cell can run now, or null when one can
 * - A search that has not answered yet blocks nothing, since a run searches
 *   by itself
 *
 * @param python - what is known of Python
 * @param language - the language that the notebook names, or null
 * @returns the reason
 * @example
 * Input: describeRunBlock(python, "r")
 * Output: { reason: "Folio runs Python only." }
 */
export function describeRunBlock(
  python: PythonSnapshot,
  language: string | null,
): RunBlock | null {
  const { environments, running } = python;
  let reason: string | null = null;
  if (language !== null && !/^(?:i?python)\d*$/.test(language)) {
    reason = "Folio runs Python only.";
  } else if (running === null && environments !== null) {
    if (environments.used_folder === null) {
      reason = "This notebook has no uv environment that can run.";
    } else if (isUvMissing(environments)) {
      reason = "uv is not installed, so ipykernel cannot be added.";
    }
  }
  return reason === null ? null : { reason };
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE CHIP FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the Python chip: the state, the environment, and the first two
 *   numbers of its version
 *
 * @param python - what is known of Python
 * @returns the words, and the sign of the state
 * @example
 * Input: describeChip(an idle Python 3.12.8 in the environment research)
 * Output: { text: "Idle · research · 3.12", dot: "green" }
 */
export function describeChip(python: PythonSnapshot): ChipWords {
  const { environments, running, state, isSearching, problem } = python;
  const folder = running?.folder ?? environments?.used_folder ?? null;
  const used = environments?.environment_list.find(
    (environment) => environment.folder === folder,
  );
  let words: ChipWords;
  if (used === undefined && running === null && state === "not_started") {
    words =
      environments === null && (isSearching || problem === null)
        ? { text: "Looking for Python…", dot: null }
        : { text: "No environment", dot: null };
  } else {
    const version = running?.version ?? used?.python_version ?? null;
    const { word, dot } = STATE_WORDS[state];
    const parts = [
      word,
      used === undefined ? null : showHiddenMarks(used.name),
      version === null ? null : version.split(".").slice(0, 2).join("."),
    ];
    words = { text: parts.filter((part) => part !== null).join(" · "), dot };
  }
  return words;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE SEARCH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says from where to where the search looked
 *
 * @param environments - the last search
 * @param rootName - the name of the opened folder
 * @returns one line
 * @example
 * Input: describeSearch(a search that began in notebooks, "research")
 * Output: "Searched from notebooks/ up to research/"
 */
export function describeSearch(
  environments: NotebookEnvironments,
  rootName: string,
): string {
  const root = showFolder("", rootName);
  return environments.first_folder === ""
    ? `Searched in ${root}`
    : `Searched from ${showFolder(environments.first_folder, rootName)} up to ${root}`;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE TEXT REASON FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says why a notebook file shows as text, or null when the bar of a
 *   read-only file says it already
 *
 * @param reason - why the file does not show as cells
 * @returns one sentence
 * @example
 * Input: describeTextReason({ kind: "old_format", format: 3 })
 * Output: "This notebook is in format 3, which Folio does not read; it is shown as text and stays as it is."
 */
export function describeTextReason(reason: NotebookTextReason): string | null {
  let words: string | null = null;
  switch (reason.kind) {
    case "not_a_notebook":
      words =
        "This file is not a notebook Folio can read, so it is shown as text.";
      break;
    case "old_format":
      words = `This notebook is in format ${String(reason.format)}, which Folio does not read; it is shown as text and stays as it is.`;
      break;
    case "not_utf8":
      break;
  }
  return words;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE CELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Names a cell for a screen reader
 *
 * @param cell - the cell
 * @param index - its place in the list, from 0
 * @param count - how many cells the notebook holds
 * @param runState - whether the cell runs, waits, or neither
 * @returns the name
 * @example
 * Input: describeCell(a code cell that ran as 5, 2, 12, "none")
 * Output: "Code cell 3 of 12, ran as 5"
 */
export function describeCell(
  cell: NotebookCell,
  index: number,
  count: number,
  runState: CellRunState = "none",
): string {
  const place = `${String(index + 1)} of ${String(count)}`;
  const kind = { code: "Code", markdown: "Markdown", raw: "Raw" }[cell.kind];
  const ran =
    cell.runNumber === null ? "" : `, ran as ${String(cell.runNumber)}`;
  const run = {
    running: ", running",
    waiting: ", waiting to run",
    none: ran,
  }[runState];
  const edited = isEditedSinceRun(cell) ? ", edited since" : "";
  return `${kind} cell ${place}${run}${edited}`;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE RUN NUMBER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the number of a code cell for its gutter
 *
 * @param cell - the cell
 * @param runState - whether the cell runs, waits, or neither
 * @returns `[3]`, `[ ]` for a cell that never ran, and `[*]` for one that runs or waits
 * @example
 * Input: describeRunNumber(a cell with the run number 3, "none")
 * Output: "[3]"
 */
export function describeRunNumber(
  cell: NotebookCell,
  runState: CellRunState,
): string {
  let words: string;
  if (runState !== "none") {
    words = "[*]";
  } else {
    words = cell.runNumber === null ? "[ ]" : `[${String(cell.runNumber)}]`;
  }
  return words;
}

//////////////////////////////////////////////////////////////////////
// IS EDITED SINCE RUN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether the code of a cell changed after the run that gave its
 *   number, so an old output is not taken for a new one
 *
 * @param cell - the cell
 * @returns whether it did
 * @example
 * Input: isEditedSinceRun(a cell that ran as "x" and now holds "y")
 * Output: true
 */
export function isEditedSinceRun(cell: NotebookCell): boolean {
  return cell.ranSource !== null && cell.ranSource !== cell.source;
}
