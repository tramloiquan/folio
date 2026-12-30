//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  type CoreStandIn,
  CoreError,
  installCoreStandIn,
  type PdfMessage,
  type StandInHandlers,
} from "../src/bridge_client";
import type { ToFrame } from "../src/frame_link";
import { type FrameHandle, PdfTab } from "../src/pdf_tab";
import { loadPdf } from "../src/pdf_tab/pdf_load";
import {
  describeByteCount,
  describeLoadFailure,
  describeProgress,
  pickFileName,
  readPageNumber,
  showHiddenMarks,
} from "../src/pdf_tab/pdf_words";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/pdf_tab.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The size of the made file, which no PDF library reads in these tests. */
const FILE_BYTES = 2_500;

/** The size of one piece that the stand-in hands over. */
const PIECE_BYTES = 1_000;

/** The longest wait for a state of the tab, in milliseconds. */
const WAIT_MS = 5_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a test serves as a PDF: its bytes, and when its second piece may go. */
interface Served {
  readonly bytes: Uint8Array;
  readonly standIn: CoreStandIn;
  /** Lets the pieces that wait go on. */
  readonly release: () => void;
}

/** A tab with the lists of what it told its workspace and what its frame got. */
interface Fixture {
  readonly tab: PdfTab;
  readonly statusList: string[];
  readonly tabKeyList: string[];
  readonly sentList: ToFrame<"pdf">[];
  readonly frame: FrameHandle;
}

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/** Bytes that differ from place to place, so a wrong order shows. */
function madeBytes(): Uint8Array {
  return Uint8Array.from({ length: FILE_BYTES }, (_, index) => index % 251);
}

/**
 * - Installs a core that serves one file piece by piece
 *
 * @param extra - more handlers of the test
 * @param isHeld - whether the second piece waits for `release`
 * @param announced - the size the stream announces, the true size by default
 * @returns what the test needs to look at and to release
 * @example
 * Input: serve({}, false)
 * Output: a core whose load_pdf announces 2,500 bytes in three pieces
 */
function serve(
  extra: StandInHandlers = {},
  isHeld = false,
  announced: number = FILE_BYTES,
): Served {
  const bytes = madeBytes();
  let offset = 0;
  let pieceCount = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder: { standIn: CoreStandIn | null } = { standIn: null };
  const standIn = installCoreStandIn({
    load_pdf: () => {
      // The core may say `started` before the call has answered; a timer is later still
      setTimeout(() => {
        const message: PdfMessage = {
          kind: "started",
          pdf_number: 7,
          byte_count: announced,
        };
        holder.standIn?.send("load_pdf", message);
      }, 5);
    },
    read_pdf_chunk: async () => {
      pieceCount += 1;
      if (isHeld && pieceCount === 2) {
        await gate;
      }
      const piece = bytes.slice(offset, offset + PIECE_BYTES);
      offset += piece.length;
      return {
        answer: {
          read_byte_count: offset,
          is_whole: piece.length === 0,
        },
        payload: piece,
      };
    },
    ...extra,
  });
  holder.standIn = standIn;
  return { bytes, standIn, release };
}

/** A tab of `docs/a.pdf` with a frame that keeps what it was sent. */
function makeFixture(): Fixture {
  const statusList: string[] = [];
  const tabKeyList: string[] = [];
  const sentList: ToFrame<"pdf">[] = [];
  const frame: FrameHandle = {
    send: (message) => sentList.push(message),
    focus: () => undefined,
  };
  const tab = new PdfTab({
    folderNumber: 1,
    path: "docs/a.pdf",
    onStatus: (message) => statusList.push(message),
    onTabKey: (key) => tabKeyList.push(key),
  });
  return { tab, statusList, tabKeyList, sentList, frame };
}

/** Waits until the load of the tab has this status. */
async function waitForLoad(tab: PdfTab, status: string): Promise<void> {
  await expect
    .poll(() => tab.getSnapshot().load.status, {
      timeout: WAIT_MS,
      message: `the load should reach ${status}`,
    })
    .toBe(status);
}

