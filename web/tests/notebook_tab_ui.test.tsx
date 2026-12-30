//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { afterEach, beforeEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import { type CoreStandIn, installCoreStandIn } from "../src/bridge_client";
import { EditorFile } from "../src/editor";
import { NotebookTab, NotebookView } from "../src/notebook_tab";
import { logger as rootLogger } from "../src/sysconf";

import { ManualClock } from "./manual_clock";
import { placeOfNotebookFrame, WAIT_MS } from "./notebook_frame_page";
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
import {
  DOT_PNG,
  notebookTextOf,
  printed,
  type SampleCell,
} from "./notebook_samples";

const logger = rootLogger.bind({ src: "tests/notebook_tab_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Whether the keys are the ones of macOS. */
const IS_MAC = navigator.platform.startsWith("Mac");

/** The time each test may take, in milliseconds. */
const TEST_MS = 60_000;

/** Three short cells, for the keys. */
const KEY_CELLS: readonly SampleCell[] = [
  { type: "code", id: "a", source: "a = 1" },
  { type: "code", id: "b", source: "b = 2" },
  { type: "code", id: "c", source: "c = 3" },
];

//////////////////////////////////////////////////////////////////////
// NOTEBOOK VIEW TESTS
//////////////////////////////////////////////////////////////////////

let standIn: CoreStandIn;
let python: NotebookPython;
let newsList: string[] = [];

beforeEach(async () => {
  await page.viewport(1000, 800);
  newsList = [];
  python = new NotebookPython();
  standIn = installCoreStandIn({
    ...python.handlers,
    save_file: () => ({ answer: { kind: "saved" }, payload: null }),
  });
  python.attach(standIn);
});

afterEach(() => {
  standIn.remove();
});

/** A notebook on the screen, with the frame of the test page's own host. */
interface Shown {
  readonly tab: NotebookTab;
  readonly file: EditorFile;
  readonly unmount: () => Promise<void>;
  /** Give the element of a cell. */
  readonly cellOf: (key: string) => HTMLElement | null;
  /** Give the drawing of a cell in the frame. */
  readonly blockOf: (key: string) => HTMLElement | null;
  readonly area: () => HTMLElement;
}

/** Draws a notebook in an area of 960 by 700 px. */
async function show(text: string): Promise<Shown> {
  const file = new EditorFile({
    folderNumber: 1,
    path: "prices.ipynb",
    text,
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
    framePlace: placeOfNotebookFrame(location.hostname),
  });
  const screen = await render(
    <div style={{ width: "960px", height: "700px" }}>
      <NotebookView tab={tab} />
    </div>,
  );
  const { container } = screen;
  const cellOf = (key: string): HTMLElement | null =>
    container.querySelector<HTMLElement>(`[data-cell="${key}"]`);
  return {
    tab,
    file,
    unmount: () => screen.unmount(),
    cellOf,
    blockOf: (key) =>
      container
        .querySelector("iframe")
        ?.contentDocument?.querySelector<HTMLElement>(
          `.nb-block[data-key="${key}"]`,
        ) ?? null,
    area: () => {
      const area = container
        .querySelector('[role="list"]')
        ?.closest("div[class*=area]");
      if (!(area instanceof HTMLElement)) {
        throw new Error("the cells have no scroll area");
      }
      return area;
    },
  };
}

/** Waits until the frame has drawn a cell with this text. */
async function waitForBlock(
  shown: Shown,
  key: string,
  text: string,
): Promise<void> {
  await expect
    .poll(() => shown.blockOf(key)?.textContent ?? "", {
      timeout: WAIT_MS,
      message: `the block of ${key} should show ${text}`,
    })
    .toContain(text);
}

/** Gives the text that the editor of a cell shows. */
function codeOf(shown: Shown, key: string): string {
  return [...(shown.cellOf(key)?.querySelectorAll("div") ?? [])]
    .map((div) => div.shadowRoot?.querySelector(".cm-content")?.textContent)
    .filter((text) => text !== undefined)
    .join("");
}

/**
 * - Cells, run numbers, and saved outputs show, and the drawing of each cell
 *   stands in the room that the list leaves for it
 *
 * @example
 * Input: a Markdown cell, a code cell with a print and a picture, and an empty Markdown cell
 * Output: logs cells_drawn with the distance between each block and its room, 0 px
 */
test(
  "notebook view draws cells and outputs",
  { timeout: TEST_MS },
  async () => {
    const shown = await show(
      notebookTextOf([
        { type: "markdown", id: "title", source: "# Daily prices\n\nText." },
        {
          type: "code",
          id: "load",
          source: "df = load()\ndf.head()",
          run: 7,
          outputs: [
            printed("41.20\n"),
            {
              output_type: "display_data",
              data: { "image/png": DOT_PNG },
              metadata: {},
            },
          ],
        },
        { type: "markdown", id: "empty", source: "" },
      ]),
    );
    await waitForBlock(shown, "title", "Daily prices");
    await waitForBlock(shown, "load", "41.20");
    await expect
      .element(
        page.getByRole("listitem", { name: "Code cell 2 of 3, ran as 7" }),
      )
      .toBeVisible();
    await expect
      .poll(() => codeOf(shown, "load"), { message: "the code should show" })
      .toBe("df = load()df.head()");
    const frameTop =
      document.querySelector("iframe")?.getBoundingClientRect().top ?? 0;
    const gapOf = (key: string): number => {
      const cell = shown.cellOf(key)?.getBoundingClientRect();
      const block = shown.blockOf(key)?.getBoundingClientRect();
      return Math.round(
        (cell?.bottom ?? 0) - (frameTop + (block?.bottom ?? 0)),
      );
    };
    await expect
      .poll(() => [gapOf("title"), gapOf("load")], {
        message: "each drawing should end where its cell ends",
      })
      .toEqual([0, 0]);
    logger.info("cells_drawn", { gaps: [gapOf("title"), gapOf("load")] });
    expect(shown.cellOf("load")?.textContent, "the run number shows").toContain(
      "[7]",
    );
    expect(
      shown.cellOf("empty")?.textContent,
      "an empty Markdown cell can be found",
    ).toContain("Empty Markdown cell");
    expect(
      document.documentElement.outerHTML.includes("41.20"),
      "the window page itself holds no output",
    ).toBe(false);
    await shown.unmount();
  },
);

/**
 * - Every key of the notebook does what the shortcut table says, on a list
 *   of three cells
 *
 * @example
 * Input: arrows, J, K, moves, A, B, D D, Z, M, Y, Enter, typing, Escape, and the run keys
 * Output: logs keys_followed with the cells after each group
 */
test("notebook view follows its keys", { timeout: TEST_MS }, async () => {
  const shown = await show(notebookTextOf(KEY_CELLS));
  const { tab } = shown;
  const keys = (): string[] =>
    tab.getSnapshot().cellList.map(({ source }) => source);
  const chosen = (): string | null => tab.getSnapshot().chosenKey;
  tab.focus();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-cell"), {
      message: "the first cell should have the focus",
    })
    .toBe("a");
  await userEvent.keyboard("{ArrowDown}j");
  expect(chosen(), "down and J go to the next cell").toBe("c");
  await userEvent.keyboard("k{ArrowUp}{ArrowUp}");
  expect(chosen(), "K and up go back, and stop at the first").toBe("a");
  await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
  expect(keys(), "Alt and down move the cell").toEqual([
    "b = 2",
    "a = 1",
    "c = 3",
  ]);
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  expect(keys(), "Alt and up move it back").toEqual([
    "a = 1",
    "b = 2",
    "c = 3",
  ]);
  await userEvent.keyboard("b");
  expect(tab.getSnapshot().mode, "B adds a cell and stays").toBe("command");
  await userEvent.keyboard("{Enter}new{Escape}");
  expect(keys(), "the letters should be in the new cell").toEqual([
    "a = 1",
    "new",
    "b = 2",
    "c = 3",
  ]);
  expect(tab.getSnapshot().mode, "Escape leaves the text").toBe("command");
  await userEvent.keyboard("dd");
  expect(keys().length, "D twice deletes the cell").toBe(3);
  await userEvent.keyboard("z");
  expect(keys()[1], "Z brings it back").toBe("new");
  await userEvent.keyboard(IS_MAC ? "{Meta>}{Backspace}{/Meta}" : "{Delete}");
  expect(keys().length, "the delete key deletes it too").toBe(3);
  tab.chooseCell("b");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-cell"))
    .toBe("b");
  await userEvent.keyboard("a{Escape}");
  expect(keys()[1], "A adds a cell above").toBe("");
  await userEvent.keyboard("zm");
  expect(
    tab.getSnapshot().cellList.map(({ kind }) => kind),
    "Z takes it away, and M makes the next one Markdown",
  ).toContain("markdown");
  await userEvent.keyboard("y");
  expect(
    tab.getSnapshot().cellList.every(({ kind }) => kind === "code"),
    "Y makes it code again",
  ).toBe(true);
  tab.chooseCell("a");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-cell"))
    .toBe("a");
  await userEvent.keyboard("{Enter}");
  expect(tab.getSnapshot().mode, "Enter edits the cell").toBe("edit");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(
    [chosen(), tab.getSnapshot().mode],
    "Shift+Enter goes to the next cell",
  ).toEqual(["b", "command"]);
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(chosen(), "Ctrl+Enter stays").toBe("b");
  await userEvent.keyboard("{Alt>}{Enter}{/Alt}");
  expect(
    [keys().length, tab.getSnapshot().mode],
    "Alt+Enter adds a cell under it",
  ).toEqual([4, "edit"]);
  logger.info("keys_followed", { cells: keys(), news: newsList.at(-1) });
  expect(keys()[0], "no run key should reach the text").toBe("a = 1");
  await shown.unmount();
});

