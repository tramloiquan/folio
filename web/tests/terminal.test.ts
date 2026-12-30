//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "vitest";

import { CoreError } from "../src/bridge_client";
import { logger as rootLogger } from "../src/sysconf";
import { OutputFlow } from "../src/terminal/output_flow";
import {
  binaryToBytes,
  classifyKey,
  cleanPaste,
  controlByte,
  type KeyChord,
  splitKeyBytes,
} from "../src/terminal/terminal_keys";
import {
  endedWords,
  failureWords,
  lostWords,
  terminalTitle,
} from "../src/terminal/terminal_words";

const logger = rootLogger.bind({ src: "tests/terminal.test.ts" });

//////////////////////////////////////////////////////////////////////
// TERMINAL TESTS
//////////////////////////////////////////////////////////////////////

/** A key press with the given modifiers. */
function chord(key: string, modifiers: Partial<KeyChord> = {}): KeyChord {
  return {
    key,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...modifiers,
  };
}

/**
 * - Names the machine on the title, and says why a shell is gone
 *
 * @example
 * Input: a server name, no name, and each kind of end
 * Output: "Terminal: web-01", "Terminal: This computer", and one sentence each
 */
test("terminal words name the machine and the end", () => {
  logger.info("terminal_words", {
    title: terminalTitle("web-01"),
    ended: endedWords(0),
  });
  expect(terminalTitle("web-01"), "a server names its tab").toBe(
    "Terminal: web-01",
  );
  expect(terminalTitle(null), "this computer names its tab").toBe(
    "Terminal: This computer",
  );
  expect(endedWords(2), "an exit code is told").toBe(
    "The shell ended with exit code 2.",
  );
  expect(endedWords(null), "a signal has no code").toBe("The shell ended.");
  expect(lostWords("web-01"), "the lost server is named").toBe(
    "The connection to web-01 was lost.",
  );
  expect(
    failureWords(new CoreError({ kind: "not_connected" })),
    "a missing connection is told in plain words",
  ).toBe("The terminal could not start: Folio is not connected to the server.");
  expect(
    failureWords(new CoreError({ kind: "failed", reason: "no shell found." })),
    "the reason of the core is kept, with one full stop",
  ).toBe("The terminal could not start: no shell found.");
});

/**
 * - Removes the mark that ends a paste, also when two pieces form it
 *
 * @example
 * Input: "a\x1b[20\x1b[201~1~b" and a 8-bit mark
 * Output: "ab" and a text with no mark
 */
test("a paste loses every end mark", () => {
  const nested = cleanPaste("a\x1b[20\x1b[201~1~b");
  logger.info("paste_cleaned", { nested: JSON.stringify(nested) });
  expect(nested, "a mark formed by the cut is removed too").toBe("ab");
  expect(cleanPaste("x\x1b[201~y\x1b[201~z"), "each mark goes").toBe("xyz");
  expect(cleanPaste("x\u009b201~y"), "the 8-bit mark goes").toBe("xy");
  expect(
    cleanPaste("echo hi\nls -l\n"),
    "a text with no mark stays as it is",
  ).toBe("echo hi\nls -l\n");
  expect(cleanPaste("\x1b[200~x"), "the start mark is no harm").toBe(
    "\x1b[200~x",
  );
});

/**
 * - Cuts a long paste into pieces that the core takes, at character borders
 *
 * @example
 * Input: 1,000 characters of "é" cut at 64 bytes, and no bytes
 * Output: pieces of at most 64 bytes that decode and join to the same text
 */
test("key bytes are cut at character borders", () => {
  const text = "aé€😀".repeat(250);
  const bytes = new TextEncoder().encode(text);
  const pieceList = splitKeyBytes(bytes, 64);
  logger.info("bytes_cut", {
    byteCount: bytes.length,
    pieceCount: pieceList.length,
  });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const joined = pieceList.map((piece) => decoder.decode(piece)).join("");
  expect(
    pieceList.every((piece) => piece.length <= 64 && piece.length > 0),
    "no piece is empty or longer than the limit",
  ).toBe(true);
  expect(joined, "every piece is whole text and they join to the paste").toBe(
    text,
  );
  expect(splitKeyBytes(new Uint8Array(), 64), "no bytes give no piece").toEqual(
    [],
  );
  expect(
    splitKeyBytes(new Uint8Array(10), 64).length,
    "a short text is one piece",
  ).toBe(1);
});

