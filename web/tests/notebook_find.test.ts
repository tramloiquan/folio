//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import { EditorFile } from "../src/editor";
import { findCellPlace, NotebookTab } from "../src/notebook_tab";
import { logger as rootLogger } from "../src/sysconf";

import { notebookTextOf, printed, type SampleCell } from "./notebook_samples";

const logger = rootLogger.bind({ src: "tests/notebook_find.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Five cells: "load" stands in three of them, and in an output and a raw cell, which Find leaves out. */
const FIND_CELLS: readonly SampleCell[] = [
  { type: "markdown", id: "title", source: "# Load the prices" },
  {
    type: "code",
    id: "load",
    source: "df = load()\nLOAD_COUNT = 2",
    run: 1,
    outputs: [printed("load done\n")],
  },
  { type: "raw", id: "raw", source: "load raw" },
  { type: "markdown", id: "text", source: "Nothing here." },
  { type: "code", id: "end", source: "x1 = 1\nreload(x1)" },
];

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/** Opens the cells as a notebook tab that is on no screen. */
function openTab(cells: readonly SampleCell[]): NotebookTab {
  return new NotebookTab({
    file: new EditorFile({
      folderNumber: 1,
      path: "prices.ipynb",
      text: notebookTextOf(cells),
      head: { load_number: 1, is_read_only: false },
    }),
    rootName: "research",
    onOpenFile: () => undefined,
    onStatus: () => undefined,
    onLinkHover: () => undefined,
    onTabKey: () => undefined,
  });
}

/** Gives the current match as "cell:place", with the count as the bar shows it. */
function whereOf(tab: NotebookTab): string {
  const { count, current } = tab.getSnapshot().find;
  const place =
    current === null ? "none" : `${current.key}:${String(current.from)}`;
  return `${place} ${String(count?.index)}/${String(count?.total)}`;
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK FIND TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Many matches are counted over the code and Markdown cells, and next and
 *   previous go through them in the order of the cells and around the end,
 *   each choosing its cell in command mode
 *
 * @example
 * Input: "load" in five cells, four times next, and twice previous
 * Output: logs matches_stepped with each place
 */
test("find goes through the matches of all cells", () => {
  const tab = openTab(FIND_CELLS);
  tab.openFind(false);
  tab.find.change({ query: "load" });
  const steps = [whereOf(tab)];
  for (let turn = 0; turn < 4; turn += 1) {
    tab.find.next();
    steps.push(whereOf(tab));
  }
  tab.find.previous();
  steps.push(whereOf(tab));
  tab.find.previous();
  steps.push(whereOf(tab));
  const { chosenKey, mode, find } = tab.getSnapshot();
  logger.info("matches_stepped", { steps, chosenKey });
  expect(steps, "each step should be the next match").toEqual([
    "title:2 1/4",
    "load:5 2/4",
    "load:12 3/4",
    "end:9 4/4",
    "title:2 1/4",
    "end:9 4/4",
    "load:12 3/4",
  ]);
  expect([chosenKey, mode], "the cell of the match should be chosen").toEqual([
    "load",
    "command",
  ]);
  expect(
    [...find.markMap].map(([key, { matches }]) => [key, matches.length]),
    "raw cells and outputs should have no mark",
  ).toEqual([
    ["title", 1],
    ["load", 2],
    ["end", 1],
  ]);
  tab.closeFind();
  expect(tab.getSnapshot().find.markMap.size, "closing takes them away").toBe(
    0,
  );
  tab.close();
});

/**
 * - No match and one match are said as such, and stepping does no harm
 *
 * @example
 * Input: "absent", then "reload"
 * Output: logs few_matches_checked with 0/0, then 1/1 after each step
 */
test("find says none and one", () => {
  const tab = openTab(FIND_CELLS);
  tab.openFind(false);
  tab.find.change({ query: "absent" });
  tab.find.next();
  tab.find.previous();
  const none = whereOf(tab);
  const chosenAtNone = tab.getSnapshot().chosenKey;
  tab.find.change({ query: "reload" });
  const one = whereOf(tab);
  tab.find.next();
  tab.find.previous();
  logger.info("few_matches_checked", { none, one });
  expect(none, "there should be nothing to go to").toBe("none 0/0");
  expect(chosenAtNone, "the chosen cell should stay").toBe("title");
  expect([one, whereOf(tab)], "the one match should stay current").toEqual([
    "end:7 1/1",
    "end:7 1/1",
  ]);
  tab.find.change({ query: "" });
  expect(tab.getSnapshot().find.count, "an empty field counts nothing").toBe(
    null,
  );
  tab.close();
});

/**
 * - Match Case and Regular Expression change what matches, an unfinished
 *   expression says so, and a match with no letter is passed over
 *
 * @example
 * Input: "LOAD" with case, "^x\\d", "(", and "z*"
 * Output: logs switches_checked with each count
 */
test("find follows match case and regular expressions", () => {
  const tab = openTab(FIND_CELLS);
  tab.openFind(false);
  tab.find.change({ query: "LOAD" });
  const anyCase = whereOf(tab);
  tab.find.change({ isMatchCase: true });
  const exactCase = whereOf(tab);
  tab.find.change({ isRegex: true, query: "^x\\d|load\\(" });
  const expression = tab.getSnapshot().find.count?.total;
  tab.find.change({ query: "(" });
  const { errorMessage, count } = tab.getSnapshot().find;
  tab.find.change({ query: "z*" });
  const empty = tab.getSnapshot().find.count?.total;
  tab.find.change({ isRegex: false, query: "(" });
  const plain = tab.getSnapshot().find.count?.total;
  logger.info("switches_checked", { anyCase, exactCase, expression, plain });
  expect(anyCase, "any case should match without the switch").toBe(
    "title:2 1/4",
  );
  expect(exactCase, "only the exact case should match").toBe("load:12 1/1");
  expect(expression, "x1 at a line start, load(, and reload(").toBe(3);
  expect(errorMessage, "an unfinished expression should say so").toContain(
    "Not finished",
  );
  expect(count, "and count nothing").toBeNull();
  expect(empty, "a match with no letter is none").toBe(0);
  expect(plain, "a plain text means its own signs").toBe(2);
  tab.close();
});

/**
 * - The count follows an edit of a cell while the bar is open, a deleted cell
 *   takes its matches along, and Replace is only said to be missing when it
 *   was asked for
 *
 * @example
 * Input: "load" found, "load" typed into a cell, a cell deleted, and Replace asked for
 * Output: logs find_followed with the counts
 */
test("find follows the cells", () => {
  const tab = openTab(FIND_CELLS);
  tab.openFind(false);
  const isAskedFirst = tab.getSnapshot().find.isReplaceAsked;
  tab.find.change({ query: "load" });
  tab.changeSource("text", "load it here");
  const typed = whereOf(tab);
  tab.deleteCell("load");
  const deleted = tab.getSnapshot().find.count?.total;
  tab.find.next();
  const next = whereOf(tab);
  tab.openFind(true);
  logger.info("find_followed", { typed, deleted, next });
  expect(typed, "the new match counts, and the current one stays").toBe(
    "title:2 1/5",
  );
  expect(deleted, "the matches of a deleted cell should go").toBe(3);
  expect(next, "the next one is in the typed cell").toBe("text:0 2/3");
  expect(whereOf(tab), "asking for Replace keeps the current match").toBe(next);
  expect(
    [isAskedFirst, tab.getSnapshot().find.isReplaceAsked],
    "only Replace should bring its line",
  ).toEqual([false, true]);
  tab.close();
});

/**
 * - A line of the file is found in its cell: a line of the source with its
 *   letter, a line of an output with its cell alone, and a line of the
 *   metadata nowhere; also when the source is one text and the names stand in
 *   another order
 *
 * @example
 * Input: each line of a small notebook
 * Output: logs lines_placed with the cell of each
 */
test("a line of the file is found in its cell", () => {
  const text = notebookTextOf(FIND_CELLS);
  const lines = text.split("\n");
  const placeOf = (part: string): ReturnType<typeof findCellPlace> =>
    findCellPlace(text, lines.findIndex((line) => line.includes(part)) + 1);
  const second = placeOf("LOAD_COUNT");
  const output = placeOf("load done");
  const last = placeOf("reload(x1)");
  const nowhere = placeOf("kernelspec");
  const strange = '{"nbformat": 4,\n"cells": [{\n"source": "a",\n"x": 1}]}';
  logger.info("lines_placed", { second, output, last, nowhere });
  expect(second, "the second line of the code").toEqual({ index: 1, at: 12 });
  expect(output, "a line of an output").toEqual({ index: 1, at: null });
  expect(last, "the last line of the last cell").toEqual({ index: 4, at: 7 });
  expect(nowhere, "a line of no cell").toBeNull();
  expect(
    [1, 2, 3, 4].map((line) => findCellPlace(strange, line)),
    "a source on one line",
  ).toEqual([
    null,
    { index: 0, at: null },
    { index: 0, at: 0 },
    { index: 0, at: null },
  ]);
});