/**
 * - A click into the code of a cell that is not chosen chooses it, and the
 *   next letters go into it with no other step
 *
 * @example
 * Input: a click into the second cell, then "x" and "y"
 * Output: logs clicked_cell_typed with both letters in that cell alone
 */
test(
  "notebook view types into the cell that was clicked",
  { timeout: TEST_MS },
  async () => {
    const shown = await show(notebookTextOf(KEY_CELLS));
    shown.tab.focus();
    const host = [
      ...document.querySelectorAll<HTMLElement>('[data-cell="b"] div'),
    ].find((div) => div.shadowRoot !== null);
    await userEvent.click(page.elementLocator(host ?? document.body));
    await userEvent.keyboard("xy");
    const { cellList, chosenKey, mode } = shown.tab.getSnapshot();
    logger.info("clicked_cell_typed", { chosenKey, mode, cellList });
    expect([chosenKey, mode], "the click should open the cell").toEqual([
      "b",
      "edit",
    ]);
    expect(
      cellList.map(({ source }) => source.replace("xy", "")),
      "no other letter should change",
    ).toEqual(["a = 1", "b = 2", "c = 3"]);
    expect(cellList[1]?.source, "both letters should be there").toContain("xy");
    await shown.unmount();
  },
);

/**
 * - A Markdown cell opens its source in place of its drawing, and draws again
 *   with what was typed; a click on an output chooses its cell
 *
 * @example
 * Input: Enter on a drawn cell, " more" typed at its end, and Escape
 * Output: logs markdown_cell_edited with the new drawing
 */