/** The messages of one kind that the frame got. */
function sentOf<K extends ToFrame<"pdf">["kind"]>(
  fixture: Fixture,
  kind: K,
): Extract<ToFrame<"pdf">, { kind: K }>[] {
  return fixture.sentList.filter(
    (message): message is Extract<ToFrame<"pdf">, { kind: K }> =>
      message.kind === kind,
  );
}

/** Makes the tab show a file of 24 pages at the top, as the frame reports it. */
async function openFile(fixture: Fixture): Promise<void> {
  const { tab, frame } = fixture;
  tab.attachFrame(frame);
  tab.start();
  await waitForLoad(tab, "opening");
  tab.hearFrame({ kind: "opened", pageCount: 24 });
  tab.hearFrame({
    kind: "view_changed",
    pageNumber: 1,
    zoomPercent: 147,
    isFitWidth: true,
  });
}

//////////////////////////////////////////////////////////////////////
// PDF TAB TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads what the operator types in the page field, and writes the sizes
 *
 * @example
 * Input: readPageNumber(" 12 ", 24), describeProgress(12_345_678, 40_100_000)
 * Output: 12 and "12.3 MB of 40.1 MB"
 */
test("the words read a page number and write a size", () => {
  expect(readPageNumber(" 12 ", 24), "a number with spaces").toBe(12);
  for (const text of ["", "0", "25", "-1", "1.5", "abc", "1e1", "９"]) {
    expect(readPageNumber(text, 24), `"${text}" is no page`).toBeNull();
  }
  expect(describeByteCount(999), "bytes").toBe("999 bytes");
  expect(describeByteCount(12_345_678), "megabytes").toBe("12.3 MB");
  expect(describeProgress(12_345_678, 40_100_000), "progress").toBe(
    "12.3 MB of 40.1 MB",
  );
  expect(pickFileName("docs/a.pdf"), "the name").toBe("a.pdf");
  expect(
    describeLoadFailure(new CoreError({ kind: "not_found" })),
    "a refusal in words",
  ).toBe("Folio could not load this file: not found.");
  expect(
    describeLoadFailure(
      new CoreError({ kind: "failed", reason: "gone\u202Egnp.exe" }),
    ),
    "a direction mark of a reason shows as its code",
  ).toBe("Folio could not load this file: gone⟨U+202E⟩gnp.exe.");
  expect(showHiddenMarks("a\u0007b"), "a control character").toBe("a⟨U+0007⟩b");
});

/**
 * - Pulls a file of 2,500 bytes in pieces of 1,000
 *
 * @example
 * Input: loadPdf of a file that the core hands over in three pieces
 * Output: the same 2,500 bytes, progress up to 2,500, and no stream left open
 */
test("a load pulls the pieces into one file and closes its stream", async () => {
  const served = serve();
  try {
    const progressList: number[] = [];
    const bytes = await loadPdf({
      folderNumber: 1,
      path: "docs/a.pdf",
      onProgress: (readByteCount) => progressList.push(readByteCount),
      signal: new AbortController().signal,
    });
    logger.info("pdf_loaded", { progressList });
    expect(new Uint8Array(bytes), "the bytes arrive in order").toEqual(
      served.bytes,
    );
    expect(progressList.at(-1), "the progress ends at the size").toBe(
      FILE_BYTES,
    );
    expect(
      progressList.every(
        (count, index) =>
          index === 0 || count >= (progressList[index - 1] ?? 0),
      ),
      "the progress never goes back",
    ).toBe(true);
    expect(
      served.standIn.countStreams("load_pdf"),
      "the stream is closed at the end",
    ).toBe(0);
  } finally {
    served.standIn.remove();
  }
});

/**
 * - Stops a load while a piece is on its way
 *
 * @example
 * Input: cancel() while the second piece waits
 * Output: the load says cancelled, the stream is closed, and no file is kept
 */
