//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  type CoreStandIn,
  type FoundFileList,
  installCoreStandIn,
  type SearchMessage,
} from "../src/bridge_client";
import { QuickOpenSession, SearchSession } from "../src/search_panel";
import {
  addFound,
  type ResultFile,
  totalOf,
} from "../src/search_panel/search_results";
import {
  countWords,
  failureWords,
  missingWords,
} from "../src/search_panel/search_words";
import { markText, viewLine } from "../src/search_panel/text_marks";
import { logger as rootLogger } from "../src/sysconf";
import { ManualClock } from "./manual_clock";

const logger = rootLogger.bind({ src: "tests/search_panel.test.ts" });

//////////////////////////////////////////////////////////////////////
// SEARCH PANEL TESTS
//////////////////////////////////////////////////////////////////////

/** A `found` message of a made-up file. */
function found(
  path: string,
  lineNumber: number,
  lineText: string,
  start = 0,
  end = 0,
): Extract<SearchMessage, { kind: "found" }> {
  return {
    kind: "found",
    path,
    line_number: lineNumber,
    line_text: lineText,
    range_list: end > start ? [{ start, end }] : [],
    is_cut_before: false,
    is_cut_after: false,
  };
}

/** Waits until the session has opened the stream of its search. */
async function streamOpened(standIn: CoreStandIn, count = 1): Promise<void> {
  await expect
    .poll(() => standIn.countStreams("search_text"), {
      message: "the search stream should be open",
    })
    .toBe(count);
}

/** A promise that a test settles by hand, and its two ends. */
function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A file list answer of made-up paths. */
function fileAnswer(pathList: readonly string[]): FoundFileList {
  return {
    file_list: pathList.map((path) => ({ path, range: { start: 0, end: 1 } })),
    is_list_cut: false,
  };
}

/**
 * - Cuts a line at its ranges, draws hidden characters as codes, and drops the leading space
 *
 * @example
 * Input: markText("find the cat", [{ start: 9, end: 12 }]), and a line with a direction mark
 * Output: logs the parts: match "cat", code "⟨U+202E⟩", and a line that starts at "let"
 */
test("text marks cut a line at its matches and show hidden characters", () => {
  const parts = markText("find the cat", [{ start: 9, end: 12 }]);
  const clean = markText("abcdef", [
    { start: 4, end: 99 },
    { start: -3, end: 2 },
    { start: 1, end: 3 },
    { start: 5, end: 5 },
  ]);
  const hidden = markText("a\u202Etxt", []);
  const view = viewLine({
    lineNumber: 1,
    lineText: "    let a = 1;",
    rangeList: [{ start: 8, end: 9 }],
    isCutBefore: true,
    isCutAfter: false,
  });
  logger.info("marks", { parts, clean, hidden, view });
  expect(
    parts.map((part) => part.isMatch),
    "only the last part matches",
  ).toEqual([false, true]);
  expect(
    clean.map((part) => [part.text, part.isMatch]),
    "ranges are cut, sorted, and joined",
  ).toEqual([
    ["abc", true],
    ["d", false],
    ["ef", true],
  ]);
  expect(
    hidden.map((part) => part.isCode),
    "the direction mark is a code",
  ).toEqual([false, true, false]);
  expect(hidden[1]?.text, "the code names the character").toBe("⟨U+202E⟩");
  expect(
    view.segmentList.map((part) => part.text).join(""),
    "the leading space is gone",
  ).toBe("let a = 1;");
  expect(
    view.segmentList.find((part) => part.isMatch)?.text,
    "the range moved with the text",
  ).toBe("a");
  expect(view.isCutBefore, "the cut sign stays").toBe(true);
});

/**
 * - Groups lines by file, counts each place, and says the counts in words
 *
 * @example
 * Input: three lines of two files, one with two places
 * Output: logs "4 matches in 2 files"
 */
test("search results group lines by file and count matches", () => {
  let fileList: ResultFile[] = [];
  const twoPlaces = found("a.md", 3, "cat cat");
  fileList = addFound(fileList, {
    ...twoPlaces,
    range_list: [
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ],
  });
  fileList = addFound(fileList, found("a.md", 9, "no range"));
  fileList = addFound(fileList, found("b/c.md", 1, "cat", 0, 3));
  const totals = totalOf(fileList);
  const words = countWords(totals, false);
  logger.info("results", { totals, words });
  expect(
    fileList.map((file) => file.lineList.length),
    "two groups, in the order of the core",
  ).toEqual([2, 1]);
  expect(totals, "a line with no range counts as one").toEqual({
    matchCount: 4,
    fileCount: 2,
  });
  expect(words, "the words give both counts").toBe("4 matches in 2 files");
  expect(
    countWords({ matchCount: 1, fileCount: 1 }, true),
    "a cut list says so",
  ).toBe("1 match in 1 file, and more that are not shown");
  expect(
    countWords({ matchCount: 0, fileCount: 0 }, false),
    "no match is said",
  ).toBe("No matches");
});