test(
  "notebook view opens and draws a markdown cell",
  { timeout: TEST_MS },
  async () => {
    const shown = await show(
      notebookTextOf([
        { type: "markdown", id: "text", source: "Some *words*" },
        { type: "code", id: "code", source: "1", outputs: [printed("out\n")] },
      ]),
    );
    await waitForBlock(shown, "text", "Some words");
    shown.tab.chooseCell("text", "edit");
    await expect
      .poll(() => codeOf(shown, "text"), { message: "the source should open" })
      .toBe("Some *words*");
    await expect
      .poll(() => shown.blockOf("text"), { message: "the drawing should go" })
      .toBeNull();
    await userEvent.keyboard("{Control>}{End}{/Control}{End} more{Escape}");
    await waitForBlock(shown, "text", "Some words more");
    await userEvent.click(
      page.elementLocator(document.querySelector("iframe") ?? document.body),
      {
        position: { x: 300, y: 154 },
      },
    );
    await expect
      .poll(() => shown.tab.getSnapshot().chosenKey, {
        message: "a click on the output should choose its cell",
      })
      .toBe("code");
    await expect
      .poll(() => document.activeElement?.getAttribute("data-cell"), {
        message: "the cell should have the focus, so its keys work",
      })
      .toBe("code");
    logger.info("markdown_cell_edited", {
      source: shown.tab.getSnapshot().cellList[0]?.source,
    });
    await shown.unmount();
  },
);

