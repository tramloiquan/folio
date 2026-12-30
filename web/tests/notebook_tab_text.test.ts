//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  type NotebookCell,
  type NotebookReading,
  readNotebook,
  toFrameContent,
  writeNotebook,
} from "../src/notebook_tab";
import { logger as rootLogger } from "../src/sysconf";

import { DOT_PNG, notebookTextOf, printed } from "./notebook_samples";

const logger = rootLogger.bind({ src: "tests/notebook_tab_text.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A notebook in the hand of another tool: names in no order, four spaces, escaped letters, and fields no format names. */
const STRANGE_TEXT = `{
    "nbformat_minor": 4, "nbformat": 4,
    "x_tool": {"cells": [1, 2], "note": "a \\"quoted\\\\\\" ]}, text"},
    "cells": [
        {
            "source": "# Gi\\u00e1 \\u00e9",
            "metadata": {"tags": []},
            "cell_type": "markdown",
            "x_color": "red"
        },
        {"metadata": {}, "outputs": [{"output_type": "stream", "name": "stdout", "text": "1e3\\n"}],
         "source": ["x = 1\\n", "print(x)"], "execution_count": 7, "cell_type": "code"}  ,
        {"cell_type": "raw", "metadata": {}, "source": []}
    ],
    "metadata": {}
}`;

/** The same few cells on one line, as a tool without indentation writes them. */
const ONE_LINE_TEXT =
  '{"cells":[{"cell_type":"code","execution_count":null,"metadata":{},"outputs":[],"source":[]}],"metadata":{},"nbformat":4,"nbformat_minor":4}';

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/** Reads a text that must be a notebook. */
function read(text: string): Extract<NotebookReading, { status: "read" }> {
  const reading = readNotebook(text);
  if (reading.status !== "read") {
    throw new Error(`the text is no notebook: ${reading.reason.kind}`);
  }
  return reading;
}

/** Gives the lines of a text that are not in another, in both directions. */
function changedLines(before: string, after: string): string[] {
  const beforeSet = new Set(before.split("\n"));
  const afterSet = new Set(after.split("\n"));
  return [
    ...before.split("\n").filter((line) => !afterSet.has(line)),
    ...after.split("\n").filter((line) => !beforeSet.has(line)),
  ];
}

/** Gives one of the cells of a list, which the test knows is there. */
function cellAt(
  cellList: readonly NotebookCell[],
  index: number,
): NotebookCell {
  const cell = cellList[index];
  if (cell === undefined) {
    throw new Error(`no cell ${String(index)}`);
  }
  return cell;
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK TEXT TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A notebook that nobody edited is written back character for character,
 *   whatever tool wrote it
 *
 * @example
 * Input: a notebook in Jupyter's form, one in a strange form, one on one line, and an empty one
 * Output: logs notebook_text_same with 4 texts
 */
test("notebook text comes back byte for byte", () => {
  const textList = [
    notebookTextOf([
      { type: "markdown", source: "# Hi" },
      { type: "code", source: "x = 1\n", run: 3, outputs: [printed("a\n")] },
    ]),
    STRANGE_TEXT,
    ONE_LINE_TEXT,
    notebookTextOf([]),
  ];
  const writtenList = textList.map((text) => {
    const { shell, cellList } = read(text);
    return writeNotebook(shell, cellList);
  });
  const strange = read(STRANGE_TEXT);
  logger.info("notebook_text_same", { count: writtenList.length });
  expect(writtenList, "each text should be the same").toEqual(textList);
  expect(
    strange.cellList.map(({ kind, source }) => [kind, source]),
    "the cells should be read, and not the list of the other tool",
  ).toEqual([
    ["markdown", "# Giá é"],
    ["code", "x = 1\nprint(x)"],
    ["raw", ""],
  ]);
});

/**
 * - A changed source changes the lines of its own cell alone, and a cell
 *   that is taken away, moved, or added leaves the others as they were
 *
 * @example
 * Input: a notebook of three cells, each kind of change in turn
 * Output: logs notebook_text_changed with the changed lines of the edit
 */
test("notebook text changes one cell only", () => {
  const text = notebookTextOf([
    { type: "code", id: "a", source: "first = 1\nsecond = 2" },
    { type: "code", id: "b", source: "b = 1", outputs: [printed("b\n")] },
    { type: "markdown", id: "c", source: "last" },
  ]);
  const { shell, cellList } = read(text);
  const [a, b, c] = [0, 1, 2].map((index) => cellAt(cellList, index));
  if (a === undefined || b === undefined || c === undefined) {
    throw new Error("three cells were written");
  }
  const edited = writeNotebook(shell, [
    { ...a, source: "first = 10\nsecond = 2" },
    b,
    c,
  ]);
  const lines = changedLines(text, edited);
  const typed = { ...a, source: "x" };
  const changedBack = writeNotebook(shell, [
    { ...typed, source: a.source },
    b,
    c,
  ]);
  const shorter = JSON.parse(writeNotebook(shell, [a, c])) as {
    cells: { id: string }[];
  };
  const moved = writeNotebook(shell, [b, a, c]);
  const strange = read(STRANGE_TEXT);
  const strangeEdited = writeNotebook(strange.shell, [
    { ...cellAt(strange.cellList, 0), source: "# New" },
    ...strange.cellList.slice(1),
  ]);
  logger.info("notebook_text_changed", { lines });
  expect(lines, "one line should go and one should come").toEqual([
    '    "first = 1\\n",',
    '    "first = 10\\n",',
  ]);
  expect(changedBack, "a cell that is changed back is the same").toBe(text);
  expect(
    shorter.cells.map(({ id }) => id),
    "the middle cell should be gone",
  ).toEqual(["a", "c"]);
  expect(changedLines(text, moved), "a move should change no line").toEqual([]);
  expect(
    (JSON.parse(moved) as { cells: { id: string }[] }).cells.map(
      ({ id }) => id,
    ),
    "the cells should have changed places",
  ).toEqual(["b", "a", "c"]);
  expect(
    strangeEdited,
    "one text should stay one text, and all around it the same",
  ).toBe(STRANGE_TEXT.replace("# Gi\\u00e1 \\u00e9", "# New"));
});

/**
 * - A switch to Markdown takes the fields of code away, and the way back
 *   writes them where Jupyter does; a new cell stands in Jupyter's form
 *
 * @example
 * Input: a code cell made Markdown and code again, and a cell added to an empty notebook and to a one-line one
 * Output: logs notebook_cell_switched with the names of the fields each time
 */
test("notebook text switches and adds a cell", () => {
  const text = notebookTextOf([
    { type: "code", id: "a", source: "x", run: 2, outputs: [printed("x\n")] },
  ]);
  const { shell, cellList } = read(text);
  const cell = cellAt(cellList, 0);
  const markdownText = writeNotebook(shell, [
    { ...cell, kind: "markdown", outputs: [], runNumber: null },
  ]);
  const asMarkdown = read(markdownText);
  const codeText = writeNotebook(asMarkdown.shell, [
    { ...cellAt(asMarkdown.cellList, 0), kind: "code" },
  ]);
  const namesOf = (written: string): string[] =>
    Object.keys((JSON.parse(written) as { cells: object[] }).cells[0] ?? {});
  const added: NotebookCell = {
    ...cell,
    newId: "new1",
    outputs: [],
    runNumber: null,
    origin: null,
  };
  const empty = read("");
  const emptyText = writeNotebook(empty.shell, [added]);
  const oneLine = read(ONE_LINE_TEXT);
  const oneLineText = writeNotebook(oneLine.shell, [
    ...oneLine.cellList,
    { ...added, newId: null },
  ]);
  logger.info("notebook_cell_switched", {
    markdown: namesOf(markdownText),
    code: namesOf(codeText),
  });
  expect(namesOf(markdownText), "the fields of code should go").toEqual([
    "cell_type",
    "id",
    "metadata",
    "source",
  ]);
  expect(namesOf(codeText), "they should come back in Jupyter's place").toEqual(
    ["cell_type", "execution_count", "id", "metadata", "outputs", "source"],
  );
  expect(emptyText, "a cell of an empty file should look like Jupyter's").toBe(
    '{\n "cells": [\n  {\n   "cell_type": "code",\n   "execution_count": null,\n   "id": "new1",\n   "metadata": {},\n   "outputs": [],\n   "source": [\n    "x"\n   ]\n  }\n ],\n "metadata": {},\n "nbformat": 4,\n "nbformat_minor": 5\n}\n',
  );
  expect(
    (JSON.parse(oneLineText) as { cells: object[] }).cells.length,
    "a file on one line should take a cell too",
  ).toBe(2);
  expect(oneLineText, "it should stay on one line").not.toContain("\n");
  expect(
    writeNotebook(shell, []).replace(/\s/g, ""),
    "a notebook can lose every cell",
  ).toContain('"cells":[],');
});

/**
 * - A notebook as large as Folio opens reads and writes back equal, and an
 *   edit of one cell keeps the rest; the times are logged
 *
 * @example
 * Input: 1,400 cells with pictures, 20 MB together
 * Output: logs large_notebook_text with the times to read, write, and write after an edit
 */
test("notebook text of 20 MB", () => {
  const picture = DOT_PNG.repeat(500);
  const text = notebookTextOf(
    Array.from({ length: 1_400 }, (_cell, index) => ({
      type: index % 3 === 0 ? ("markdown" as const) : ("code" as const),
      source: `line ${String(index)}\n`.repeat(8),
      outputs:
        index % 3 === 1
          ? [
              {
                data: { "image/png": picture, "text/plain": ["<Figure>"] },
                metadata: {},
                output_type: "display_data",
              },
            ]
          : [],
    })),
  );
  const startMs = performance.now();
  const { shell, cellList } = read(text);
  const readMs = performance.now() - startMs;
  const isSame = writeNotebook(shell, cellList) === text;
  const writeMs = performance.now() - startMs - readMs;
  const edited = writeNotebook(
    shell,
    cellList.with(7, { ...cellAt(cellList, 7), source: "changed" }),
  );
  logger.info("large_notebook_text", {
    megabytes: Math.round(text.length / 1e6),
    readMs: Math.round(readMs),
    writeMs: Math.round(writeMs),
  });
  expect(text.length, "the notebook should be large").toBeGreaterThan(
    20_000_000,
  );
  expect(isSame, "it should come back equal").toBe(true);
  expect(read(edited).cellList.length, "no cell should be lost").toBe(1_400);
});

/**
 * - A broken file, another JSON file, a damaged cell, and other formats are
 *   no notebook that Folio shows as cells, and each says why
 *
 * @example
 * Input: broken JSON, a list, a notebook with a heading cell, format 3, and format 5
 * Output: logs notebook_text_refused with old_format for format 3, and not_a_notebook for the rest
 */
test("notebook text refuses other files", () => {
  const reasonList = [
    '{"cells": [',
    "[]",
    '{"name": "folio"}',
    notebookTextOf([{ type: "raw", source: "x" }]).replace("raw", "heading"),
    '{"nbformat": 3, "nbformat_minor": 0, "worksheets": []}',
    '{"nbformat": 5, "nbformat_minor": 0, "cells": []}',
  ].map((text) => {
    const reading = readNotebook(text);
    return reading.status === "refused" ? reading.reason : null;
  });
  logger.info("notebook_text_refused", { reasonList });
  const other = { kind: "not_a_notebook" };
  expect(reasonList, "each should say why").toEqual([
    other,
    other,
    other,
    other,
    { kind: "old_format", format: 3 },
    other,
  ]);
});

/**
 * - What a cell holds becomes the content of its block, with lines joined,
 *   JSON kinds left empty, and an unknown type named
 *
 * @example
 * Input: a code cell with a print, an error, a plot, and an output of no known type, and a Markdown cell with an attachment
 * Output: logs frame_content_made with four outputs and one attachment
 */
test("the outputs of a cell become the content of its block", () => {
  const { cellList } = read(
    notebookTextOf([
      {
        type: "code",
        source: "x",
        outputs: [
          { output_type: "stream", name: "stderr", text: ["a\n", "b"] },
          {
            output_type: "error",
            ename: "KeyError",
            evalue: "'x'",
            traceback: ["one", "two"],
          },
          {
            output_type: "display_data",
            data: {
              "application/vnd.plotly.v1+json": { data: [] },
              "image/png": "AAAA",
            },
          },
          { output_type: "x_new" },
        ],
      },
      { type: "raw", source: "kept as text" },
      { type: "markdown", source: " " },
    ]),
  );
  const content = toFrameContent(cellAt(cellList, 0));
  logger.info("frame_content_made", { content });
  expect(content, "each output should have its shape").toEqual({
    type: "outputs",
    hiddenCount: 0,
    outputs: [
      { type: "stream", name: "stderr", text: "a\nb" },
      {
        type: "error",
        name: "KeyError",
        message: "'x'",
        traceback: "one\ntwo",
      },
      {
        type: "data",
        items: [
          { mediaType: "application/vnd.plotly.v1+json", value: "" },
          { mediaType: "image/png", value: "AAAA" },
        ],
      },
      { type: "data", items: [{ mediaType: "x_new", value: "" }] },
    ],
  });
  expect(
    [1, 2].map((index) => toFrameContent(cellAt(cellList, index))),
    "a raw cell and an empty one need no block",
  ).toEqual([null, null]);
});