test("cancel closes the stream and keeps no file", async () => {
  const served = serve({}, true);
  const fixture = makeFixture();
  try {
    fixture.tab.attachFrame(fixture.frame);
    fixture.tab.start();
    await expect
      .poll(
        () => {
          const { load } = fixture.tab.getSnapshot();
          return load.status === "loading" ? load.readByteCount : -1;
        },
        { timeout: WAIT_MS, message: "the first piece should arrive" },
      )
      .toBe(PIECE_BYTES);
    fixture.tab.cancel();
    expect(fixture.tab.getSnapshot().load.status, "the state at once").toBe(
      "cancelled",
    );
    expect(
      served.standIn.countStreams("load_pdf"),
      "the stream is closed before the piece comes",
    ).toBe(0);
    served.release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.tab.getSnapshot().load.status, "it stays cancelled").toBe(
      "cancelled",
    );
    expect(sentOf(fixture, "show_pdf"), "nothing goes to the frame").toEqual(
      [],
    );
  } finally {
    served.standIn.remove();
  }
});

/**
 * - Gives the file to a frame, takes its answer, and hands the old place to a new frame
 *
 * @example
 * Input: a file of 24 pages shown at page 5 and 200%, then a second frame
 * Output: show_pdf with the same bytes, then set_zoom 200 and go_to_page 5 after opened
 */
test("a new frame gets the file and the place the operator had", async () => {
  const served = serve();
  const fixture = makeFixture();
  try {
    await openFile(fixture);
    const [first] = sentOf(fixture, "show_pdf");
    expect(
      new Uint8Array(first?.bytes ?? new ArrayBuffer(0)),
      "the file",
    ).toEqual(served.bytes);
    expect(fixture.tab.getSnapshot().load.status, "the file shows").toBe(
      "ready",
    );
    expect(fixture.tab.getSnapshot().pageCount, "the pages").toBe(24);
    fixture.tab.retry();
    expect(
      sentOf(fixture, "show_pdf").length,
      "a retry of a file that shows loads nothing again",
    ).toBe(1);
    expect(served.standIn.countStreams("load_pdf"), "and opens no stream").toBe(
      0,
    );
    fixture.tab.hearFrame({
      kind: "view_changed",
      pageNumber: 5,
      zoomPercent: 200,
      isFitWidth: false,
    });
    const secondList: ToFrame<"pdf">[] = [];
    fixture.tab.attachFrame({
      send: (message) => secondList.push(message),
      focus: () => undefined,
    });
    expect(
      secondList.map((message) => message.kind),
      "the file comes first",
    ).toEqual(["show_pdf"]);
    fixture.tab.hearFrame({ kind: "opened", pageCount: 24 });
    expect(
      secondList.slice(1),
      "the zoom and the page come back after opened",
    ).toEqual([
      { kind: "set_zoom", zoomPercent: 200 },
      { kind: "go_to_page", pageNumber: 5 },
    ]);
  } finally {
    served.standIn.remove();
  }
});

/**
 * - Sends the commands of the toolbar and the menu to the frame
 *
 * @example
 * Input: goToPage(99), zoomIn(), zoomOut(), fitWidth() in a file of 24 pages
 * Output: go_to_page 24, then the three change_zoom messages
 */
test("page and zoom commands reach the frame, and a page is held to the file", async () => {
  const served = serve();
  const fixture = makeFixture();
  try {
    fixture.tab.zoomIn();
    fixture.tab.openFind();
    expect(
      fixture.tab.getSnapshot().find.isOpen,
      "no find bar before the file shows",
    ).toBe(false);
    await openFile(fixture);
    const { tab } = fixture;
    tab.goToPage(99);
    tab.goToPage(0);
    tab.zoomIn();
    tab.zoomOut();
    tab.fitWidth();
    expect(sentOf(fixture, "go_to_page"), "a page is held").toEqual([
      { kind: "go_to_page", pageNumber: 24 },
      { kind: "go_to_page", pageNumber: 1 },
    ]);
    expect(
      sentOf(fixture, "change_zoom").map((message) => message.change),
      "the three steps",
    ).toEqual(["in", "out", "fit_width"]);
    tab.hearFrame({
      kind: "view_changed",
      pageNumber: 3,
      zoomPercent: 120,
      isFitWidth: false,
    });
    expect(tab.getSnapshot(), "the toolbar follows the frame").toMatchObject({
      pageNumber: 3,
      zoomPercent: 120,
      isFitWidth: false,
    });
    const before = tab.getSnapshot();
    tab.focusPageField();
    expect(
      tab.getSnapshot().pageFocusRequest,
      "the field is asked for the focus",
    ).toBe(before.pageFocusRequest + 1);
  } finally {
    served.standIn.remove();
  }
});