/**
 * - A broken file shows as text with its reason and with no toolbar, and
 *   nothing offers another view of a file that can be read
 *
 * @example
 * Input: a notebook whose list of cells was cut off, then a good one
 * Output: logs broken_file_shown with the buttons of both
 */
test(
  "notebook view shows a broken file as text",
  { timeout: TEST_MS },
  async () => {
    const broken = await show('{"cells": [');
    await expect
      .element(page.getByRole("textbox", { name: "Text of prices.ipynb" }), {
        message: "the text should show",
      })
      .toBeVisible();
    await expect
      .element(
        page.getByText(
          "This file is not a notebook Folio can read, so it is shown as text.",
        ),
        { message: "it should say why" },
      )
      .toBeVisible();
    const buttonNames = (): string[] =>
      [...document.querySelectorAll("button")].map(
        (button) => button.getAttribute("aria-label") ?? button.textContent,
      );
    const brokenNames = buttonNames();
    expect(
      document.querySelector('[role="toolbar"]'),
      "a file that is no notebook has no notebook toolbar",
    ).toBeNull();
    await broken.unmount();

    const good = await show(notebookTextOf(KEY_CELLS));
    await expect
      .element(page.getByRole("toolbar", { name: "Notebook" }))
      .toBeVisible();
    const goodNames = buttonNames();
    logger.info("broken_file_shown", { brokenNames, goodNames });
    expect(
      [...brokenNames, ...goodNames].filter((name) =>
        /as text|as notebook/i.test(name),
      ),
      "no button should offer another view",
    ).toEqual([]);
    await good.unmount();
  },
);

/**
 * - When a drawing above the view grows, the cell at the top of the view
 *   stays at its height on the screen
 *
 * @example
 * Input: a view in the middle of 60 cells, and 500 px more for the first one
 * Output: logs place_kept with the same height on the screen before and after
 */
test("notebook view keeps its place", { timeout: TEST_MS }, async () => {
  const shown = await show(
    notebookTextOf(
      Array.from({ length: 60 }, (_cell, index) => ({
        type: "code" as const,
        id: `c${String(index)}`,
        source: `line ${String(index)}\n`.repeat(6),
        outputs: [printed(`out ${String(index)}\n`)],
      })),
    ),
  );
  await waitForBlock(shown, "c0", "out 0");
  shown.area().scrollTop = 4_000;
  await expect
    .poll(() => shown.blockOf("c19")?.textContent, { timeout: WAIT_MS })
    .toContain("out 19");
  const firstShown = [...document.querySelectorAll("[data-cell]")].find(
    (cell) =>
      cell.getBoundingClientRect().top >=
      shown.area().getBoundingClientRect().top,
  );
  const before = firstShown?.getBoundingClientRect().top;
  const height = shown.tab.getSnapshot().blockHeightMap.get("c0") ?? 0;
  shown.tab.noteHeights([{ key: "c0", height: height + 500 }]);
  await expect
    .poll(() => shown.area().scrollTop, { message: "the view should move" })
    .toBeGreaterThan(4_400);
  const after = firstShown?.getBoundingClientRect().top;
  logger.info("place_kept", { before, after });
  expect(after, "the cell should stay where it was").toBeCloseTo(
    before ?? 0,
    0,
  );
  await shown.unmount();
});

