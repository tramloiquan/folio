//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, StrictMode } from "react";
import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import "../src/app/typefaces.css";
import { MAX_KEY_BYTE_COUNT } from "../src/bridge_client";
import { logger as rootLogger } from "../src/sysconf";
import { TerminalSession, TerminalView } from "../src/terminal";
import { TERMINAL_THEME } from "../src/terminal/terminal_theme";

import { installTerminalCore, type TerminalCore } from "./terminal_stand_in";

const logger = rootLogger.bind({ src: "tests/terminal_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The longest wait for the library to load and the screen to draw, in milliseconds. */
const WAIT_MS = 10_000;

/** Each color of the theme with the token of the design that it must equal. */
const TOKEN_LIST: readonly (readonly [keyof typeof TERMINAL_THEME, string])[] =
  [
    ["background", "--ink-950"],
    ["foreground", "--ink-200"],
    ["cursor", "--iris-400"],
    ["selectionBackground", "--iris-650"],
    ["selectionInactiveBackground", "--iris-750"],
    ["selectionForeground", "--ink-100"],
    ["black", "--ink-400"],
    ["red", "--red-300"],
    ["green", "--green-300"],
    ["yellow", "--amber-300"],
    ["blue", "--iris-300"],
    ["magenta", "--rose-300"],
    ["cyan", "--sky-300"],
    ["white", "--ink-200"],
    ["brightWhite", "--ink-100"],
  ];

//////////////////////////////////////////////////////////////////////
// TERMINAL VIEW TESTS
//////////////////////////////////////////////////////////////////////

let core: TerminalCore;
let session: TerminalSession;

/** Draws the view of a session in a box the size of a content area, shown or out of sight. */
async function drawView(
  isStrict = false,
  isShown = true,
): Promise<{
  unmount: () => Promise<void>;
  rerender: (ui: ReactNode) => Promise<void>;
}> {
  await page.viewport(900, 600);
  const view = (
    <div
      id="box"
      style={{ position: "relative", width: "800px", height: "300px" }}
    >
      <TerminalView isShown={isShown} session={session} />
    </div>
  );
  const screen = await render(
    isStrict ? <StrictMode>{view}</StrictMode> : view,
  );
  return {
    unmount: () => screen.unmount(),
    rerender: async (ui) => {
      await screen.rerender(ui);
    },
  };
}

/** The text the shell has drawn on the screen so far. */
function drawn(): string {
  return session.getScreenText();
}

/** Pastes a text into the screen the way the web view does, with no real clipboard. */
function pasteText(text: string): void {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  const input = document.querySelector("textarea.xterm-helper-textarea");
  input?.dispatchEvent(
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

/** The names of the files the page has fetched so far. */
function fetchedNames(): string[] {
  return performance.getEntriesByType("resource").map((entry) => entry.name);
}

/**
 * - Loads the terminal library only when the view is first shown
 *
 * @example
 * Input: the module imported, nothing shown; then a view shown
 * Output: no file of the library fetched at first, and some fetched after the view shows
 */
test("the library loads on first use", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  const isLibrary = (name: string): boolean => name.includes("@xterm");
  logger.info("fetched_before", { count: fetchedNames().length });
  expect(
    fetchedNames().filter(isLibrary),
    "the library is not fetched before a view is shown",
  ).toEqual([]);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  expect(
    fetchedNames().filter(isLibrary).length,
    "the library is fetched once the view is shown",
  ).toBeGreaterThan(0);
});

/**
 * - Starts a shell on this computer, draws its output, and sends keys and size
 * - Confirms the output it drew, so the core may push more
 *
 * @example
 * Input: a view; started; "$ " and "hello"; the keys "ls" and Enter; a taller box
 * Output: the screen shows "hello", the core gets "ls\r", a new size, and one confirmation per message
 */
test("terminal runs a shell and sends keys and size", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  const args = core.standIn.streamArgs("open_terminal")[0];
  logger.info("terminal_opened", { args });
  expect(args?.folder_number, "the shell opens in the folder").toBe(7);
  expect(args?.row_count, "the screen has rows").toBeGreaterThan(5);
  expect(args?.column_count, "the screen has columns").toBeGreaterThan(40);
  await expect
    .element(page.getByRole("region", { name: "Terminal: This computer" }), {
      message: "the title names this computer",
    })
    .toBeVisible();
  await expect
    .element(page.getByText("Starting the terminal."), {
      message: "the start is told while the shell is not there yet",
    })
    .toBeVisible();

  await userEvent.keyboard("x");
  expect(core.keyList.length, "keys before the start are dropped").toBe(0);

  core.start();
  core.output("user@here:~$ ");
  core.output("hello\r\n");
  await expect.poll(() => drawn(), { timeout: WAIT_MS }).toContain("hello");
  await expect
    .poll(() => core.confirmList.reduce((sum, count) => sum + count, 0))
    .toBe(2);
  await expect
    .element(page.getByText("Starting the terminal."), {
      message: "the start line goes once the shell runs",
    })
    .not.toBeInTheDocument();

  await userEvent.keyboard("ls{Enter}{Tab}");
  await expect.poll(() => core.keyText()).toBe("ls\r\t");
  expect(
    session.isFocused(),
    "Tab goes to the shell and the focus stays on the screen",
  ).toBe(true);
  const screenBox = document.querySelector(".xterm")?.parentElement;
  expect(
    screenBox === null || screenBox === undefined
      ? ""
      : getComputedStyle(screenBox, "::after").borderTopWidth,
    "a ring shows while the keyboard is on the screen",
  ).toBe("2px");

  const sizeBefore =
    core.standIn.streamArgs("open_terminal")[0]?.row_count ?? 0;
  const box = document.getElementById("box");
  if (box !== null) {
    box.style.height = "500px";
  }
  await expect
    .poll(() => core.resizeList.at(-1)?.row_count ?? 0)
    .toBeGreaterThan(sizeBefore);
});

/**
 * - Names the server on the title of a remote shell
 *
 * @example
 * Input: started with the host "web-01"
 * Output: the view is the region "Terminal: web-01"
 */
test("terminal names the server of a remote shell", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start("web-01");
  await expect
    .element(page.getByRole("region", { name: "Terminal: web-01" }), {
      message: "the title names the server",
    })
    .toBeVisible();
});

/**
 * - Keeps the last output when the shell ends or the connection is lost, and
 *   starts a new shell on Start again
 *
 * @example
 * Input: "last line", then exit code 3; then Start again; then a lost connection
 * Output: the line stays, the sentence and the button show, a second stream opens, the screen clears
 */
test("an ended shell keeps its output and starts again", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start("web-01");
  core.output("build done\r\nlast line\r\n");
  await expect.poll(() => drawn(), { timeout: WAIT_MS }).toContain("last line");

  core.exit(3);
  await expect
    .element(page.getByText("The shell ended with exit code 3."), {
      message: "the end is told",
    })
    .toBeVisible();
  expect(drawn(), "the last output stays").toContain("last line");
  await userEvent.keyboard("x");
  expect(core.keyList.length, "an ended shell takes no keys").toBe(0);

  await userEvent.click(page.getByRole("button", { name: "Start again" }));
  await expect.poll(() => core.openCount()).toBe(2);
  expect(drawn(), "the new shell starts on a clear screen").toBe("");
  core.start("web-01");
  core.output("fresh\r\n");
  await expect.poll(() => drawn()).toContain("fresh");
  await expect
    .element(page.getByRole("button", { name: "Start again" }), {
      message: "the button goes while the shell runs",
    })
    .not.toBeInTheDocument();

  core.lose();
  await expect
    .element(page.getByText("The connection to web-01 was lost."), {
      message: "a lost connection is told with the server's name",
    })
    .toBeVisible();
  expect(drawn(), "the output stays after a lost connection").toContain(
    "fresh",
  );
});

