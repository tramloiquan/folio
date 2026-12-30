//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { afterEach, expect, test } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import "../src/app/typefaces.css";
import { logger as rootLogger } from "../src/sysconf";
import {
  loadTerminalLibrary,
  TerminalSession,
  TerminalView,
} from "../src/terminal";

import { installTerminalCore, type TerminalCore } from "./terminal_stand_in";

const logger = rootLogger.bind({ src: "tests/terminal_policy_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The longest wait for the screen to draw, in milliseconds. */
const WAIT_MS = 10_000;

/** What the screen prints: a named color, then a color given by its three values. */
const COLORED_OUTPUT =
  "\x1b[31mred text\x1b[0m \x1b[38;2;10;200;30mtrue color\x1b[0m\r\n";

//////////////////////////////////////////////////////////////////////
// TERMINAL POLICY TESTS
//////////////////////////////////////////////////////////////////////

let core: TerminalCore;
let session: TerminalSession;
const violationList: string[] = [];

/**
 * - Puts the content policy of the window page on this page: `style-src 'self'`
 * - Loads the library first, since the dev server writes the style file of the
 *   library as a `<style>` element, which a built page does not
 *
 * @example
 * Input: the first call
 * Output: a policy that blocks a `style` attribute, shown by one violation
 */
async function putPolicyOn(): Promise<void> {
  await loadTerminalLibrary();
  if (document.querySelector("meta[http-equiv]") !== null) {
    return;
  }
  document.addEventListener("securitypolicyviolation", (event) => {
    violationList.push(event.violatedDirective);
  });
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = "style-src 'self'";
  document.head.append(meta);
  const probe = document.createElement("div");
  probe.setAttribute("style", "color: red");
  document.body.append(probe);
  await new Promise((resolve) => setTimeout(resolve, 100));
  probe.remove();
  expect(violationList, "the policy should be on").toEqual(["style-src-attr"]);
  violationList.length = 0;
}

/** Draws a running shell that printed the colored output, and gives its box. */
async function drawColored(isWebglAllowed: boolean): Promise<void> {
  core = installTerminalCore();
  session = new TerminalSession(7, isWebglAllowed);
  await page.viewport(900, 600);
  await render(
    <div style={{ position: "relative", width: "800px", height: "300px" }}>
      <TerminalView isShown session={session} />
    </div>,
  );
  await expect.poll(() => core.openCount(), { timeout: WAIT_MS }).toBe(1);
  core.start();
  core.output(COLORED_OUTPUT);
  await expect
    .poll(() => session.getScreenText(), { timeout: WAIT_MS })
    .toContain("true color");
}

afterEach(async () => {
  await session.dispose();
  core.remove();
});

/**
 * - Draws on a canvas under the policy, so the library writes no style
 *   attribute and no page element
 *
 * @example
 * Input: colored output under `style-src 'self'`
 * Output: a canvas holds the text, there are no rows of the page renderer, and no `style` attribute was blocked
 */
test("terminal draws on a canvas under the window page's policy", async () => {
  await putPolicyOn();
  await drawColored(true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  logger.info("policy_checked", { violationList });
  expect(
    document.querySelectorAll(".xterm-screen canvas").length,
    "the screen is drawn on canvases",
  ).toBeGreaterThan(0);
  expect(
    document.querySelectorAll(".xterm-rows").length,
    "the page renderer is not in use",
  ).toBe(0);
  expect(
    violationList.filter((directive) => directive !== "style-src-elem"),
    "only the library's style elements are blocked, no attribute",
  ).toEqual([]);
});

/**
 * - Draws with the page's own elements when WebGL is not wanted, and gets
 *   the library's styles through constructed style sheets
 *
 * @example
 * Input: red output under `style-src 'self'` with WebGL not allowed
 * Output: the red text has the red of the design and the rows are laid out
 */
test("terminal colors apply through style sheets under the policy", async () => {
  await putPolicyOn();
  violationList.length = 0;
  await drawColored(false);
  await expect
    .poll(() => document.querySelector(".xterm-fg-1") !== null, {
      timeout: WAIT_MS,
    })
    .toBe(true);
  logger.info("rows_checked", { violationList });
  const cell = document.querySelector(".xterm-fg-1");
  const rows = document.querySelector(".xterm-rows span");
  expect(
    cell === null ? "" : getComputedStyle(cell).color,
    "the named red is the red-300 of the design",
  ).toBe("rgb(250, 160, 153)");
  expect(
    rows === null ? "" : getComputedStyle(rows).display,
    "the row rule of the library applies",
  ).toBe("inline-block");
  expect(
    violationList.filter((directive) => directive === "style-src-attr").length,
    "only a true color needs a style attribute, and it is the one thing lost",
  ).toBeGreaterThan(0);
});