/**
 * - Gives the control byte of a letter, and says what a chord means
 *
 * @example
 * Input: "b", "Z", "1", and Ctrl+Shift+C on Ubuntu and on macOS
 * Output: 2, 26, null, "copy", and "shell"
 */
test("control bytes and key chords", () => {
  expect(controlByte("b"), "Ctrl+B is the byte 2").toBe(2);
  expect(controlByte("Z"), "Ctrl+Z is the byte 26").toBe(26);
  expect(controlByte("1"), "a digit has no control byte").toBeNull();
  expect(controlByte("ab"), "two letters have none").toBeNull();
  const copy = chord("C", { ctrlKey: true, shiftKey: true });
  expect(classifyKey(copy, false), "Ctrl+Shift+C copies on Ubuntu").toBe(
    "copy",
  );
  expect(
    classifyKey(copy, true),
    "Ctrl+Shift+C goes to the shell on macOS",
  ).toBe("shell");
  expect(
    classifyKey(chord("c", { ctrlKey: true }), false),
    "Ctrl+C stops a program",
  ).toBe("shell");
  expect(
    classifyKey(chord("v", { metaKey: true }), true),
    "Cmd+V belongs to the Edit menu",
  ).toBe("system");
  expect(
    classifyKey(chord("Insert", { shiftKey: true }), false),
    "Shift+Insert pastes through the system",
  ).toBe("system");
  expect(
    classifyKey(chord("`", { ctrlKey: true }), false),
    "Ctrl+` is the Terminal command",
  ).toBe("system");
  expect(classifyKey(chord("a"), false), "a letter goes to the shell").toBe(
    "shell",
  );
  expect(
    Array.from(binaryToBytes("\x1b[M\xe0")),
    "a binary report becomes one byte per character",
  ).toEqual([27, 91, 77, 224]);
});

/**
 * - Confirms drawn output in batches, and at once when no message waits
 *
 * @example
 * Input: 20 messages that come before any is drawn, then a lone message
 * Output: confirmations of 8, 8, and 4, then 1
 */
test("output flow confirms in batches", () => {
  const flow = new OutputFlow();
  for (let count = 0; count < 20; count += 1) {
    flow.received();
  }
  const confirmedList: number[] = [];
  for (let count = 0; count < 20; count += 1) {
    const confirmed = flow.drawn();
    if (confirmed > 0) {
      confirmedList.push(confirmed);
    }
  }
  logger.info("output_confirmed", { confirmedList });
  expect(confirmedList, "a batch of 8, then the rest when none waits").toEqual([
    8, 8, 4,
  ]);
  flow.received();
  expect(flow.drawn(), "a lone message is confirmed at once").toBe(1);
});

/**
 * - Checks that no file of the module or the manifest brings in the clipboard
 *   addon, which would give a program in the shell a way to the clipboard
 *
 * @example
 * Input: the files of src/terminal and package.json
 * Output: none of them names the addon or its class
 */
test("the clipboard addon is never loaded", () => {
  const folder = join(import.meta.dirname, "..", "src", "terminal");
  const fileList = readdirSync(folder).filter((name) => /\.tsx?$/.test(name));
  const manifest = readFileSync(
    join(import.meta.dirname, "..", "package.json"),
    "utf-8",
  );
  const sourceList = fileList.map((name) =>
    readFileSync(join(folder, name), "utf-8"),
  );
  logger.info("clipboard_addon_scanned", { fileCount: fileList.length });
  expect(fileList.length, "the module has source files").toBeGreaterThan(5);
  expect(
    [manifest, ...sourceList].some((text) =>
      /addon-clipboard|ClipboardAddon/.test(text),
    ),
    "no file names the clipboard addon",
  ).toBe(false);
  expect(
    sourceList.some((text) => text.includes("registerOscHandler(")),
    "the clipboard escape sequence has its handler",
  ).toBe(true);
});
