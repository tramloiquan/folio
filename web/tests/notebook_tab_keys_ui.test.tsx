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
import { placeOfNotebookFrame } from "./notebook_frame_page";
import { NotebookPython } from "./notebook_python";
import { notebookTextOf, type SampleCell } from "./notebook_samples";

const logger = rootLogger.bind({ src: "tests/notebook_tab_keys_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The time each test may take, in milliseconds. */
const TEST_MS = 60_000;

/** Three short cells, the last one Markdown. */
const KEY_CELLS: readonly SampleCell[] = [
  { type: "code", id: "a", source: "a = 1" },
  { type: "code", id: "b", source: "b = 2" },
  { type: "markdown", id: "c", source: "Notes" },
];

/** Six cells, each named by its source. */
const LETTER_CELLS: readonly SampleCell[] = ["a", "b", "c", "d", "e", "f"].map(
  (name) => ({
    type: "code",
    id: name,
    source: name,
  }),
);

/** Thirty cells, more than the view holds. */
const LONG_CELLS: readonly SampleCell[] = Array.from(
  { length: 30 },
  (_, index) => ({
    type: "code",
    id: `n${String(index)}`,
    source: `n${String(index)}`,
  }),
);

/** The time between two repeats of a held key, in milliseconds. */
const REPEAT_MS = 40;

/** A point inside the gutter of a cell, off its run button, in px from its corner. */
const GUTTER_POINT = { x: 8, y: 12 };

//////////////////////////////////////////////////////////////////////
// NOTEBOOK TAB KEYS TESTS
//////////////////////////////////////////////////////////////////////

let standIn: CoreStandIn;

beforeEach(async () => {
  await page.viewport(1000, 800);
  const python = new NotebookPython();
  standIn = installCoreStandIn({
    ...python.handlers,
    save_file: () => ({ answer: { kind: "saved" }, payload: null }),
  });
  python.attach(standIn);
});

afterEach(() => {
  standIn.remove();
});

/** A notebook on the screen, and what a test reads of it. */
interface Shown {
  readonly tab: NotebookTab;
  readonly unmount: () => Promise<void>;
  /** Give the element of a cell. */
  readonly cellOf: (key: string) => HTMLElement;
  /** Give the texts of the cells in their order. */
  readonly sources: () => string[];
}

/**
 * - Draws a notebook in an area of 960 by 700 px
 *
 * @param text - the text of the file
 * @returns the tab and its readers
 * @example
 * Input: await show(notebookTextOf(KEY_CELLS))
 * Output: three cells on the screen, the first one chosen
 */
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
    onStatus: () => undefined,
    onLinkHover: () => undefined,
    onTabKey: () => undefined,
    framePlace: placeOfNotebookFrame(location.hostname),
  });
  const screen = await render(
    <div style={{ width: "960px", height: "700px" }}>
      <NotebookView tab={tab} />
    </div>,
  );
  return {
    tab,
    unmount: () => screen.unmount(),
    cellOf: (key) => {
      const cell = screen.container.querySelector<HTMLElement>(
        `[data-cell="${key}"]`,
      );
      if (cell === null) {
        throw new Error(`the notebook has no cell ${key}`);
      }
      return cell;
    },
    sources: () => tab.getSnapshot().cellList.map(({ source }) => source),
  };
}

/**
 * - Clicks the gutter of a cell with the mouse, as the operator chooses a cell
 *
 * @param shown - the notebook
 * @param key - the key of the cell
 * @example
 * Input: await clickGutter(shown, "a")
 * Output: the cell a has the focus, in command mode
 */
async function clickGutter(shown: Shown, key: string): Promise<void> {
  await userEvent.click(shown.cellOf(key), { position: GUTTER_POINT });
  await expect
    .poll(() => document.activeElement?.getAttribute("data-cell"), {
      message: `a click on its gutter should give the cell ${key} the focus`,
    })
    .toBe(key);
}

/**
 * - After a click of the mouse, a cell that A or B and then Enter, + Code,
 *   or Shift+Enter made takes letters, and one Escape leaves it: the next D D deletes it,
 *   and no letter reaches any cell; the same in a Markdown cell
 * - The window of Folio is WebKit, which keeps the cursor of a text after
 *   a click elsewhere, so the test runs there too
 *
 * @example
 * Input: a click on the gutter, then B, "new", Escape, and D D, and the same after A, + Code, Shift+Enter, and in a Markdown cell
 * Output: logs letters_kept_out with the three cells as they were
 */