/**
 * - A long notebook holds few editors, and a cell that was scrolled away
 *   and back still has its undo
 *
 * @example
 * Input: 1,500 cells, "x" typed into the first, a scroll to the end and back, and undo
 * Output: logs few_editors with the counts at both ends and the time until the cells show
 */
test("notebook view keeps few editors", { timeout: TEST_MS }, async () => {
  const text = notebookTextOf(
    Array.from({ length: 1_500 }, (_cell, index) => ({
      type: "code" as const,
      id: `c${String(index)}`,
      source: `value_${String(index)} = 1`,
    })),
  );
  const startMs = performance.now();
  const shown = await show(text);
  const showMs = Math.round(performance.now() - startMs);
  const countEditors = (): number =>
    [...document.querySelectorAll("[data-cell] div")].filter(
      (div) => div.shadowRoot !== null,
    ).length;
  shown.tab.chooseCell("c0", "edit");
  await expect
    .poll(() => codeOf(shown, "c0"), { message: "the first cell should show" })
    .toBe("value_0 = 1");
  const typeMs = performance.now();
  await userEvent.keyboard("x{Escape}");
  const keyMs = Math.round(performance.now() - typeMs);
  const atTop = countEditors();
  shown.area().scrollTop = shown.area().scrollHeight;
  await expect
    .poll(() => codeOf(shown, "c1499"), { message: "the last should show" })
    .toBe("value_1499 = 1");
  const atEnd = countEditors();
  expect(codeOf(shown, "c0"), "the first one has no editor now").toBe("");
  shown.tab.chooseCell("c0", "edit");
  await expect.poll(() => codeOf(shown, "c0")).toBe("xvalue_0 = 1");
  logger.info("few_editors", { atTop, atEnd, showMs, keyMs });
  expect(shown.tab.undo(), "the cell should keep its undo").toBe(true);
  expect(codeOf(shown, "c0"), "the letter should be gone").toBe("value_0 = 1");
  expect(atTop, "few editors at the top").toBeLessThan(100);
  expect(atEnd, "few editors at the end").toBeLessThan(100);
  await shown.unmount();
});

/**
 * - The run button of the chosen cell runs it, its outputs show one by one
 *   with the waiting bar until the first, and the stop button stops it
 * - The chip says each state of Python
 *
 * @example
 * Input: a click on the run button, then two printed lines
 * Output: logs live_output with the words of the chip
 */
