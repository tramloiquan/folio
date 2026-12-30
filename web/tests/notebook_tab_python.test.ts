//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  type CallError,
  installCoreStandIn,
  type PythonEnd,
} from "../src/bridge_client";
import { EditorFile } from "../src/editor";
import {
  addOutput,
  describeNotice,
  NotebookTab,
  readNotebook,
} from "../src/notebook_tab";
import { logger as rootLogger } from "../src/sysconf";

import { ManualClock } from "./manual_clock";
import {
  ended,
  FOUND_SEARCH,
  NEAR_ENVIRONMENT,
  NOTEBOOK_NUMBER,
  NotebookPython,
  READY,
  started,
  wrote,
} from "./notebook_python";
import { notebookTextOf, printed, type SampleCell } from "./notebook_samples";

const logger = rootLogger.bind({ src: "tests/notebook_tab_python.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Three code cells, the first with an old output, and a Markdown cell. */
const SAMPLE_LIST: readonly SampleCell[] = [
  {
    type: "code",
    id: "a",
    source: "print(1)",
    run: 7,
    outputs: [printed("old\n")],
  },
  { type: "markdown", id: "text", source: "# Words" },
  { type: "code", id: "b", source: "print(2)" },
  { type: "code", id: "c", source: "print(3)" },
];

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/** A notebook over a core whose Python is the test. */
interface Bench {
  readonly tab: NotebookTab;
  readonly file: EditorFile;
  readonly python: NotebookPython;
  readonly newsList: string[];
  readonly savedList: string[];
  readonly remove: () => void;
}

/** Lets the answers of the stand-in arrive. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

/** Opens a notebook, and waits for its first search. */
async function openBench(
  cellList: readonly SampleCell[] = SAMPLE_LIST,
  python = new NotebookPython(),
  language = "python",
): Promise<Bench> {
  const newsList: string[] = [];
  const savedList: string[] = [];
  const standIn = installCoreStandIn({
    ...python.handlers,
    save_file: (_, text) => {
      savedList.push(text);
      return { answer: { kind: "saved" }, payload: null };
    },
  });
  python.attach(standIn);
  const file = new EditorFile({
    folderNumber: 1,
    path: "notes/prices.ipynb",
    text: notebookTextOf(cellList, language),
    head: { load_number: 1, is_read_only: false },
    clock: new ManualClock(),
  });
  const tab = new NotebookTab({
    file,
    rootName: "research",
    onOpenFile: () => undefined,
    onStatus: (message) => {
      newsList.push(message);
    },
    onLinkHover: () => undefined,
    onTabKey: () => undefined,
  });
  tab.start();
  await settle();
  return {
    tab,
    file,
    python,
    newsList,
    savedList,
    remove: () => {
      standIn.remove();
    },
  };
}

/** Gives the texts that a cell printed. */
function textOf(tab: NotebookTab, key: string): string {
  const cell = tab.getSnapshot().cellList.find((one) => one.key === key);
  return (cell?.outputs ?? [])
    .map(({ text }) => (Array.isArray(text) ? text.join("") : ""))
    .join("");
}

/** Gives the run number of a cell. */
function numberOf(tab: NotebookTab, key: string): number | null | undefined {
  return tab.getSnapshot().cellList.find((one) => one.key === key)?.runNumber;
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK PYTHON TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A notebook that opens asks for its environments, and runs nothing
 *
 * @example
 * Input: start()
 * Output: logs notebook_started with open_notebook and search
 */
test("notebook tab starts nothing by itself", async () => {
  const { tab, python, savedList, remove } = await openBench();
  const { state, environments } = tab.getSnapshot().python;
  remove();
  logger.info("notebook_started", { calls: python.callList });
  expect(python.callList, "only a search should go out").toEqual([
    "open_notebook",
    "search",
  ]);
  expect(state, "no Python should run").toBe("not_started");
  expect(environments, "the search should be kept").toEqual(FOUND_SEARCH);
  expect(savedList, "nothing should be written").toEqual([]);
});

/**
 * - Run all sends one cell after another, each once the one before ended
 *   well, and an error ends it
 * - The outputs of the last run stay until Python takes the cell
 * - What Python printed is saved in the form of Jupyter
 *
 * @example
 * Input: three cells, the second of which fails
 * Output: logs all_run with two runs
 */
test("notebook tab runs all in order", async () => {
  const { tab, file, python, savedList, remove } = await openBench();
  try {
    tab.runAll();
    await settle();
    expect(python.runList, "one cell at a time").toEqual(["run a: print(1)"]);
    expect(textOf(tab, "a"), "the old output should stay").toBe("old\n");
    expect(tab.getSnapshot().python.waitingKeys, "the others wait").toEqual([
      "b",
      "c",
    ]);
    tab.changeSource("b", "typed while it waits");
    await python.report(READY, started("a", 1), wrote("a", "1"));
    await python.report(wrote("a", "\n2\n"), ended("a", 1));
    expect(textOf(tab, "a"), "only the new output should be there").toBe(
      "1\n2\n",
    );
    expect(
      python.runList.at(-1),
      "a run keeps the code it was asked with",
    ).toBe("run b: print(2)");
    await python.report(started("b", 2), ended("b", 2, "error"));
    logger.info("all_run", { runs: python.runList });
    expect(python.runList.length, "an error should end the run").toBe(2);
    expect(tab.getSnapshot().python.waitingKeys, "nothing waits").toEqual([]);
    await file.handOver();
    const reading = readNotebook(savedList.at(-1) ?? "");
    const saved =
      reading.status === "read" ? reading.cellList[0]?.outputs : undefined;
    expect(saved, "the text should be saved line by line").toEqual([
      { name: "stdout", output_type: "stream", text: ["1\n", "2\n"] },
    ]);
    expect(savedList.at(-1), "the number should be saved").toContain(
      '"execution_count": 1',
    );
  } finally {
    remove();
  }
});

/**
 * - Stop takes the waiting cells off, and leaves their old outputs
 * - A Python that ignores Stop gets the offer to restart, and a restart
 *   clears the queue; what the old Python still says changes nothing
 *
 * @example
 * Input: Run all, Stop, stop_ignored, and Restart
 * Output: logs python_restarted with the calls
 */
test("notebook tab stops and restarts", async () => {
  const { tab, python, newsList, remove } = await openBench();
  try {
    tab.runAll();
    await python.report(READY, started("a", 1));
    tab.deleteCell("a");
    tab.switchCell("b", "markdown");
    expect(newsList, "a busy cell should stay").toEqual(
      Array(2).fill("Stop the cell first"),
    );
    await tab.stopRun();
    expect(python.callList.at(-1), "the interrupt should go out").toBe("stop");
    expect(tab.getSnapshot().python.waitingKeys, "the queue goes").toEqual([]);
    await python.report({ kind: "stop_ignored", cell_id: "a" });
    const notice = describeNotice(tab.getSnapshot(), "research");
    expect(notice?.message, "the offer should show").toBe(
      "Python did not stop this cell.",
    );
    await tab.runNoticeAction("restart_python", null);
    tab.runCell("b", "stay");
    await python.report(ended("a", 1, "error"));
    expect(python.runList.length, "a run waits for the fresh Python").toBe(1);
    await python.report({ kind: "restarted" });
    logger.info("python_restarted", { calls: python.callList });
    expect(python.runList.at(-1), "then it goes out").toBe("run b: print(2)");
    expect(numberOf(tab, "a"), "the old number should stay").toBe(1);
    expect(tab.getSnapshot().python.problem, "the offer should go").toBeNull();
  } finally {
    remove();
  }
});

/**
 * - Stop while Python still starts ends that start, since no cell runs yet
 *
 * @example
 * Input: a run, the state "starting", and Stop
 * Output: logs start_stopped with close_python
 */
test("notebook tab stops a python that starts", async () => {
  const { tab, python, remove } = await openBench();
  tab.runCell("a", "stay");
  await settle();
  tab.applyPythonNotice(NOTEBOOK_NUMBER, "starting");
  await tab.stopRun();
  tab.applyPythonNotice(NOTEBOOK_NUMBER, "stopped");
  await python.report({ kind: "ended", end: { kind: "stopped" } });
  const { state, runningKey, problem } = tab.getSnapshot().python;
  remove();
  logger.info("start_stopped", { calls: python.callList, state });
  expect(python.callList.at(-1), "the start should end").toBe("close_python");
  expect(runningKey, "no cell should run").toBeNull();
  expect(state, "nothing went wrong, so it is not started").toBe("not_started");
  expect(problem, "and there is nothing to say").toBeNull();
});

/**
 * - Each way that Python can fail has its sentence and its button, and Try
 *   again sends the cell that a failed start took off
 *
 * @example
 * Input: each end, each refusal, and each search that finds nothing usable
 * Output: logs problems_named with every sentence
 */
test("notebook tab names each problem", async () => {
  const { tab, python, remove } = await openBench();
  const messageList: string[] = [];
  const read = (): { message: string; actions: readonly string[] } => {
    const notice = describeNotice(tab.getSnapshot(), "research");
    messageList.push(notice?.message ?? "");
    return { message: notice?.message ?? "", actions: notice?.actions ?? [] };
  };
  const endList: readonly (readonly [PythonEnd, string, string | null])[] = [
    [{ kind: "died", cell_id: "b" }, "while running cell 3.", "start_python"],
    [{ kind: "died", cell_id: null }, "stopped by itself.", "start_python"],
    [{ kind: "no_internet" }, "the internet cannot be reached", "try_again"],
    [{ kind: "uv_failed", message: "x\u202Ey" }, "x⟨U+202E⟩y", "try_again"],
    [{ kind: "python_failed", message: "" }, "did not start.", "try_again"],
    [
      { kind: "helper_failed", message: "z" },
      "Python stopped: z",
      "start_python",
    ],
    [{ kind: "folder_missing" }, "the folder of this notebook", "try_again"],
    [{ kind: "timed_out" }, "within 5 minutes", "try_again"],
    [{ kind: "connection_lost" }, "when the connection was lost", null],
    [{ kind: "quiet_stop" }, "when the connection was lost", null],
  ];
  const refusalList: readonly (readonly [CallError, string])[] = [
    [{ kind: "too_many_pythons", limit: 3 }, "3 notebooks already run Python"],
    [{ kind: "uv_missing", host: "web-01" }, "uv is not installed on web-01"],
    [{ kind: "failed", reason: "a word" }, "a word"],
  ];
  try {
    for (const [end, words, action] of endList) {
      tab.runCell("b", "stay");
      await python.report({ kind: "ended", end });
      const { message, actions } = read();
      expect(message, `the sentence of ${end.kind}`).toContain(words);
      expect(actions, `the button of ${end.kind}`).toEqual(
        action === null ? [] : [action],
      );
      expect(tab.getSnapshot().python.runningKey, "nothing runs").toBeNull();
    }
    const runCount = python.runList.length;
    await tab.runNoticeAction("try_again", null);
    await settle();
    expect(python.runList.length, "Try again should run the cell").toBe(
      runCount + 1,
    );
    await python.report(READY, started("b", 1), ended("b", 1));
    expect(read().message, "a run should clear the bar").toBe("");
    for (const [refusal, words] of refusalList) {
      python.refusal = refusal;
      tab.runCell("b", "stay");
      await settle();
      expect(read().message, `the sentence of ${refusal.kind}`).toContain(
        words,
      );
    }
    python.refusal = null;
    // No Python runs from here on, so the search decides
    await tab.endPython();
    const project = { command: "uv_sync", folder: "" } as const;
    const none = { ...FOUND_SEARCH, environment_list: [], used_folder: null };
    python.environments = { ...none, fix: project };
    await tab.searchAgain();
    const missing = describeNotice(tab.getSnapshot(), "research");
    read();
    expect(missing?.message, "the search should say where it looked").toBe(
      "No uv environment between notes/ and research/.",
    );
    expect(missing?.command, "and name the command").toEqual({
      text: "uv sync",
      folder: "research/",
    });
    expect(tab.getSnapshot().runBlock, "nothing can run").not.toBeNull();
    python.environments = {
      ...none,
      fix: project,
      environment_list: [{ ...NEAR_ENVIRONMENT, is_broken: true }],
    };
    await tab.searchAgain();
    expect(read().message, "a broken one should say so").toContain("missing");
    python.environments = { ...FOUND_SEARCH, has_uv: false };
    await tab.searchAgain();
    expect(read().message, "a missing uv should be named").toContain(
      "uv is not installed on this computer",
    );
    tab.noteConnectionLost();
    expect(read().message, "the workspace speaks of the connection").toBe("");
    logger.info("problems_named", { messageList });
  } finally {
    remove();
  }
});

/**
 * - `uv sync` in the terminal takes the notice away by itself, and a change
 *   of another file asks for nothing
 *
 * @example
 * Input: a notebook with no environment, then a change of .venv
 * Output: logs environment_appeared with two searches
 */
test("notebook tab sees an environment that is made", async () => {
  const python = new NotebookPython();
  python.environments = {
    ...FOUND_SEARCH,
    environment_list: [],
    used_folder: null,
    fix: { command: "uv_sync", folder: "" },
  };
  const { tab, newsList, remove } = await openBench(SAMPLE_LIST, python);
  tab.runCell("a", "stay");
  python.environments = FOUND_SEARCH;
  tab.noteFolderChange(["notes/other.md"]);
  tab.noteFolderChange([".venv"]);
  tab.noteFolderChange([".venv/pyvenv.cfg"]);
  await new Promise((resolve) => setTimeout(resolve, 700));
  const { runBlock } = tab.getSnapshot();
  const searches = python.callList.filter((call) => call === "search");
  tab.close();
  remove();
  logger.info("environment_appeared", { searches: searches.length });
  expect(newsList.at(-1), "a run says why it cannot").toBe(
    "This notebook has no uv environment that can run.",
  );
  expect(python.runList, "nothing should have run").toEqual([]);
  expect(searches.length, "one more search should do").toBe(2);
  expect(runBlock, "the cells can run now").toBeNull();
});

/**
 * - The end of Python closes the notebook at the core, and what still comes
 *   changes nothing; the next run opens it again
 *
 * @example
 * Input: a cell that prints on, and endPython()
 * Output: logs python_ended with the text at the end
 */
test("notebook tab ends its python", async () => {
  const { tab, python, remove } = await openBench();
  tab.runCell("a", "stay");
  await python.report(READY, started("a", 1), wrote("a", "before\n"));
  await tab.endPython();
  await python.report(wrote("a", "late\n"));
  const text = textOf(tab, "a");
  const { state, runningKey } = tab.getSnapshot().python;
  tab.runCell("b", "stay");
  await settle();
  await settle();
  remove();
  logger.info("python_ended", { text, calls: python.callList });
  expect(text, "a late output should be dropped").toBe("before\n");
  expect(state, "no Python runs").toBe("not_started");
  expect(runningKey, "no cell runs").toBeNull();
  expect(
    python.callList.filter((call) => call === "open_notebook").length,
    "the next run should open the notebook again",
  ).toBe(2);
});

/**
 * - A pick is kept by the core and shows at once, and a notebook in another
 *   language runs nothing
 *
 * @example
 * Input: a pick of the folder "far", and a notebook in R
 * Output: logs environment_picked with the calls
 */
test("notebook tab picks an environment and runs python only", async () => {
  const python = new NotebookPython();
  python.environments = {
    ...FOUND_SEARCH,
    environment_list: [
      NEAR_ENVIRONMENT,
      { ...NEAR_ENVIRONMENT, folder: "far" },
    ],
  };
  const first = await openBench(SAMPLE_LIST, python);
  await first.tab.pickEnvironment("far");
  const used = first.tab.getSnapshot().python.environments?.used_folder;
  first.remove();
  const other = await openBench(SAMPLE_LIST, new NotebookPython(), "R");
  other.tab.runAll();
  await settle();
  other.remove();
  logger.info("environment_picked", { calls: python.callList, used });
  expect(python.callList.at(-1), "the core should keep it").toBe("pick far");
  expect(used, "the chip should follow").toBe("far");
  expect(other.newsList, "another language says why").toEqual([
    "Folio runs Python only.",
  ]);
  expect(other.python.runList, "and nothing runs").toEqual([]);
});

/**
 * - A long print stays one output, another stream starts a new one, and a
 *   table is kept as lines, with its fields in the order of Jupyter
 *
 * @example
 * Input: two prints, a warning, and a table
 * Output: logs outputs_added with three outputs
 */
test("the outputs of a run take the form of the file", () => {
  const reported: readonly Parameters<typeof addOutput>[1][] = [
    { output_type: "stream", name: "stdout", text: "a" },
    { output_type: "stream", name: "stdout", text: "b\n" },
    { output_type: "stream", name: "stderr", text: "careful\n" },
    {
      output_type: "execute_result",
      data: { "text/plain": "x\ny", "image/png": "iVBO", "text/html": "<b>" },
      metadata: {},
      execution_count: 3,
    },
  ];
  const outputs = reported.reduce<ReturnType<typeof addOutput>>(addOutput, []);
  logger.info("outputs_added", { count: outputs.length });
  expect(JSON.stringify(outputs), "the form and the order should fit").toBe(
    JSON.stringify([
      { name: "stdout", output_type: "stream", text: ["a", "b\n"] },
      { name: "stderr", output_type: "stream", text: ["careful\n"] },
      {
        data: {
          "image/png": "iVBO",
          "text/html": ["<b>"],
          "text/plain": ["x\n", "y"],
        },
        execution_count: 3,
        metadata: {},
        output_type: "execute_result",
      },
    ]),
  );
});