/**
 * - Keeps the shell, its output, and its size while the view is out of sight,
 *   as it is while another tab shows
 *
 * @example
 * Input: the view hidden, output arrives, the view shown again
 * Output: one stream the whole time, the same box size, no new size for the shell, the output on the screen, and keys reach the shell
 */
test("a hidden view keeps its shell, its output, and its size", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  const view = await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start();
  core.output("before\r\n");
  await expect.poll(() => drawn()).toContain("before");
  const region = page.getByRole("region", { name: "Terminal: This computer" });
  const shownBox = region.element().getBoundingClientRect();
  await expect.poll(() => core.resizeList.length).toBeGreaterThan(0);
  const resizeCount = core.resizeList.length;

  await view.rerender(
    <div
      id="box"
      style={{ position: "relative", width: "800px", height: "300px" }}
    >
      <TerminalView isShown={false} session={session} />
    </div>,
  );
  const hidden = document.querySelector("section[data-shown='false']");
  expect(
    hidden === null ? "" : getComputedStyle(hidden).visibility,
    "the view is out of sight",
  ).toBe("hidden");
  const hiddenBox = hidden?.getBoundingClientRect();
  logger.info("view_hidden", { shownBox, hiddenBox });
  expect(hiddenBox?.width, "a hidden view keeps its width").toBe(
    shownBox.width,
  );
  expect(hiddenBox?.height, "a hidden view keeps its height").toBe(
    shownBox.height,
  );
  core.output("while hidden\r\n");
  await expect
    .poll(() => drawn(), { message: "output is drawn while out of sight" })
    .toContain("while hidden");
  expect(core.openCount(), "hiding does not end the shell").toBe(1);

  await view.rerender(
    <div
      id="box"
      style={{ position: "relative", width: "800px", height: "300px" }}
    >
      <TerminalView isShown session={session} />
    </div>,
  );
  await expect.element(region).toBeVisible();
  expect(
    core.resizeList.length,
    "the shell gets no new size from hiding and showing",
  ).toBe(resizeCount);
  expect(drawn(), "the output is there when the view is back").toContain(
    "before",
  );
  session.focus();
  await userEvent.keyboard("a");
  await expect
    .poll(() => core.keyText(), { message: "keys reach the shell again" })
    .toBe("a");
  expect(core.openCount(), "showing the view starts no second shell").toBe(1);
});

