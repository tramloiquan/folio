//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { ESLint } from "eslint";
import { expect, test } from "vitest";

import {
  CoreError,
  CoreManager,
  decodeBase64,
  decodeText,
  installCoreStandIn,
  type LoginMessage,
  MAX_FONT_SIZE,
  MAX_KEY_BYTE_COUNT,
  MAX_UNCONFIRMED_OUTPUT_COUNT,
  MIN_FONT_SIZE,
  type Notice,
  type PdfMessage,
  type TerminalMessage,
} from "../src/bridge_client";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/bridge_client.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** A byte order mark, a line, and a character of two code units. */
const FILE_TEXT = "\uFEFF# Tiếng Việt 🙂\n";

/** Code that reaches the core, each in a way the lint rule has to catch. */
const FORBIDDEN_CODE_LIST = [
  'import { invoke } from "@tauri-apps/api/core";\nexport const call = invoke;',
  'export { invoke } from "@tauri-apps/api/core";',
  'export const api = import("@tauri-apps/api/core");',
  "export const load = (name: string): Promise<unknown> => import(name);",
  'import { decodePacket } from "../bridge_client/packet";\nexport const d = decodePacket;',
  'export const internals: unknown = Reflect.get(window, "__TAURI_INTERNALS__");',
  "export const secret: unknown = (window as { __FOLIO_SECRET__?: string }).__FOLIO_SECRET__;",
  'export const answer = fetch("ipc://localhost/load_window");',
];

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a promise that a test lets through when it chooses
 *
 * @returns the promise, and the function that resolves it
 * @example
 * Input: holdBack(), then release()
 * Output: the promise resolves
 */