/**
 * - Reads the last line of a regular expression error, and says why a search failed
 *
 * @example
 * Input: the multi-line error of the regex crate, and a lost connection
 * Output: logs "Unclosed group" and the connection sentence
 */
test("search words say what is missing and why a search failed", () => {
  const missing = missingWords(
    "regex parse error:\n    (ab\n    ^\nerror: unclosed group",
  );
  const long = missingWords("x".repeat(500));
  const failure = failureWords({ kind: "connection_lost" });
  logger.info("words", { missing, long: long.length, failure });
  expect(missing, "the error line is the answer").toBe("Unclosed group");
  expect(long.length, "a server cannot fill the line").toBeLessThan(130);
  expect(missingWords(""), "an empty reason has a sentence").toBe(
    "The pattern is not finished",
  );
  expect(failure, "the lost connection has its words").toBe(
    "The connection to the server was lost",
  );
});

/**
 * - Waits 0.3 seconds after the last letter, then fills the results from the stream
 *
 * @example
 * Input: setPattern("cat"), advance 299 ms, advance 1 ms, then started, found, done
 * Output: logs the arguments of the stream and "1 file with 1 match"
 */
test("search starts 0.3 seconds after the last key and streams results", async () => {
  const clock = new ManualClock();
  const standIn = installCoreStandIn({});
  const session = new SearchSession(1, null, clock);
  try {
    session.setPattern("c");
    session.setPattern("cat");
    clock.advance(299);
    expect(
      standIn.countStreams("search_text"),
      "no stream before the wait ends",
    ).toBe(0);
    expect(session.getSnapshot().status, "the panel waits").toBe("waiting");
    clock.advance(1);
    await streamOpened(standIn);
    expect(
      standIn.streamArgs("search_text")[0],
      "the arguments are the typed ones",
    ).toEqual({
      folder_number: 1,
      pattern: "cat",
      is_case_sensitive: false,
      is_regex: false,
    });
    standIn.send("search_text", {
      kind: "started",
      uses_extended_patterns: true,
    });
    standIn.send("search_text", found("a.md", 3, "the cat sat", 4, 7));
    standIn.send("search_text", { kind: "done", is_cut: false });
    const snapshot = session.getSnapshot();
    logger.info("search", { status: snapshot.status, totals: snapshot.totals });
    expect(snapshot.status, "the search is done").toBe("done");
    expect(snapshot.totals, "one match in one file").toEqual({
      matchCount: 1,
      fileCount: 1,
    });
    expect(snapshot.isSimpler, "the simpler pattern is noted").toBe(true);
    await expect
      .poll(() => standIn.countStreams("search_text"), {
        message: "the stream closes when the search ends",
      })
      .toBe(0);
  } finally {
    session.dispose();
    standIn.remove();
  }
});

/**
 * - Stops the running search at a new letter, and keeps its results until the next one starts
 *
 * @example
 * Input: a search with one result, then setPattern("cats")
 * Output: logs that the stream closed and the result stayed; the next "started" clears it
 */
test("a new letter stops the search and the old results stay until the next one starts", async () => {
  const clock = new ManualClock();
  const standIn = installCoreStandIn({});
  const session = new SearchSession(1, "web-01", clock);
  try {
    session.setPattern("cat");
    clock.advance(300);
    await streamOpened(standIn);
    standIn.send("search_text", {
      kind: "started",
      uses_extended_patterns: false,
    });
    standIn.send("search_text", found("a.md", 3, "cat", 0, 3));
    session.setPattern("cats");
    await expect
      .poll(() => standIn.countStreams("search_text"), {
        message: "the old stream should close",
      })
      .toBe(0);
    standIn.send("search_text", found("b.md", 1, "late", 0, 1));
    expect(
      session.getSnapshot().totals.matchCount,
      "the old result stays and nothing late joins it",
    ).toBe(1);
    clock.advance(300);
    await streamOpened(standIn);
    standIn.send("search_text", {
      kind: "started",
      uses_extended_patterns: false,
    });
    logger.info("restart", { totals: session.getSnapshot().totals });
    expect(
      session.getSnapshot().totals.matchCount,
      "the new search starts from nothing",
    ).toBe(0);
    session.setPattern("");
    expect(
      session.getSnapshot().status,
      "no pattern leaves nothing to show",
    ).toBe("idle");
    expect(session.getSnapshot().fileList, "the results are cleared").toEqual(
      [],
    );
  } finally {
    session.dispose();
    standIn.remove();
  }
});

/**
 * - Keeps the last results for an unfinished pattern, and says what is missing
 *
 * @example
 * Input: a done search, then a bad_pattern message
 * Output: logs the status "unfinished", the missing text, and the same result
 */