test(
  "notebook view keeps letters out of a cell after escape",
  { timeout: TEST_MS },
  async () => {
    const shown = await show(notebookTextOf(KEY_CELLS));
    const { tab } = shown;
    const before = shown.sources();
    const mode = (): string => tab.getSnapshot().mode;
    const leaveNewCell = async (made: string): Promise<void> => {
      expect(
        [shown.sources().length, mode()],
        `${made} adds a cell and edits it`,
      ).toEqual([4, "edit"]);
      await userEvent.keyboard("new{Escape}");
      expect(mode(), `one Escape leaves the cell that ${made} made`).toBe(
        "command",
      );
      expect(shown.sources(), `the typed text stays after ${made}`).toContain(
        "new",
      );
      await userEvent.keyboard("dd");
      expect(
        [shown.sources(), mode()],
        `D D deletes the cell that ${made} made, and types nothing`,
      ).toEqual([before, "command"]);
    };
    await clickGutter(shown, "a");
    await userEvent.keyboard("b{Enter}");
    await leaveNewCell("B");
    await clickGutter(shown, "b");
    await userEvent.keyboard("a{Enter}");
    await leaveNewCell("A");
    await userEvent.click(
      page.getByRole("button", { name: "Code", exact: true }).last(),
    );
    await leaveNewCell("+ Code");
    await clickGutter(shown, "c");
    await userEvent.keyboard("{Enter}{Shift>}{Enter}{/Shift}");
    await leaveNewCell("Shift+Enter in the last cell");
    await clickGutter(shown, "c");
    await userEvent.keyboard(
      "{Enter}{Control>}{End}{/Control}{End} more{Escape}xq",
    );
    expect(
      [shown.sources()[2], mode()],
      "a letter after Escape stays out of a Markdown cell",
    ).toEqual(["Notes more", "command"]);
    logger.info("letters_kept_out", { sources: shown.sources() });
    await shown.unmount();
  },
);

/**
 * - In a new notebook, the one empty cell takes letters after a click, one
 *   Escape leaves it, and D D deletes it with no error, leaving an empty
 *   cell again
 *
 * @example
 * Input: a notebook with no cell, a click on the gutter, then Enter, "x", Escape, and D D
 * Output: logs empty_cell_deleted with one empty cell and no problem
 */
test(
  "notebook view deletes the one cell of a new notebook",
  { timeout: TEST_MS },
  async () => {
    const shown = await show(notebookTextOf([]));
    const { tab } = shown;
    const firstKey = tab.getSnapshot().chosenKey ?? "";
    await clickGutter(shown, firstKey);
    await userEvent.keyboard("{Enter}x{Escape}");
    expect(
      [shown.sources(), tab.getSnapshot().mode],
      "the letter is in the cell, and Escape leaves it",
    ).toEqual([["x"], "command"]);
    await userEvent.keyboard("dd");
    const snapshot = tab.getSnapshot();
    logger.info("empty_cell_deleted", {
      sources: shown.sources(),
      problem: snapshot.problem,
    });
    expect(
      [shown.sources(), snapshot.isDraft, snapshot.mode, snapshot.problem],
      "D D leaves one empty cell, with no error",
    ).toEqual([[""], true, "command", null]);
    await userEvent.keyboard("dd");
    expect(
      [shown.sources(), tab.getSnapshot().problem],
      "D D on the empty cell changes nothing and says no error",
    ).toEqual([[""], null]);
    await shown.unmount();
  },
);

/**
 * - Gives the place of the chosen cell, and tells whether it is in view with
 *   the focus
 *
 * @param shown - the notebook
 * @returns the index of the chosen cell
 * @example
 * Input: await chosenIndexInView(shown) after B on the second cell
 * Output: 2
 */
async function chosenIndexInView(shown: Shown): Promise<number> {
  const { chosenKey, cellList } = shown.tab.getSnapshot();
  const key = chosenKey ?? "";
  await expect
    .poll(
      () => {
        const cell = shown.cellOf(key);
        const area =
          cell.closest('[role="list"]')?.parentElement?.parentElement;
        const box = cell.getBoundingClientRect();
        const view = area?.getBoundingClientRect();
        return [
          document.activeElement === cell,
          view !== undefined && box.top >= view.top && box.top < view.bottom,
        ];
      },
      { message: "the chosen cell should have the focus and be in view" },
    )
    .toEqual([true, true]);
  return cellList.findIndex((cell) => cell.key === key);
}

/**
 * - Quick presses of A, B, and D D make and take away the right cells in the
 *   right order, ten Z take each back, and nothing is typed
 *
 * @example
 * Input: A A A, B B B, D D D D, then A and B, then ten Z, on a long notebook
 * Output: logs quick_presses_followed with the thirty cells as they were
 */