function holdBack(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

//////////////////////////////////////////////////////////////////////
// BRIDGE CLIENT TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A text goes out and comes back byte for byte, and the secret leaves the window
 *
 * @example
 * Input: save_file then open_file of a text with a byte order mark
 * Output: core_text_round_trip { character_count: 17 }
 */
test("a request carries its payload and takes the secret from the window", async () => {
  let savedText = "";
  const standIn = installCoreStandIn({
    save_file: (_args, text) => {
      savedText = text;
      return { answer: { kind: "saved" }, payload: null };
    },
    open_file: () => ({
      answer: { load_number: 1, is_read_only: false },
      payload: savedText,
    }),
    read_image: () => ({
      answer: { media_type: "image/png" },
      payload: new Uint8Array([1, 2, 3]),
    }),
  });
  const entry = { folder_number: 1, path: "a.md" };
  const saved = await coreManager.request(
    "save_file",
    { ...entry, load_number: 1, edit_number: 1 },
    FILE_TEXT,
  );
  const opened = await coreManager.request("open_file", entry);
  const image = await coreManager.request("read_image", {
    ...entry,
    link: "a.png",
  });
  logger.info("core_text_round_trip", {
    character_count: opened.payload.length,
  });
  expect(saved.answer, "the save should answer").toEqual({ kind: "saved" });
  expect(opened.payload, "the text should come back unchanged").toBe(FILE_TEXT);
  expect([...image.payload], "the bytes should come back").toEqual([1, 2, 3]);
  expect(
    "__FOLIO_SECRET__" in window,
    "the client should delete the secret",
  ).toBe(false);
  standIn.remove();
});

/**
 * - A named error arrives as a CoreError, and a plain text as a bug
 *
 * @example
 * Input: list_folder that fails with not_found, then with a plain text
 * Output: core_errors { kind: "not_found" }
 */
test("a failed call becomes a named error", async () => {
  const standIn = installCoreStandIn({
    list_folder: (args) => {
      if (args.path === "gone") {
        throw new CoreError({ kind: "not_found" });
      }
      throw new TypeError("command list_folder not found");
    },
  });
  const named: unknown = await coreManager
    .request("list_folder", { folder_number: 1, path: "gone" })
    .catch((error: unknown) => error);
  const bug: unknown = await coreManager
    .request("list_folder", { folder_number: 1, path: "" })
    .catch((error: unknown) => error);
  const missing: unknown = await coreManager
    .request("pick_folder", null)
    .catch((error: unknown) => error);
  const kind = named instanceof CoreError ? named.failure.kind : null;
  logger.info("core_errors", { kind, bug: String(bug) });
  expect(kind, "the error should keep its name").toBe("not_found");
  expect(bug, "a plain rejection should be an Error").toBeInstanceOf(Error);
  expect(bug, "a bug is not a named error").not.toBeInstanceOf(CoreError);
  expect(missing, "a request with no handler fails").toBeInstanceOf(CoreError);
  standIn.remove();
});

/**
 * - Notices arrive in order until the stream is closed
 *
 * @example
 * Input: two notices, close, one more notice
 * Output: core_notices { notice_count: 2 }
 */
test("a stream delivers notices until it is closed", async () => {
  const standIn = installCoreStandIn({});
  const noticeList: Notice[] = [];
  const stream = await coreManager.openStream("notices", null, (notice) => {
    noticeList.push(notice);
  });
  standIn.send("notices", { kind: "close_requested" });
  standIn.send("notices", { kind: "menu_command", command: "find" });
  await stream.close();
  standIn.send("notices", { kind: "close_requested" });
  logger.info("core_notices", { notice_count: noticeList.length });
  expect(
    noticeList.map((notice) => notice.kind),
    "both notices should arrive in order, and none after close",
  ).toEqual(["close_requested", "menu_command"]);
  expect(standIn.countStreams("notices"), "no stream should stay open").toBe(0);
  standIn.remove();
});

/**
 * - A password goes out as text, once, and the client overwrites its packet
 *   after the call, also when the call fails
 *
 * @example
 * Input: answer_secret with a made-up password, then one the core refuses
 * Output: core_secret_sent { zero_count: 2 }
 */
test("a password is sent once and its packet is overwritten", async () => {
  const password = "made-up pässword";
  const receivedList: string[] = [];
  const standIn = installCoreStandIn({
    answer_secret: (args, secret) => {
      receivedList.push(secret);
      if (args.question_number === 2) {
        throw new CoreError({ kind: "question_gone" });
      }
      return { answer: null, payload: null };
    },
  });
  // Only this file may reach Tauri's own objects, to see the packet itself
  const internals = Reflect.get(window, "__TAURI_INTERNALS__") as {
    invoke: (...args: unknown[]) => Promise<unknown>;
  };
  const standInInvoke = internals.invoke;
  const packetList: Uint8Array[] = [];
  internals.invoke = (name, packet, options) => {
    packetList.push(packet as Uint8Array);
    return standInInvoke(name, packet, options);
  };
  await coreManager.request("answer_secret", { question_number: 1 }, password);
  const refused: unknown = await coreManager
    .request("answer_secret", { question_number: 2 }, password)
    .catch((error: unknown) => error);
  const zeroCount = packetList.filter((packet) =>
    packet.every((byte) => byte === 0),
  ).length;
  logger.info("core_secret_sent", { zero_count: zeroCount });
  expect(receivedList, "the core gets the password as text").toEqual([
    password,
    password,
  ]);
  expect(refused, "a refused answer still throws").toBeInstanceOf(CoreError);
  expect(zeroCount, "each packet should be overwritten").toBe(2);
  standIn.remove();
});

/**
 * - A login stream carries its address, and its messages arrive until it is
 *   closed, which cancels the login
 *
 * @example
 * Input: log_in to web, two messages, close
 * Output: core_login_stream { message_count: 2 }
 */
test("a login stream carries its address and its messages", async () => {
  const standIn = installCoreStandIn({});
  const messageList: LoginMessage[] = [];
  const stream = await coreManager.openStream(
    "log_in",
    { address: "web" },
    (message) => {
      messageList.push(message);
    },
  );
  const argsList = standIn.streamArgs("log_in");
  standIn.send("log_in", { kind: "started", machine_list: ["web"] });
  standIn.send("log_in", {
    kind: "secret",
    question_number: 1,
    asker: { kind: "account", machine: "web", user: "folio", host: "web" },
    is_retry: false,
  });
  await stream.close();
  standIn.send("log_in", { kind: "connected" });
  logger.info("core_login_stream", { message_count: messageList.length });
  expect(argsList, "the stand-in sees the address").toEqual([
    { address: "web" },
  ]);
  expect(
    messageList.map((message) => message.kind),
    "the messages arrive in order, and none after close",
  ).toEqual(["started", "secret"]);
  expect(standIn.countStreams("log_in"), "the login stream is closed").toBe(0);
  standIn.remove();
});

/**
 * - A terminal stream delivers its output as bytes, and keys and sizes reach
 *   the core in the order they were made, also after one that failed
 *
 * @example
 * Input: two keys and a size, the first key held up by the core
 * Output: core_terminal_order { call_list: ["a", "b", "30x100"] }
 */
test("a terminal gets its keys and sizes in order", async () => {
  const callList: string[] = [];
  const held = holdBack();
  const answer = { answer: null, payload: null };
  const standIn = installCoreStandIn({
    send_terminal_keys: async (_args, keys) => {
      const text = decodeText(keys);
      callList.push(text);
      if (text === "a") {
        await held.promise;
        throw new CoreError({ kind: "terminal_busy" });
      }
      return answer;
    },
    resize_terminal: (args) => {
      callList.push([args.row_count, args.column_count].join("x"));
      return answer;
    },
  });
  const messageList: TerminalMessage[] = [];
  const stream = await coreManager.openStream(
    "open_terminal",
    { folder_number: 1, row_count: 24, column_count: 80 },
    (message) => {
      messageList.push(message);
    },
  );
  standIn.send("open_terminal", { kind: "output", data: btoa("hi") });
  const terminal = { terminal_number: 1 };
  const encoder = new TextEncoder();
  const first: Promise<unknown> = coreManager
    .request("send_terminal_keys", terminal, encoder.encode("a"))
    .catch((error: unknown) => error);
  const second = coreManager.request(
    "send_terminal_keys",
    terminal,
    encoder.encode("b"),
  );
  const third = coreManager.request("resize_terminal", {
    ...terminal,
    row_count: 30,
    column_count: 100,
  });
  // Time enough for a call that does not wait its turn to arrive
  await new Promise((resolve) => setTimeout(resolve, 20));
  const whileHeld = [...callList];
  held.release();
  const refused = await first;
  await Promise.all([second, third]);
  await stream.close();
  const output = messageList[0];
  const bytes =
    output?.kind === "output" ? [...decodeBase64(output.data)] : null;
  logger.info("core_terminal_order", { call_list: callList, bytes });
  expect(whileHeld, "the later calls wait for the first").toEqual(["a"]);
  expect(callList, "the calls arrive in order").toEqual(["a", "b", "30x100"]);
  expect(refused, "the held call keeps its error").toBeInstanceOf(CoreError);
  expect(bytes, "the output is the bytes of the shell").toEqual([104, 105]);
  expect(standIn.countStreams("open_terminal"), "the stream is closed").toBe(0);
  expect(
    [MAX_KEY_BYTE_COUNT, MAX_UNCONFIRMED_OUTPUT_COUNT],
    "a screen can read the limits",
  ).toEqual([65_536, 32]);
  standIn.remove();
});

/**
 * - A search starts after the one before it, so the core never keeps the older
 *   one, and a stream that the core refuses does not open
 *
 * @example
 * Input: searches for "c", held up, then "ca", which is refused
 * Output: core_search_order { pattern_list: ["c", "ca"] }
 */
test("a search starts after the one before it", async () => {
  const patternList: string[] = [];
  const held = holdBack();
  const standIn = installCoreStandIn({
    search_text: async (args) => {
      patternList.push(args.pattern);
      if (args.pattern === "c") {
        await held.promise;
      } else {
        throw new CoreError({ kind: "folder_not_open" });
      }
    },
  });
  const search = {
    folder_number: 1,
    is_case_sensitive: false,
    is_regex: false,
  };
  const ignore = (): void => undefined;
  const first = coreManager.openStream(
    "search_text",
    { ...search, pattern: "c" },
    ignore,
  );
  const second: Promise<unknown> = coreManager
    .openStream("search_text", { ...search, pattern: "ca" }, ignore)
    .catch((error: unknown) => error);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const whileHeld = [...patternList];
  held.release();
  const stream = await first;
  const refused = await second;
  const openCount = standIn.countStreams("search_text");
  await stream.close();
  logger.info("core_search_order", { pattern_list: patternList });
  expect(whileHeld, "the second search waits").toEqual(["c"]);
  expect(patternList, "the searches arrive in order").toEqual(["c", "ca"]);
  expect(refused, "a refused stream throws").toBeInstanceOf(CoreError);
  expect(openCount, "only the first search is open").toBe(1);
  standIn.remove();
});

/**
 * - The font settings reach the core in the order the operator made them, and
 *   the page learns the font from the notice
 *
 * @example
 * Input: the sizes 15, held up by the core, and 16, then the font Menlo
 * Output: core_font_order { call_list: [15, 16, "Menlo"] }
 */
test("a font and its sizes are set in order", async () => {
  const callList: (string | number)[] = [];
  const held = holdBack();
  const answer = { answer: null, payload: null };
  const standIn = installCoreStandIn({
    set_font_size: async ({ font_size }) => {
      callList.push(font_size);
      if (font_size === 15) {
        await held.promise;
      }
      return answer;
    },
    set_font: ({ font }) => {
      callList.push(font);
      return answer;
    },
  });
  const noticeList: Notice[] = [];
  const stream = await coreManager.openStream("notices", null, (notice) => {
    noticeList.push(notice);
  });
  const calls = [
    coreManager.request("set_font_size", { font_size: 15 }),
    coreManager.request("set_font_size", { font_size: 16 }),
    coreManager.request("set_font", { font: "Menlo" }),
  ];
  // Time enough for a call that does not wait its turn to arrive
  await new Promise((resolve) => setTimeout(resolve, 20));
  const whileHeld = [...callList];
  held.release();
  await Promise.all(calls);
  const news: Notice = {
    kind: "settings_changed",
    font: "Menlo",
    font_size: 16,
    page_light: false,
    contents_shown: true,
    recent_folder_list: [],
  };
  standIn.send("notices", news);
  await stream.close();
  logger.info("core_font_order", { call_list: callList });
  expect(whileHeld, "the later changes wait for the first").toEqual([15]);
  expect(callList, "the changes arrive in order").toEqual([15, 16, "Menlo"]);
  expect(noticeList, "the page hears of the font").toEqual([news]);
  expect([MIN_FONT_SIZE, MAX_FONT_SIZE], "a screen can read the range").toEqual(
    [10, 24],
  );
  standIn.remove();
});

/**
 * - A PDF comes as a size and then piece by piece, and closing its stream is
 *   what Cancel does
 *
 * @example
 * Input: a PDF of 5 bytes in two pieces
 * Output: core_pdf_read { byte_count: 5, bytes: [1, 2, 3, 4, 5] }
 */
test("a PDF is read piece by piece until its stream is closed", async () => {
  const pieceList = [[1, 2, 3], [4, 5], []];
  const standIn = installCoreStandIn({
    read_pdf_chunk: () => {
      const piece = pieceList.shift();
      if (piece === undefined) {
        throw new CoreError({ kind: "pdf_gone" });
      }
      const is_whole = piece.length === 0;
      return {
        answer: { read_byte_count: is_whole ? 5 : piece.length, is_whole },
        payload: new Uint8Array(piece),
      };
    },
  });
  const messageList: PdfMessage[] = [];
  const stream = await coreManager.openStream(
    "load_pdf",
    { folder_number: 1, path: "paper.pdf" },
    (message) => {
      messageList.push(message);
    },
  );
  const started = { kind: "started", pdf_number: 7, byte_count: 5 } as const;
  standIn.send("load_pdf", started);
  const bytes: number[] = [];
  let isWhole = false;
  while (!isWhole) {
    const { answer, payload } = await coreManager.request("read_pdf_chunk", {
      pdf_number: started.pdf_number,
    });
    bytes.push(...payload);
    isWhole = answer.is_whole;
  }
  const openCount = standIn.countStreams("load_pdf");
  await stream.close();
  const refused: unknown = await coreManager
    .request("read_pdf_chunk", { pdf_number: started.pdf_number })
    .catch((error: unknown) => error);
  logger.info("core_pdf_read", { byte_count: started.byte_count, bytes });
  expect(messageList, "the size comes first").toEqual([started]);
  expect(bytes, "the pieces are bytes, in their order").toEqual([
    1, 2, 3, 4, 5,
  ]);
  expect(openCount, "the stream was open").toBe(1);
  expect(standIn.countStreams("load_pdf"), "Cancel closes the stream").toBe(0);
  expect(
    refused instanceof CoreError ? refused.failure.kind : refused,
    "a load that is gone has a named error",
  ).toBe("pdf_gone");
  standIn.remove();
});

/**
 * - Bytes that are no UTF-8 are refused
 *
 * @example
 * Input: the byte 0xFF
 * Output: a TypeError
 */
test("a text that is not UTF-8 is refused", () => {
  expect(
    () => decodeText(new Uint8Array([0xff])),
    "decoding should fail",
  ).toThrow(TypeError);
});

/**
 * - The lint rule fails every way another module could reach the core
 *
 * @example
 * Input: each forbidden line, linted as a file of web/workspace
 * Output: core_lint { error_count: 1 } or more for each line
 */
test("the lint rule keeps other modules away from the core", async () => {
  const eslint = new ESLint();
  const lint = async (code: string, filePath: string): Promise<number> => {
    const [result] = await eslint.lintText(code, { filePath });
    const ruleList = (result?.messages ?? []).filter(
      (message) => message.ruleId?.startsWith("no-restricted-") === true,
    );
    return ruleList.length;
  };
  for (const code of FORBIDDEN_CODE_LIST) {
    const errorCount = await lint(code, "src/workspace/index.ts");
    logger.info("core_lint", { code, error_count: errorCount });
    expect(errorCount, `the rule should fail: ${code}`).toBeGreaterThan(0);
  }
  const allowedCount = await lint(
    'export { CoreManager } from "../bridge_client";',
    "src/workspace/index.ts",
  );
  const insideCount = await lint(
    FORBIDDEN_CODE_LIST[0] ?? "",
    "src/bridge_client/index.ts",
  );
  expect(allowedCount, "the public interface is allowed").toBe(0);
  expect(insideCount, "the client may import Tauri").toBe(0);
}, 60_000);