test("an unfinished pattern keeps the last results and says what is missing", async () => {
  const clock = new ManualClock();
  const standIn = installCoreStandIn({});
  const session = new SearchSession(1, null, clock);
  try {
    session.setPattern("ab");
    clock.advance(300);
    await streamOpened(standIn);
    standIn.send("search_text", {
      kind: "started",
      uses_extended_patterns: false,
    });
    standIn.send("search_text", found("a.md", 1, "ab", 0, 2));
    standIn.send("search_text", { kind: "done", is_cut: false });
    await streamOpened(standIn, 0);
    session.setRegex(true);
    session.setPattern("(ab");
    clock.advance(300);
    await streamOpened(standIn);
    const regexArg = standIn.streamArgs("search_text")[0]?.is_regex;
    standIn.send("search_text", {
      kind: "bad_pattern",
      reason: "error: unclosed group",
    });
    const snapshot = session.getSnapshot();
    logger.info("unfinished", {
      status: snapshot.status,
      missing: snapshot.missingText,
    });
    expect(snapshot.status, "the pattern is unfinished").toBe("unfinished");
    expect(snapshot.missingText, "the missing part is named").toBe(
      "Unclosed group",
    );
    expect(snapshot.totals.matchCount, "the last results stay").toBe(1);
    expect(regexArg, "the switch reached the core").toBe(true);
  } finally {
    session.dispose();
    standIn.remove();
  }
});

/**
 * - Ends a remote search at Stop, and keeps what it found
 *
 * @example
 * Input: a started search with one result, then stop()
 * Output: logs the status "stopped" and a closed stream
 */
test("stop ends the search of a server and keeps what it found", async () => {
  const clock = new ManualClock();
  const standIn = installCoreStandIn({});
  const session = new SearchSession(1, "web-01", clock);
  try {
    session.setPattern("cat");
    session.searchNow();
    await streamOpened(standIn);
    standIn.send("search_text", {
      kind: "started",
      uses_extended_patterns: false,
    });
    standIn.send("search_text", found("a.md", 3, "cat", 0, 3));
    session.stop();
    await expect
      .poll(() => standIn.countStreams("search_text"), {
        message: "the stream should close",
      })
      .toBe(0);
    standIn.send("search_text", { kind: "done", is_cut: false });
    logger.info("stopped", { status: session.getSnapshot().status });
    expect(session.getSnapshot().status, "the search is stopped").toBe(
      "stopped",
    );
    expect(
      session.getSnapshot().totals.matchCount,
      "the found line stays",
    ).toBe(1);
  } finally {
    session.dispose();
    standIn.remove();
  }
});

/**
 * - Lists the files opened last, asks at each letter, and drops an answer that comes late
 *
 * @example
 * Input: open(["a.md"]), setText("t"), setText("tr"), and the answer of "tr" first
 * Output: logs the rows of "tr", which the late answer of "t" does not replace
 */
test("quick open lists the files opened last and drops a late answer", async () => {
  const slow = deferred<FoundFileList>();
  const askedList: string[] = [];
  const standIn = installCoreStandIn({
    prepare_quick_open: () => ({ answer: null, payload: null }),
    find_files: async (args) => {
      askedList.push(args.text);
      const answer =
        args.text === "t" ? await slow.promise : fileAnswer(["tree.ts"]);
      return { answer, payload: null };
    },
  });
  const session = new QuickOpenSession(1);
  try {
    session.open(["a.md", "b.md"]);
    expect(
      session.getSnapshot().rowList.map((row) => row.path),
      "the files opened last",
    ).toEqual(["a.md", "b.md"]);
    session.setText("t");
    session.setText("tr");
    await expect
      .poll(() => session.getSnapshot().rowList[0]?.path, {
        message: "the answer of the last text",
      })
      .toBe("tree.ts");
    slow.resolve(fileAnswer(["late.ts"]));
    await expect
      .poll(() => askedList.length, { message: "both letters were asked" })
      .toBeGreaterThanOrEqual(2);
    logger.info("quick_open", { rows: session.getSnapshot().rowList });
    expect(
      session.getSnapshot().rowList.map((row) => row.path),
      "the late answer changes nothing",
    ).toEqual(["tree.ts"]);
    session.setText("");
    expect(
      session.getSnapshot().rowList.length,
      "an empty text lists the files opened last again",
    ).toBe(2);
    session.moveSelection(5);
    expect(
      session.getSnapshot().selectedIndex,
      "the chosen row does not go past the last",
    ).toBe(1);
    session.moveSelection(-5);
    expect(
      session.getSnapshot().selectedIndex,
      "the chosen row does not go before the first",
    ).toBe(0);
  } finally {
    session.close();
    standIn.remove();
  }
});