/**
 * - Walks the find bar: it starts the reading, counts, steps, and closes
 *
 * @example
 * Input: openFind(), changeFind("folio"), a result of 3 matches, closeFind()
 * Output: find_text next with an empty query, then "folio", and the bar says 1 of 3
 */
test("find asks the frame to read, shows its count, and clears on close", async () => {
  const served = serve();
  const fixture = makeFixture();
  try {
    await openFile(fixture);
    const { tab } = fixture;
    tab.openFind();
    expect(tab.getSnapshot().find.isOpen, "the bar opens").toBe(true);
    tab.changeFind("folio");
    tab.hearFrame({
      kind: "find_result",
      count: 0,
      index: 0,
      progress: "reading",
    });
    expect(tab.getSnapshot().find.count, "nothing is said while it reads").toBe(
      null,
    );
    tab.hearFrame({
      kind: "find_result",
      count: 3,
      index: 1,
      progress: "done",
    });
    expect(tab.getSnapshot().find.count, "the count").toEqual({
      total: 3,
      index: 1,
      isCut: false,
    });
    tab.findNext();
    tab.findPrevious();
    tab.hearFrame({
      kind: "find_result",
      count: 10_000,
      index: 2,
      progress: "done",
    });
    expect(tab.getSnapshot().find.count?.isCut, "the cut count").toBe(true);
    tab.hearFrame({
      kind: "find_result",
      count: 0,
      index: 0,
      progress: "done",
    });
    expect(tab.getSnapshot().find.count?.total, "no match").toBe(0);
    tab.closeFind();
    expect(
      sentOf(fixture, "find_text").map(
        (message) => `${message.direction}:${message.query}`,
      ),
      "what the frame was asked",
    ).toEqual([
      "next:",
      "next:folio",
      "next:folio",
      "previous:folio",
      "clear:",
    ]);
    expect(tab.getSnapshot().find.isOpen, "the bar is closed").toBe(false);
  } finally {
    served.standIn.remove();
  }
});

/**
 * - Says that a scan has no text, and tells a partial copy
 *
 * @example
 * Input: a find result of no_text, then copied with isWhole false
 * Output: the sentence "This PDF has no text to find", and an amber notice
 */
test("a scan says it has no text, and a partial copy asks to copy again", async () => {
  const served = serve();
  const fixture = makeFixture();
  try {
    await openFile(fixture);
    const { tab } = fixture;
    tab.hearFrame({
      kind: "find_result",
      count: 0,
      index: 0,
      progress: "no_text",
    });
    expect(
      tab.getSnapshot().find.message,
      "ignored while the bar is closed",
    ).toBe(null);
    tab.openFind();
    tab.hearFrame({
      kind: "find_result",
      count: 0,
      index: 0,
      progress: "no_text",
    });
    expect(tab.getSnapshot().find.message, "the sentence").toBe(
      "This PDF has no text to find",
    );
    tab.hearFrame({ kind: "copied", isWhole: true });
    expect(fixture.statusList, "a whole copy says so").toEqual(["Copied"]);
    tab.hearFrame({ kind: "copied", isWhole: false });
    expect(tab.getSnapshot().notice?.tone, "a partial copy is amber").toBe(
      "amber",
    );
    expect(
      tab.getSnapshot().notice?.message,
      "it asks to copy again",
    ).toContain("Copy again");
    tab.hearFrame({
      kind: "failed",
      message: "The PDF could not be shown: x\u202Ey",
    });
    expect(tab.getSnapshot().notice, "a failure of the frame is red").toEqual({
      tone: "red",
      message: "The PDF could not be shown: x⟨U+202E⟩y",
    });
    tab.hearFrame({ kind: "tab_key", key: "next_tab" });
    expect(fixture.tabKeyList, "the step through the tabs goes on").toEqual([
      "next_tab",
    ]);
  } finally {
    served.standIn.remove();
  }
});