/**
 * - Tells whether a program runs in front of the shell, and counts a failed
 *   question as a running program
 *
 * @example
 * Input: before the start; at the prompt; with a program; with a core that cannot tell; after the end
 * Output: false with no call, false, true, true, and false with no call
 */
test("a session tells whether a program runs", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  expect(
    await session.isProgramRunning(),
    "a shell that has not started runs nothing",
  ).toBe(false);
  expect(core.busyAskCount(), "nothing is asked before the start").toBe(0);
  core.start();
  await expect.poll(() => session.getSnapshot().status).toBe("running");
  expect(await session.isProgramRunning(), "the prompt runs nothing").toBe(
    false,
  );
  core.setBusy(true);
  expect(await session.isProgramRunning(), "a program runs").toBe(true);
  core.setBusy("unknown");
  expect(
    await session.isProgramRunning(),
    "a core that cannot tell counts as a running program",
  ).toBe(true);
  const askCount = core.busyAskCount();
  core.exit(0);
  await expect.poll(() => session.getSnapshot().status).toBe("ended");
  expect(await session.isProgramRunning(), "an ended shell runs nothing").toBe(
    false,
  );
  logger.info("program_asked", { askCount });
  expect(core.busyAskCount(), "nothing is asked after the end").toBe(askCount);
});

/**
 * - Cuts a paste larger than the core takes into pieces, in order, with a
 *   later key after the last piece
 *
 * @example
 * Input: a paste of 150,000 characters, then the key "z"
 * Output: pieces of at most 65,536 bytes, and all of it followed by "z"
 */
