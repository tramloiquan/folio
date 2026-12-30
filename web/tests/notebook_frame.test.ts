//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import type { NotebookDataItem } from "../src/frame_link";
import {
  appendOutput,
  appendStreamText,
  chooseDataKind,
  cutLongLine,
  EMPTY_STREAM,
  estimateHeight,
  splitAnsi,
  toBlockContent,
} from "../src/notebook_frame";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/notebook_frame.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The one line that the test page of the frame adds to the real page. */
const SHIM_LINE =
  '    <script type="module" src="/tests/fixtures/vitest_import_shim.ts"></script>\n';

/** Kinds of outputs as Jupyter writes them. */
const ITEM_MAP = {
  plain: { mediaType: "text/plain", value: "   close" },
  table: {
    mediaType: "text/html",
    value: "<table><tr><td>1</td></tr></table>",
  },
  scripted: {
    mediaType: "text/html",
    value: "<div></div><SCRIPT >x()</SCRIPT>",
  },
  plotly: { mediaType: "application/vnd.plotly.v1+json", value: "" },
  widget: {
    mediaType: "application/vnd.jupyter.widget-view+json",
    value: "",
  },
  png: { mediaType: "image/png", value: "iVBORw0KGgo=" },
  pdf: { mediaType: "application/pdf", value: "JVBERi0=" },
} as const satisfies Record<string, NotebookDataItem>;

//////////////////////////////////////////////////////////////////////
// NOTEBOOK FRAME TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - An output with several kinds shows one: the table before its plain text,
 *   the picture of a plot that needs a script, and else the line that says why
 *
 * @example
 * Input: a pandas table, a Plotly figure with a PNG, a widget, HTML with a script, and a PDF
 * Output: logs kinds_chosen with draw text/html, draw image/png, two needs_script, and not_drawn
 */
test("one kind of each output is chosen", () => {
  const choiceList = [
    chooseDataKind([ITEM_MAP.plain, ITEM_MAP.table]),
    chooseDataKind([ITEM_MAP.plotly, ITEM_MAP.table, ITEM_MAP.png]),
    chooseDataKind([ITEM_MAP.widget, ITEM_MAP.plain]),
    chooseDataKind([ITEM_MAP.scripted, ITEM_MAP.plain]),
    chooseDataKind([ITEM_MAP.pdf]),
  ];
  logger.info("kinds_chosen", { choiceList });
  expect(choiceList, "each output should get its kind or its line").toEqual([
    { status: "draw", item: ITEM_MAP.table },
    { status: "draw", item: ITEM_MAP.png },
    { status: "needs_script", mediaType: ITEM_MAP.widget.mediaType },
    { status: "needs_script", mediaType: "text/html" },
    { status: "not_drawn", mediaType: "application/pdf" },
  ]);
});

/**
 * - A long text keeps its last 5,000 lines and counts the rest, and a
 *   progress bar keeps its last state, also when it comes in pieces
 *
 * @example
 * Input: 100,000 lines in 10 pieces, and "10%\r", "55%\r", "100%\nDone\n"
 * Output: logs stream_kept { hidden: 95000, last: "line 99999" } and the lines "100%" and "Done"
 */
test("a stream keeps its last lines and applies a carriage return", () => {
  const pieceList = Array.from({ length: 10 }, (_piece, tens) =>
    Array.from(
      { length: 10_000 },
      (_line, ones) => `line ${String(tens * 10_000 + ones)}\n`,
    ).join(""),
  );
  const long = pieceList.reduce(appendStreamText, EMPTY_STREAM);
  const bar = ["10%\r", "55%\r", "100%\nDone\n"].reduce(
    appendStreamText,
    EMPTY_STREAM,
  );
  logger.info("stream_kept", {
    hidden: long.hiddenCount,
    last: long.lines.at(-2),
    bar: bar.lines,
  });
  expect(long.hiddenCount, "95,000 lines should be counted").toBe(95_000);
  expect(long.lines.length, "5,000 lines and the open one").toBe(5_001);
  expect(long.lines.at(-2), "the last line should stay").toBe("line 99999");
  expect(bar.lines, "the bar should show its last state").toEqual([
    "100%",
    "Done",
    "",
  ]);
});