/**
 * - Turns the three problem cases, and a failed load, into their states
 *
 * @example
 * Input: not_opened locked, a core that says not_a_pdf, and one that says not_found
 * Output: locked, damaged, and failed with a sentence
 */
test("a locked file, a damaged file, and a failed load each get a state", async () => {
  const locked = serve();
  const lockedFixture = makeFixture();
  try {
    await openFile(lockedFixture);
    lockedFixture.tab.hearFrame({ kind: "not_opened", problem: "locked" });
    expect(lockedFixture.tab.getSnapshot().load.status, "locked").toBe(
      "locked",
    );
    lockedFixture.tab.hearFrame({ kind: "not_opened", problem: "damaged" });
    expect(lockedFixture.tab.getSnapshot().load.status, "damaged").toBe(
      "damaged",
    );
  } finally {
    locked.standIn.remove();
  }
  for (const [kind, expected] of [
    ["not_a_pdf", "damaged"],
    ["not_found", "failed"],
  ] as const) {
    const served = serve({
      load_pdf: () => {
        throw new CoreError({ kind });
      },
    });
    const fixture = makeFixture();
    try {
      fixture.tab.start();
      await waitForLoad(fixture.tab, expected);
      const { load } = fixture.tab.getSnapshot();
      expect(
        load.status === "failed" ? load.message : "",
        `${kind} in words`,
      ).toBe(
        kind === "not_found"
          ? "Folio could not load this file: not found."
          : "",
      );
    } finally {
      served.standIn.remove();
    }
  }
});

/**
 * - Refuses a file that announces more than the frame takes, and one that grows
 *
 * @example
 * Input: a stream that announces 300 MiB, and pieces that pass the announced size
 * Output: a failed load that says the file is too large, and one that says it changed
 */
test("a file over the limit, or one that grows while it loads, is not shown", async () => {
  const large = serve({}, false, 300 * 1024 * 1024);
  const largeFixture = makeFixture();
  try {
    largeFixture.tab.start();
    await waitForLoad(largeFixture.tab, "failed");
    const { load } = largeFixture.tab.getSnapshot();
    expect(load.status === "failed" ? load.message : "", "the limit").toContain(
      "larger than 256 MiB",
    );
  } finally {
    large.standIn.remove();
  }
  const growing = serve({}, false, 1_500);
  const growingFixture = makeFixture();
  try {
    growingFixture.tab.start();
    await waitForLoad(growingFixture.tab, "failed");
    const { load } = growingFixture.tab.getSnapshot();
    expect(
      load.status === "failed" ? load.message : "",
      "the file grew",
    ).toContain("changed while read");
    growingFixture.tab.retry();
    expect(
      growingFixture.tab.getSnapshot().load.status,
      "a retry loads again",
    ).toBe("loading");
  } finally {
    growing.standIn.remove();
  }
});

/**
 * - Opens the file itself in the browser through the core, and says why when it cannot
 *
 * @example
 * Input: openInBrowser() with a core that answers, then one that refuses
 * Output: open_pdf_in_browser with the folder number and path, and "Opened in browser"; then a red notice
 */
test("open in browser asks the core for the file, and a refusal becomes a notice", async () => {
  const argsList: unknown[] = [];
  let isRefusing = false;
  const served = serve({
    open_pdf_in_browser: (args) => {
      argsList.push(args);
      if (isRefusing) {
        throw new CoreError({ kind: "not_a_pdf" });
      }
      return { answer: null, payload: null };
    },
  });
  const fixture = makeFixture();
  try {
    await fixture.tab.openInBrowser();
    expect(argsList, "the core gets the file, not bytes").toEqual([
      { folder_number: 1, path: "docs/a.pdf" },
    ]);
    expect(fixture.statusList, "the status bar says it").toEqual([
      "Opened in browser",
    ]);
    isRefusing = true;
    await fixture.tab.openInBrowser();
    expect(fixture.tab.getSnapshot().notice?.tone, "a refusal is red").toBe(
      "red",
    );
    expect(
      fixture.tab.getSnapshot().notice?.message,
      "the reason is in words",
    ).toContain("not a pdf");
  } finally {
    served.standIn.remove();
  }
});