test(
  "notebook view adds and deletes cells with quick presses",
  { timeout: TEST_MS },
  async () => {
    const shown = await show(notebookTextOf(LONG_CELLS));
    const { tab } = shown;
    const before = shown.sources();
    const state = async (): Promise<unknown[]> => [
      shown.sources(),
      await chosenIndexInView(shown),
      tab.getSnapshot().mode,
    ];
    const withAt = (
      list: readonly string[],
      index: number,
      count: number,
    ): string[] => list.toSpliced(index, 0, ...Array<string>(count).fill(""));
    tab.chooseCell("n15");
    await chosenIndexInView(shown);
    await userEvent.keyboard("aaa");
    const above = withAt(before, 15, 3);
    expect(await state(), "A A A adds three cells above").toEqual([
      above,
      15,
      "command",
    ]);
    await userEvent.keyboard("bbb");
    const below = withAt(above, 16, 3);
    expect(await state(), "B B B adds three cells below").toEqual([
      below,
      18,
      "command",
    ]);
    await userEvent.keyboard("dddd");
    expect(await state(), "D D D D deletes two cells").toEqual([
      below.toSpliced(18, 2),
      18,
      "command",
    ]);
    await userEvent.keyboard("ab");
    await userEvent.keyboard("zzzzzzzzzz");
    expect(await state(), "ten Z take back all ten changes").toEqual([
      before,
      15,
      "command",
    ]);
    await userEvent.keyboard("b{Enter}typed{Escape}");
    expect(await state(), "Enter types in the chosen cell").toEqual([
      before.toSpliced(16, 0, "typed"),
      16,
      "command",
    ]);
    tab.chooseCell("n29");
    await chosenIndexInView(shown);
    await userEvent.keyboard("dd");
    expect(
      [shown.sources().at(-1), tab.getSnapshot().chosenKey],
      "D D on the last cell chooses the one before",
    ).toEqual(["n28", "n28"]);
    logger.info("quick_presses_followed", { count: shown.sources().length });
    await shown.unmount();
  },
);

/**
 * - Presses a key and holds it, as the repeats of a keyboard do
 *
 * @param key - the key, such as `a` or `Enter`
 * @param init - what else the press holds, such as Shift
 * @example
 * Input: await holdKey("b")
 * Output: one press and four repeats reach the element with the focus
 */
async function holdKey(
  key: string,
  init: KeyboardEventInit = {},
): Promise<void> {
  for (const repeat of [false, true, true, true, true]) {
    let target = document.activeElement;
    while (target?.shadowRoot?.activeElement) {
      target = target.shadowRoot.activeElement;
    }
    target?.dispatchEvent(
      new KeyboardEvent("keydown", {
        ...init,
        key,
        code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
        repeat,
        bubbles: true,
        composed: true,
        cancelable: true,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, REPEAT_MS));
  }
}

/**
 * - A held key adds, deletes, or undoes no more than its first press
 *
 * @example
 * Input: A, B, D, D, Z, and Shift+Enter, each held
 * Output: logs held_keys_counted_once with the cells
 */
test("notebook view counts a held key once", { timeout: TEST_MS }, async () => {
  const shown = await show(notebookTextOf(LETTER_CELLS));
  const { tab } = shown;
  const count = (): number => shown.sources().length;
  await clickGutter(shown, "c");
  await holdKey("a");
  expect(count(), "a held A adds one cell").toBe(7);
  await holdKey("b");
  expect(count(), "a held B adds one cell").toBe(8);
  await holdKey("z");
  expect(count(), "a held Z takes back one").toBe(7);
  await userEvent.keyboard("z");
  await holdKey("d");
  expect(count(), "a held D is one press of D D").toBe(6);
  await userEvent.keyboard("d");
  expect(count(), "a second press of D deletes").toBe(5);
  await holdKey("d");
  expect(count(), "a held D after D D deletes no more").toBe(5);
  await userEvent.keyboard("z");
  await clickGutter(shown, "f");
  await userEvent.keyboard("{Enter}");
  await holdKey("Enter", { shiftKey: true });
  expect(
    [shown.sources(), tab.getSnapshot().mode],
    "a held Shift+Enter in the last cell adds one, with no new line",
  ).toEqual([["a", "b", "c", "d", "e", "f", ""], "edit"]);
  logger.info("held_keys_counted_once", { sources: shown.sources() });
  await shown.unmount();
});

/**
 * - On the one empty cell of a new notebook, A gives two cells, and Z one
 *
 * @example
 * Input: a notebook with no cell, A, then Z
 * Output: logs draft_kept with one empty cell
 */
test("notebook view adds to a new notebook", { timeout: TEST_MS }, async () => {
  const shown = await show(notebookTextOf([]));
  const { tab } = shown;
  await clickGutter(shown, tab.getSnapshot().chosenKey ?? "");
  await userEvent.keyboard("a");
  expect(
    [shown.sources(), await chosenIndexInView(shown)],
    "A adds a cell above the empty one",
  ).toEqual([["", ""], 0]);
  await userEvent.keyboard("z");
  expect(shown.sources(), "Z leaves the one empty cell").toEqual([""]);
  logger.info("draft_kept", { isDraft: tab.getSnapshot().isDraft });
  await shown.unmount();
});
