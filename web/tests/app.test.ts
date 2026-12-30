//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { readFile } from "node:fs/promises";

import { expect, test } from "vitest";

import { addIdleTime, type IdlePage } from "../src/app/idle_time";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/app.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Each licence file that ships beside the fonts, with the project it names. */
const LICENCES: readonly { readonly file: string; readonly owner: string }[] = [
  { file: "inter.txt", owner: "The Inter Project Authors" },
  { file: "source-serif-4.txt", owner: "Adobe" },
  { file: "jetbrains-mono.txt", owner: "The JetBrains Mono Project Authors" },
];

//////////////////////////////////////////////////////////////////////
// APP TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the licence of each typeface that the window page loads, from the
 *   folder that Vite copies into the program
 *
 * @example
 * Input: web/public/licenses/inter.txt and the two others
 * Output: licence_read three times, each with the SIL Open Font License
 */
test("each typeface ships with its licence", async () => {
  for (const { file, owner } of LICENCES) {
    const text = await readFile(
      new URL(`../public/licenses/${file}`, import.meta.url),
      "utf8",
    );
    logger.info("licence_read", { file, length: text.length });
    expect(
      text.includes("SIL OPEN FONT LICENSE Version 1.1"),
      `${file} should hold the SIL Open Font License 1.1`,
    ).toBe(true);
    expect(
      text.split("\n")[0]?.includes(owner),
      `${file} should start with the copyright of ${owner}`,
    ).toBe(true);
  }
});

/**
 * - Gives a page without idle time the function that CodeMirror asks for, as in the web view of macOS
 * - Leaves a page alone that has the function, as Chromium does
 *
 * @example
 * Input: a page without requestIdleCallback, then one with it
 * Output: the first runs work with up to 30 ms to use, and the second keeps its own function
 */
test("a page without idle time gets it, and another keeps its own", async () => {
  const page: IdlePage = {};
  addIdleTime(page);
  const remaining = await new Promise<number>((resolve) => {
    page.requestIdleCallback?.((deadline) => {
      resolve(deadline.timeRemaining());
    });
  });
  logger.info("idle_time_given", { remaining });
  expect(remaining, "idle work should have some time").toBeGreaterThan(5);
  expect(remaining, "idle work should stay short").toBeLessThanOrEqual(30);

  let hasRun = false;
  const handle = page.requestIdleCallback?.(() => {
    hasRun = true;
  });
  page.cancelIdleCallback?.(handle ?? 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(hasRun, "cancelled work should not run").toBe(false);

  const ownFunction = (): number => 1;
  const otherPage: IdlePage = { requestIdleCallback: ownFunction };
  addIdleTime(otherPage);
  expect(
    otherPage.requestIdleCallback,
    "a function of the browser should stay",
  ).toBe(ownFunction);
});