test("a long paste goes in pieces, in order", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start();
  core.output("$ ");
  await expect.poll(() => drawn()).toContain("$");

  const text = "0123456789".repeat(15_000);
  pasteText(text);
  await userEvent.keyboard("z");
  await expect
    .poll(() => core.keyText().length, { timeout: WAIT_MS })
    .toBe(text.length + 1);
  logger.info("paste_sent", { pieceCount: core.keyList.length });
  expect(
    core.keyList.every((piece) => piece.length <= MAX_KEY_BYTE_COUNT),
    "no piece is larger than the core takes",
  ).toBe(true);
  expect(
    core.keyList.length,
    "the paste needs three calls",
  ).toBeGreaterThanOrEqual(3);
  expect(core.keyText(), "the pieces join to the paste and the later key").toBe(
    `${text}z`,
  );
});

/**
 * - Confirms a flood of output after it is drawn, in batches, and all of it
 *
 * @example
 * Input: 100 output messages
 * Output: confirmations that add up to 100, none of them empty, in fewer calls than messages
 */
test("terminal confirms a flood of output in batches", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start();
  for (let count = 0; count < 100; count += 1) {
    core.output(`line ${String(count)}\r\n`);
  }
  await expect
    .poll(() => core.confirmList.reduce((sum, count) => sum + count, 0), {
      timeout: WAIT_MS,
    })
    .toBe(100);
  logger.info("flood_confirmed", { callCount: core.confirmList.length });
  expect(
    core.confirmList.every((count) => count > 0),
    "no confirmation is empty",
  ).toBe(true);
  expect(
    core.confirmList.length,
    "the page confirms in batches, not once per message",
  ).toBeLessThan(100);
  expect(drawn(), "the last line of the flood is drawn").toContain("line 99");
});

/**
 * - Starts the shell once under React's strict mode, which mounts, unmounts,
 *   and mounts the view again
 *
 * @example
 * Input: the view inside StrictMode
 * Output: exactly one open_terminal stream, and one screen
 */
test("terminal starts one shell under strict mode", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView(true);
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start();
  core.output("ready\r\n");
  await expect.poll(() => drawn()).toContain("ready");
  expect(
    document.querySelectorAll(".xterm-screen").length,
    "one screen is in the page",
  ).toBe(1);
  expect(core.openCount(), "one shell was asked for").toBe(1);
});

/**
 * - Keeps the colors of the screen equal to the tokens of the design
 *
 * @example
 * Input: the theme and the custom properties of global.css
 * Output: each color within one step of its token
 */
test("terminal colors are the tokens of the design", () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  const probe = document.createElement("span");
  document.body.append(probe);
  try {
    for (const [name, token] of TOKEN_LIST) {
      probe.style.color = `var(${token})`;
      const rgb = getComputedStyle(probe)
        .color.match(/\d+/g)
        ?.slice(0, 3)
        .map(Number);
      const hex = String(TERMINAL_THEME[name]);
      const wanted = [1, 3, 5].map((start) =>
        Number.parseInt(hex.slice(start, start + 2), 16),
      );
      logger.info("color_checked", { name, token, rgb, wanted });
      expect(
        rgb?.every(
          (value, place) => Math.abs(value - (wanted[place] ?? 0)) <= 1,
        ),
        `${name} should be ${token}`,
      ).toBe(true);
    }
  } finally {
    probe.remove();
  }
});

/**
 * - Changes the font of a running shell, which then fits fewer letters into its box
 *
 * @example
 * Input: a shell at 14 px, then 20 px
 * Output: the shell hears a smaller size, and keeps what it drew
 */
test("a running terminal follows a new font and size", async () => {
  core = installTerminalCore();
  session = new TerminalSession(7);
  await drawView();
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  const first = core.standIn.streamArgs("open_terminal")[0];
  core.start();
  core.output("kept\r\n");
  await expect.poll(() => drawn(), { timeout: WAIT_MS }).toContain("kept");

  session.setFont({ family: "monospace", sizePx: 20 });
  await expect
    .poll(() => core.resizeList.at(-1)?.column_count ?? Infinity, {
      message: "fewer columns",
    })
    .toBeLessThan(first?.column_count ?? 0);
  expect(core.resizeList.at(-1)?.row_count, "and fewer rows").toBeLessThan(
    first?.row_count ?? 0,
  );
  expect(drawn(), "the output stays").toContain("kept");
});