/**
 * - A very long line is cut on screen, with the count of what is missing
 *
 * @example
 * Input: a line of 250,000 characters
 * Output: logs line_cut { shown: 100000, cut: 150000 }
 */
test("a very long line is cut and counted", () => {
  const shown = cutLongLine("x".repeat(250_000));
  logger.info("line_cut", { shown: shown.text.length, cut: shown.cutCount });
  expect(shown.text.length, "100,000 characters should show").toBe(100_000);
  expect(shown.cutCount, "the rest should be counted").toBe(150_000);
});

/**
 * - The colors of a traceback become class names, and every other code is
 *   dropped with its text kept
 *
 * @example
 * Input: "\x1b[1;31mKeyError\x1b[0m: \x1b[38;5;241mx\x1b[39m\x1b]8;;http://evil.test\x07y"
 * Output: logs ansi_split with a red bold run and one plain run
 */
test("ansi colors become class names", () => {
  const runList = splitAnsi(
    "\x1b[1;31mKeyError\x1b[0m: \x1b[38;5;241mx\x1b[39m\x1b]8;;http://evil.test\x07y",
  );
  logger.info("ansi_split", { runList });
  expect(runList[0], "the name should be red and bold").toEqual({
    text: "KeyError",
    classNames: ["ansi-red", "ansi-bold"],
  });
  expect(
    runList
      .slice(1)
      .map((run) => run.text)
      .join(""),
    "the rest should keep its text and no code",
  ).toBe(": xy");
  expect(
    runList.slice(1).every((run) => run.classNames.length === 0),
    "a 256-color code should give plain text",
  ).toBe(true);
});

/**
 * - Pieces of one stream become one output, another stream stays apart, and
 *   the oldest outputs past 1,000 are counted
 *
 * @example
 * Input: two pieces of stdout and one of stderr, and 1,005 values
 * Output: logs outputs_joined { streams: 2, kept: 1000, hidden: 5 }
 */
test("outputs of a running cell join and stay bounded", () => {
  const empty = toBlockContent({
    type: "outputs",
    outputs: [],
    hiddenCount: 0,
  });
  const streams = (
    [
      { type: "stream", name: "stdout", text: "a" },
      { type: "stream", name: "stdout", text: "b\n" },
      { type: "stream", name: "stderr", text: "c" },
    ] as const
  ).reduce(appendOutput, empty);
  const many = Array.from({ length: 1_005 }, (_item, index) => ({
    type: "data" as const,
    items: [{ mediaType: "text/plain", value: String(index) }],
  })).reduce(appendOutput, empty);
  const streamCount = streams.type === "outputs" ? streams.outputs.length : 0;
  const keptCount = many.type === "outputs" ? many.outputs.length : 0;
  const hiddenCount = many.type === "outputs" ? many.hiddenCount : 0;
  logger.info("outputs_joined", {
    streams: streamCount,
    kept: keptCount,
    hidden: hiddenCount,
    height: estimateHeight(streams, 20),
  });
  expect(streamCount, "stdout and stderr should stay apart").toBe(2);
  expect(keptCount, "the last 1,000 should stay").toBe(1_000);
  expect(hiddenCount, "the first five should be counted").toBe(5);
  expect(estimateHeight(streams, 20), "two lines are held").toBe(40);
});

/**
 * - The page the browser tests load is the real frame page with the import
 *   shim, so the tests run the real content policy and the real entry
 *
 * @example
 * Input: notebook_frame.html and tests/fixtures/notebook_frame_fixture.html
 * Output: the same text once the shim line is taken out
 */
test("the test page of the notebook frame is the real page plus the import shim", () => {
  const real = readFileSync("notebook_frame.html", "utf8");
  const fixture = readFileSync(
    "tests/fixtures/notebook_frame_fixture.html",
    "utf8",
  );
  logger.info("fixture_checked", { chars: fixture.length });
  expect(fixture, "the test page should load the shim").toContain(SHIM_LINE);
  expect(
    fixture.replace(SHIM_LINE, ""),
    "apart from the shim, the pages should be the same",
  ).toBe(real);
});