test("notebook view shows live output", { timeout: TEST_MS }, async () => {
  const shown = await show(notebookTextOf(KEY_CELLS));
  const chip = page.getByRole("button", { name: /^Python: / });
  await expect.element(chip).toHaveTextContent("Looking for Python…");
  shown.tab.start();
  await expect.element(chip).toHaveTextContent("Not started · prices · 3.12");
  await expect
    .element(page.getByRole("button", { name: "Stop", exact: true }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.click(page.getByRole("button", { name: "Run this cell" }));
  await expect.poll(() => python.runList).toEqual(["run a: a = 1"]);
  shown.tab.applyPythonNotice(NOTEBOOK_NUMBER, "starting");
  await expect.element(chip).toHaveTextContent("Starting · prices · 3.12");
  const number = (): string =>
    shown.cellOf("a")?.querySelector("[data-gutter] span")?.textContent ?? "";
  expect(number(), "a cell that waits for Python says so").toBe("[*]");
  await python.report(READY, started("a", 1));
  shown.tab.applyPythonNotice(NOTEBOOK_NUMBER, "busy");
  const isWaiting = (): boolean =>
    shown.cellOf("a")?.querySelector('[class*="waitBar"]') !== null;
  await expect.poll(isWaiting, { message: "the bar should wait" }).toBe(true);
  await python.report(wrote("a", "first\n"));
  await waitForBlock(shown, "a", "first");
  await expect.poll(isWaiting, { message: "the bar should go" }).toBe(false);
  await python.report(wrote("a", "second\n"));
  await waitForBlock(shown, "a", "second");
  expect(
    shown.blockOf("a")?.textContent,
    "the lines should stand under each other",
  ).toContain("first\nsecond");
  await userEvent.click(page.getByRole("button", { name: "Stop this cell" }));
  await expect.poll(() => python.callList.at(-1)).toBe("stop");
  await python.report(ended("a", 1));
  shown.tab.applyPythonNotice(NOTEBOOK_NUMBER, "idle");
  await expect.poll(number).toBe("[1]");
  await expect.element(chip).toHaveTextContent("Idle · prices · 3.12");
  logger.info("live_output", { chip: chip.element().textContent });
  await shown.unmount();
});

/**
 * - The picker lists the environments, jumps over a broken one, and asks
 *   before a pick ends a running Python; the focus comes back to the chip
 *
 * @example
 * Input: three environments, the second one broken, and the keys of a list
 * Output: logs environment_chosen with the pick
 */
test("notebook view picks an environment", { timeout: TEST_MS }, async () => {
  python.environments = {
    ...FOUND_SEARCH,
    environment_list: [
      { ...NEAR_ENVIRONMENT, folder: "notes", name: "near" },
      { ...NEAR_ENVIRONMENT, folder: "old", name: "gone", is_broken: true },
      NEAR_ENVIRONMENT,
    ],
    used_folder: "notes",
  };
  const shown = await show(notebookTextOf(KEY_CELLS));
  shown.tab.start();
  const chip = page.getByRole("button", { name: /^Python: / });
  await expect.element(chip).toHaveTextContent("Not started · near · 3.12");
  await userEvent.click(chip);
  const rows = page.getByRole("option");
  await expect.element(rows.nth(1)).toHaveTextContent("gonePython missingold/");
  await expect.element(rows.nth(0)).toHaveFocus();
  await expect
    .element(page.getByText("Searched from notes/ up to research/"))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(chip).toHaveFocus();
  shown.tab.runCell("a", "stay");
  await python.report({
    kind: "ready",
    python_version: "3.12.8",
    environment_folder: "notes",
  });
  shown.tab.applyPythonNotice(NOTEBOOK_NUMBER, "idle");
  await userEvent.click(chip);
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(rows.nth(2)).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await userEvent.click(
    page.getByRole("button", { name: "Change environment" }),
  );
  await expect.poll(() => python.callList.at(-1)).toBe("pick ");
  shown.tab.applyPythonNotice(NOTEBOOK_NUMBER, "stopped");
  await python.report({ kind: "ended", end: { kind: "stopped" } });
  await expect.element(chip).toHaveTextContent("Not started · prices · 3.12");
  logger.info("environment_chosen", { calls: python.callList });
  await shown.unmount();
});

/**
 * - A notebook with no environment names the command in the bar, and its run
 *   buttons are off with the reason
 *
 * @example
 * Input: a search that found a project with no .venv
 * Output: logs command_named with the bar
 */
test(
  "notebook view names the command that is missing",
  { timeout: TEST_MS },
  async () => {
    python.environments = {
      ...FOUND_SEARCH,
      environment_list: [],
      used_folder: null,
      fix: { command: "uv_sync", folder: "" },
    };
    const shown = await show(notebookTextOf(KEY_CELLS));
    shown.tab.start();
    const bar = page.getByText(/^No uv environment between/);
    await expect
      .element(bar)
      .toHaveTextContent(
        "No uv environment between notes/ and research/. Run uv sync in research/, then search again.",
      );
    const isOff = page
      .getByRole("button", { name: "Run all", exact: true })
      .element()
      .getAttribute("aria-disabled");
    logger.info("command_named", { bar: bar.element().textContent });
    expect(isOff, "Run all should be off").toBe("true");
    python.environments = FOUND_SEARCH;
    await userEvent.click(page.getByRole("button", { name: "Search again" }));
    await expect.element(bar).not.toBeInTheDocument();
    await shown.unmount();
  },
);
