//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { afterEach, expect, test } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import "../src/app/typefaces.css";
import { logger as rootLogger } from "../src/sysconf";
import { TerminalSession, TerminalView } from "../src/terminal";

import { installTerminalCore, type TerminalCore } from "./terminal_stand_in";

const logger = rootLogger.bind({ src: "tests/terminal_hostile_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The longest wait for the library to load and the screen to draw, in milliseconds. */
const WAIT_MS = 10_000;

/** The marks of a bracketed paste. */
const START_MARK = "\x1b[200~";
const END_MARK = "\x1b[201~";

//////////////////////////////////////////////////////////////////////
// TERMINAL HOSTILE OUTPUT TESTS
//////////////////////////////////////////////////////////////////////

let core: TerminalCore;
let session: TerminalSession;

/** Draws the terminal view, and starts a shell that has printed a prompt. */
async function drawRunningShell(): Promise<void> {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await page.viewport(900, 600);
  await render(
    <div style={{ position: "relative", width: "800px", height: "300px" }}>
      <TerminalView isShown session={session} />
    </div>,
  );
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start();
  core.output("$ ready\r\n");
  await expect.poll(() => session.getScreenText()).toContain("ready");
}

/** Sends a mouse event to the cell of the screen at a column and a row. */
function mouseAt(
  type: "mousemove" | "mousedown" | "mouseup",
  column: number,
  row: number,
): void {
  const screen = document.querySelector(".xterm-screen");
  if (screen === null) {
    throw new Error("the screen is not in the page");
  }
  const box = screen.getBoundingClientRect();
  const args = core.standIn.streamArgs("open_terminal")[0];
  const cellWidth = box.width / (args?.column_count ?? 80);
  const cellHeight = box.height / (args?.row_count ?? 24);
  screen.dispatchEvent(
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: type === "mouseup" ? 0 : 1,
      clientX: box.left + (column + 0.5) * cellWidth,
      clientY: box.top + (row + 0.5) * cellHeight,
    }),
  );
}

/** Pastes a text into the screen the way the web view does, with no real clipboard. */
function pasteText(text: string): void {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  document.querySelector("textarea.xterm-helper-textarea")?.dispatchEvent(
    new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: data,
    }),
  );
}

afterEach(async () => {
  await session.dispose();
  core.remove();
});

/**
 * - Drops the escape sequence that writes the clipboard, and the ones that
 *   would answer with something the shell types
 *
 * @example
 * Input: output with OSC 52 in both endings, a query for the clipboard, a title, and a title report
 * Output: the notice counts three blocked attempts, no key reaches the shell, and the title is unchanged
 */
test("output cannot write or read the clipboard", async () => {
  await drawRunningShell();
  core.output("\x1b]52;c;cHduZWQ=\x07after one\r\n");
  core.output("\x1b]52;c;cHduZWQ=\x1b\\after two\r\n");
  core.output("\x1b]52;c;?\x07after three\r\n");
  core.output("\x1b]0;Terminal: evil\x07\x1b[21tafter four\r\n");
  await expect
    .poll(() => session.getScreenText(), { timeout: WAIT_MS })
    .toContain("after four");
  logger.info("clipboard_guarded", {
    blockedCount: session.getSnapshot().blockedCount,
    text: session.getScreenText(),
  });
  expect(
    session.getSnapshot().blockedCount,
    "each attempt on the clipboard is counted",
  ).toBe(3);
  await expect
    .element(page.getByText("Blocked 3 attempts to write the clipboard."), {
      message: "the terminal tab tells the operator",
    })
    .toBeVisible();
  expect(
    session.getScreenText(),
    "the payload of the sequence is not drawn",
  ).not.toContain("cHduZWQ");
  expect(
    session.getScreenText(),
    "the text after each sequence is drawn",
  ).toContain("after one");
  expect(core.keyList.length, "the page answers nothing into the shell").toBe(
    0,
  );
  expect(session.getSnapshot().title, "output cannot rename the tab").toBe(
    "Terminal: This computer",
  );
});

/**
 * - Opens a link only on a click, shows its true target while the pointer is
 *   on it, and ignores a target that is not a web address
 *
 * @example
 * Input: a plain address, a link labeled "docs" to another address, and a javascript link; hover, then click each
 * Output: no call until a click; the status shows the real target; the javascript link opens nothing
 */
test("a link opens only on a click", async () => {
  await drawRunningShell();
  core.output(
    "see https://example.com/page now\r\n" +
      "\x1b]8;;https://evil.example/login\x1b\\docs\x1b]8;;\x1b\\ and " +
      "\x1b]8;;javascript:alert(1)\x1b\\script\x1b]8;;\x1b\\\r\n",
  );
  await expect
    .poll(() => session.getScreenText(), { timeout: WAIT_MS })
    .toContain("script");
  expect(core.addressList.length, "drawing a link opens nothing").toBe(0);

  // Row 1 holds the plain address, which starts at column 4
  mouseAt("mousemove", 8, 1);
  await expect
    .poll(() => session.getSnapshot().hoveredAddress, { timeout: WAIT_MS })
    .toBe("https://example.com/page");
  expect(core.addressList.length, "a pointer on a link opens nothing").toBe(0);
  mouseAt("mousedown", 8, 1);
  mouseAt("mouseup", 8, 1);
  await expect
    .poll(() => core.addressList, { timeout: WAIT_MS })
    .toEqual(["https://example.com/page"]);

  // The label says "docs", and the target is another address
  mouseAt("mousemove", 1, 2);
  await expect
    .poll(() => session.getSnapshot().hoveredAddress, { timeout: WAIT_MS })
    .toBe("https://evil.example/login");
  mouseAt("mousedown", 1, 2);
  mouseAt("mouseup", 1, 2);
  await expect
    .poll(() => core.addressList.length, { timeout: WAIT_MS })
    .toBe(2);
  expect(core.addressList[1], "a click goes to the real target").toBe(
    "https://evil.example/login",
  );

  // A target that is no web address is not even a link
  mouseAt("mousemove", 12, 2);
  mouseAt("mousedown", 12, 2);
  mouseAt("mouseup", 12, 2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(
    core.addressList.length,
    "a javascript link is not opened by a click",
  ).toBe(2);
});

/**
 * - Marks a paste as a paste when the shell asked for marks, and removes an
 *   end mark that the text carries, also one formed by the removal
 *
 * @example
 * Input: a paste with "ESC[201~" inside, with the mode on, and a plain paste with it off
 * Output: ESC[200~ and the cleaned text and one ESC[201~ at the end; then the text alone
 */
test("a paste is marked and its end mark is removed", async () => {
  await drawRunningShell();
  core.output("\x1b[?2004hmode on\r\n");
  await expect.poll(() => session.getScreenText()).toContain("mode on");

  pasteText("echo a\x1b[201~; rm -rf /\n");
  await expect
    .poll(() => core.keyText(), { timeout: WAIT_MS })
    .toBe(`${START_MARK}echo a; rm -rf /\r${END_MARK}`);
  expect(
    core.keyText().split(END_MARK).length - 1,
    "the paste holds one end mark, its own",
  ).toBe(1);

  core.keyList.length = 0;
  pasteText("a\x1b[20\x1b[201~1~b");
  await expect
    .poll(() => core.keyText(), { timeout: WAIT_MS })
    .toBe(`${START_MARK}ab${END_MARK}`);

  core.keyList.length = 0;
  core.output("\x1b[?2004lmode off\r\n");
  await expect.poll(() => session.getScreenText()).toContain("mode off");
  pasteText("plain");
  await expect.poll(() => core.keyText(), { timeout: WAIT_MS }).toBe("plain");
});
