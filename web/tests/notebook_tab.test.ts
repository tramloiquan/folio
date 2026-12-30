//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import { type CoreStandIn, installCoreStandIn } from "../src/bridge_client";
import { EditorFile } from "../src/editor";
import { NotebookTab, type StatusAction } from "../src/notebook_tab";
import { layoutCells, measureContents } from "../src/notebook_tab/cell_layout";
import { logger as rootLogger } from "../src/sysconf";

import { ManualClock } from "./manual_clock";
import { notebookTextOf, printed, type SampleCell } from "./notebook_samples";

const logger = rootLogger.bind({ src: "tests/notebook_tab.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A notebook of three cells, the second with an output. */
const SAMPLE_LIST: readonly SampleCell[] = [
  { type: "markdown", id: "title", source: "# Daily prices" },
  {
    type: "code",
    id: "load",
    source: "x = 1",
    run: 3,
    outputs: [printed("1\n")],
  },
  { type: "markdown", id: "end", source: "Back to [top](#daily-prices)" },
];

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/** A tab over a stand-in core that holds the file. */
interface OpenTab {
  readonly tab: NotebookTab;
  readonly file: EditorFile;
  readonly clock: ManualClock;
  /** Every request, in order, with the text of a save. */
  readonly callList: { readonly name: string; readonly text: string }[];
  readonly newsList: { message: string; action?: StatusAction | undefined }[];
  readonly onDisk: { text: string; load: number; isRefused: boolean };
  readonly standIn: CoreStandIn;
}

/** Opens a text as a notebook tab. */
function openTab(text: string, isReadOnly = false): OpenTab {
  const callList: { name: string; text: string }[] = [];
  const newsList: OpenTab["newsList"] = [];
  const onDisk = { text, load: 1, isRefused: false };
  const load = (): { load_number: number; is_read_only: boolean } => {
    onDisk.load += 1;
    return { load_number: onDisk.load, is_read_only: false };
  };
  const standIn = installCoreStandIn({
    save_file: (args, sent) => {
      callList.push({ name: "save_file", text: sent });
      const isConflict = onDisk.isRefused || args.load_number !== onDisk.load;
      if (!isConflict) {
        onDisk.text = sent;
      }
      return {
        answer: isConflict
          ? { kind: "conflict", change: "changed" }
          : { kind: "saved" },
        payload: null,
      };
    },
    load_other_version: () => ({ answer: load(), payload: onDisk.text }),
    resolve_link: (args) => {
      callList.push({ name: "resolve_link", text: args.link });
      return { answer: args.link, payload: null };
    },
    open_address: (args) => {
      callList.push({ name: "open_address", text: args.address });
      return { answer: null, payload: null };
    },
  });
  const clock = new ManualClock();
  const file = new EditorFile({
    folderNumber: 1,
    path: "notes/prices.ipynb",
    text,
    head: { load_number: 1, is_read_only: isReadOnly },
    clock,
  });
  const tab = new NotebookTab({
    file,
    rootName: "research",
    onOpenFile: (path) => {
      callList.push({ name: "tab_opened", text: path });
    },
    onStatus: (message, action) => {
      newsList.push({ message, action });
    },
    onLinkHover: () => undefined,
    onTabKey: () => undefined,
  });
  return { tab, file, clock, callList, newsList, onDisk, standIn };
}

/** Gives the keys of the cells in their order. */
function keysOf(tab: NotebookTab): string[] {
  return tab.getSnapshot().cellList.map(({ key }) => key);
}

/** Lets the answers of the stand-in arrive. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK TAB TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - The cells start 24 px from the left and end 24 px from the right of the
 *   area at any width, the blocks start 48 px inside, and the contents fit
 *   beside the cells from 800 px plus their own column
 *
 * @example
 * Input: layoutCells of one cell at 600, 1,000, and 2,400 px, and measureContents at 1,071 and 1,072 px
 * Output: logs layout_checked with the edges, and room from 1,072 px
 */
test("layout uses the width of the tab", () => {
  const sizeList = [{ key: "a", boxHeight: 46, blockHeight: 20 }];
  for (const areaWidth of [600, 1000, 2400]) {
    const layout = layoutCells(sizeList, areaWidth);
    const place = layout.placeList[0];
    logger.info("layout_checked", { areaWidth, layout });
    expect(layout.left, "the cells should start at the margin").toBe(24);
    expect(layout.left + layout.width, "and end at the margin").toBe(
      areaWidth - 24,
    );
    expect(place?.left, "a block should start after the gutter").toBe(72);
    expect(
      (place?.left ?? 0) + (place?.width ?? 0),
      "and end with the cell",
    ).toBe(areaWidth - 24);
  }
  expect(measureContents(1071, 1).hasRoom, "1,071 px has no room").toBe(false);
  expect(measureContents(1072, 1), "1,072 px has").toEqual({
    width: 272,
    hasRoom: true,
  });
  expect(measureContents(1200, 1.5), "a larger font needs more").toEqual({
    width: 408,
    hasRoom: false,
  });
});

/**
 * - Each change of the cells comes back with undo and goes again with redo, a
 *   deleted cell with its outputs, and the text is the same as at the start
 *
 * @example
 * Input: delete, add, move, and switch, then 4 times undo, then 4 times redo
 * Output: logs cells_undone with the same text as before
 */
test("notebook tab undoes each change of its cells", () => {
  const text = notebookTextOf(SAMPLE_LIST);
  const { tab, file, newsList, standIn } = openTab(text);
  try {
    tab.deleteCell("load");
    expect(keysOf(tab), "the cell should be gone").toEqual(["title", "end"]);
    expect(newsList.at(-1)?.message, "the status bar offers the way back").toBe(
      "Cell deleted",
    );
    tab.addCell("code", { index: 0 });
    expect(tab.getSnapshot().mode, "a new cell is edited").toBe("edit");
    tab.moveCell("end", -1);
    tab.switchCell("title", "code");
    const changed = file.readText();
    const kinds = tab.getSnapshot().cellList.map(({ kind }) => kind);
    expect(kinds, "all four changes should show").toEqual([
      "code",
      "markdown",
      "code",
    ]);
    const undone = [1, 2, 3, 4].map(() => tab.undo());
    expect(undone, "each change should have a step").toEqual([
      true,
      true,
      true,
      true,
    ]);
    logger.info("cells_undone", { isSame: file.readText() === text });
    expect(file.readText(), "everything should be as it was").toBe(text);
    expect(tab.undo(), "no step should be left").toBe(false);
    const redone = [1, 2, 3, 4].map(() => tab.redo());
    expect(redone, "each step should go again").toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(file.readText(), "the changes should be back").toBe(changed);
  } finally {
    standIn.remove();
  }
});

/**
 * - A changed cell reaches the file after the pause with no save command, a
 *   notebook nobody edits is never written, and an empty one gets its cell
 *   with the first letter
 *
 * @example
 * Input: a tab that only looks around, then a typed cell, then an empty file with a letter
 * Output: logs notebook_saved with one save for each edit
 */
test("notebook tab saves through its file", async () => {
  const text = notebookTextOf(SAMPLE_LIST);
  const first = openTab(text);
  try {
    first.tab.runKey("choose_next");
    first.tab.runKey("edit");
    first.tab.runKey("leave_edit");
    first.tab.openFind(false);
    first.tab.find.change({ query: "x" });
    first.tab.closeFind();
    await first.file.handOver();
    first.clock.advance(10_000);
    await settle();
    expect(first.callList, "looking around should write nothing").toEqual([]);

    first.tab.changeSource("load", "x = 2");
    expect(
      first.file.getSnapshot().saveState.status,
      "the edit should wait",
    ).toBe("waiting");
    first.clock.advance(1_000);
    await settle();
    logger.info("notebook_saved", { saves: first.callList.length });
    expect(
      first.callList.map(({ name }) => name),
      "the edit should be saved once",
    ).toEqual(["save_file"]);
    expect(first.onDisk.text, "only the source should differ").toBe(
      text.replace("x = 1", "x = 2"),
    );
  } finally {
    first.standIn.remove();
  }
  const empty = openTab("");
  try {
    const { cellList, isDraft } = empty.tab.getSnapshot();
    expect(isDraft, "an empty file should show one draft cell").toBe(true);
    expect(empty.file.readText(), "the draft is not in the file").toBe("");
    empty.tab.changeSource(cellList[0]?.key ?? "", "p");
    await empty.file.handOver();
    expect(empty.onDisk.text, "the first letter should make a notebook").toBe(
      notebookTextOf([
        { type: "code", id: cellList[0]?.key ?? "", source: "p" },
      ]).replace(
        / "metadata": \{\n {2}"kernelspec[\s\S]*?\n \},/,
        ' "metadata": {},',
      ),
    );
  } finally {
    empty.standIn.remove();
  }
});

/**
 * - A version from outside becomes the cells, and one undo brings the
 *   operator's cells back, which the core then asks about
 * - A version that is no notebook shows as text, with its reason, and the
 *   cells come back by themselves with undo, or with a version that is one
 *
 * @example
 * Input: an edit, another program's version, load it, undo, then a broken version, undo, broken again, and a good one
 * Output: logs outside_version_taken with the cells of each step
 */
test("notebook tab takes a version from outside", async () => {
  const { tab, file, onDisk, standIn } = openTab(notebookTextOf(SAMPLE_LIST));
  try {
    tab.changeSource("load", "mine");
    onDisk.text = notebookTextOf([
      { type: "code", id: "load", source: "theirs" },
      { type: "code", id: "more", source: "" },
    ]);
    onDisk.isRefused = true;
    await file.handOver();
    expect(file.getSnapshot().saveState.status, "the core should ask").toBe(
      "conflict",
    );
    await file.loadOtherVersion();
    expect(keysOf(tab), "their cells should show").toEqual(["load", "more"]);
    expect(tab.undo(), "there should be a step back").toBe(true);
    const mine = tab.getSnapshot().cellList.map(({ source }) => source);
    expect(mine, "my cells should be back").toContain("mine");
    await file.handOver();
    expect(file.getSnapshot().saveState.status, "it should ask again").toBe(
      "conflict",
    );

    onDisk.text = '{"cells": [';
    await file.loadOtherVersion();
    const { viewKind, textReason } = tab.getSnapshot();
    logger.info("outside_version_taken", { viewKind, textReason });
    expect(viewKind, "a broken version should show as text").toBe("text");
    expect(textReason, "it should say why").toEqual({ kind: "not_a_notebook" });
    expect(file.readText(), "nothing of it should be lost").toBe('{"cells": [');
    expect(tab.undo(), "the undo of the text should go back").toBe(true);
    await settle();
    expect(tab.getSnapshot().viewKind, "the cells should show again").toBe(
      "cells",
    );
    expect(
      tab.getSnapshot().cellList.map(({ source }) => source),
      "my cells should be back once more",
    ).toContain("mine");

    await file.loadOtherVersion();
    expect(tab.getSnapshot().viewKind, "it is broken again").toBe("text");
    onDisk.text = notebookTextOf([
      { type: "code", id: "load", source: "repaired" },
    ]);
    await file.loadOtherVersion();
    await settle();
    expect(
      tab.getSnapshot().cellList.map(({ source }) => source),
      "a version that is a notebook should show as cells",
    ).toEqual(["repaired"]);
  } finally {
    standIn.remove();
  }
});

/**
 * - A file that Folio cannot show as cells opens as text with its reason and
 *   is never written, and its Find is the one of the editor
 *
 * @example
 * Input: format 3, broken JSON, and a file that is not UTF-8
 * Output: logs text_views_checked with three reasons
 */
test("notebook tab shows other files as text", async () => {
  const caseList: readonly (readonly [string, boolean, object])[] = [
    [
      '{"nbformat": 3, "worksheets": []}',
      false,
      { kind: "old_format", format: 3 },
    ],
    ["{broken", false, { kind: "not_a_notebook" }],
    [notebookTextOf(SAMPLE_LIST), true, { kind: "not_utf8" }],
  ];
  for (const [text, isReadOnly, reason] of caseList) {
    const { tab, file, callList, standIn } = openTab(text, isReadOnly);
    const first = tab.getSnapshot();
    tab.openFind(true);
    await file.handOver();
    standIn.remove();
    logger.info("text_views_checked", { reason: first.textReason });
    expect(first.viewKind, "it should open as text").toBe("text");
    expect(first.textReason, "it should say why").toEqual(reason);
    expect(
      [file.getSnapshot().find.isOpen, tab.getSnapshot().find.isOpen],
      "the editor should have the find bar",
    ).toEqual([true, false]);
    expect(file.readText(), "the text should be whole").toBe(text);
    expect(callList, "nothing should be written").toEqual([]);
  }
});

/**
 * - A link of a cell opens as on a Markdown page: a web address outside, a
 *   file in a tab, a heading at its cell, and a script nowhere
 *
 * @example
 * Input: a web address, a file, "#Daily-Prices" as Jupyter writes it, and a javascript: link
 * Output: logs notebook_links_followed with the calls
 */
test("notebook tab follows the links of its cells", async () => {
  const { tab, callList, standIn } = openTab(notebookTextOf(SAMPLE_LIST));
  try {
    await tab.openLink("https://example.org/a");
    await tab.openLink("guide.md#top");
    await tab.openLink("javascript:alert(1)");
    tab.chooseCell("end");
    await tab.openLink("#Daily-Prices");
    logger.info("notebook_links_followed", { callList });
    expect(callList, "only the first two should leave the notebook").toEqual([
      { name: "open_address", text: "https://example.org/a" },
      { name: "resolve_link", text: "guide.md" },
      { name: "tab_opened", text: "guide.md" },
    ]);
    expect(tab.getSnapshot().chosenKey, "the heading should be chosen").toBe(
      "title",
    );
  } finally {
    standIn.remove();
  }
});

/**
 * - The tab keeps the place of an output box for its cell only, hands it back,
 *   and never writes it to the file; a click in a box leaves the focus where
 *   it is, and a click in a short output moves it to the cell
 *
 * @example
 * Input: noteBox for a cell and for a key that is no cell, then two clicks
 * Output: logs box_kept with the file text unchanged
 */
test("notebook tab keeps the place of an output box", () => {
  const text = notebookTextOf(SAMPLE_LIST);
  const { tab, file, standIn } = openTab(text);
  try {
    const state = { top: 400, isFollowing: false, isExpanded: true };
    tab.noteBox("load", state);
    tab.noteBox("nowhere", state);
    expect(tab.readBox("load"), "the cell should have its place").toEqual(
      state,
    );
    expect(
      tab.readBox("nowhere"),
      "a key that is no cell should be dropped",
    ).toBeUndefined();
    expect(file.readText(), "the file should not hold the place").toBe(text);
    expect(
      tab.readBox("end"),
      "a box never touched should start at its first line without following",
    ).toEqual({ top: 0, isFollowing: false, isExpanded: false });

    tab.noteCellClick("title", false, false, true);
    expect(
      tab.takeFocusRequest(),
      "a click in a box that scrolls should leave the focus in the frame",
    ).toBe(false);
    expect(
      tab.getSnapshot().chosenKey,
      "the click should choose the cell",
    ).toBe("title");
    tab.noteCellClick("load", false, false, false);
    expect(
      tab.takeFocusRequest(),
      "a click in a short output should move the focus to the cell",
    ).toBe(true);
    tab.escapeBox("load");
    expect(
      tab.takeFocusRequest(),
      "Escape in a box should move the focus to the cell",
    ).toBe(true);
    logger.info("box_kept", { isSame: file.readText() === text });
  } finally {
    standIn.remove();
  }
});
