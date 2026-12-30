//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import {
  boundZoom,
  buildQueryPattern,
  findMatches,
  foldText,
  stepZoom,
} from "../src/pdf_frame";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/pdf_frame.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The line of the test page that gives the frame Vitest's import wrapper. */
const SHIM_LINE =
  '    <script type="module" src="/tests/fixtures/pdf_frame_shim.ts"></script>\n';

/** A page with accents as characters of their own, a split word, a long gap, and signs that a pattern reads. */
const PAGE_TEXT =
  "La\u0303i sua\u0302\u0301t   ngân hàng\ninter-\nnational (a+b) well-known\nLÃI SUẤT";

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds a query in the text of the test page
 *
 * @param query - the text of the find bar
 * @returns the letters of each match, as the page writes them
 * @example
 * Input: findIn("international")
 * Output: ["inter-\nnational"]
 */
function findIn(query: string): string[] {
  const pattern = buildQueryPattern(query);
  return pattern === null
    ? []
    : findMatches(foldText(PAGE_TEXT), pattern, 100).map(({ start, end }) =>
        PAGE_TEXT.slice(start, end),
      );
}

//////////////////////////////////////////////////////////////////////
// PDF FRAME TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Find reads a page as a person does: it ignores letter case, the way an
 *   accent is stored, the length of a gap, and a word that a line end splits,
 *   and takes every sign of the query as it is
 *
 * @example
 * Input: "lãi suất", "international", "(a+b)", "well-known", "wellknown", and "  "
 * Output: logs page_searched with the matches as the page writes them
 */
test("find reads the text of a page as a person does", () => {
  const found = {
    accents: findIn("lãi suất").map((text) => text.normalize("NFC")),
    gap: findIn("suất ngân"),
    split: findIn("international law").length + findIn("international").length,
    signs: findIn("(a+b)"),
    hyphen: findIn("well-known"),
    joined: findIn("wellknown"),
    blank: findIn("  "),
  };
  logger.info("page_searched", { found });

  expect(found.accents, "both ways to store an accent should match").toEqual([
    "Lãi suất",
    "LÃI SUẤT",
  ]);
  expect(found.gap.length, "a long gap should count as one space").toBe(1);
  expect(found.split, "a word split by a line end should be found").toBe(1);
  expect(found.signs, "a sign should stand for itself").toEqual(["(a+b)"]);
  expect(found.hyphen, "a real hyphen should be found").toEqual(["well-known"]);
  expect(found.joined, "a real hyphen should not be left out").toEqual([]);
  expect(found.blank, "a blank query should find nothing").toEqual([]);
});

/**
 * - Zoom goes to the next stop from any value, and stays inside its limits
 *
 * @example
 * Input: 137 in and out, 500 in, 25 out, and a fitted zoom of 812
 * Output: logs zoom_stepped with 150, 125, 500, 25, and 500
 */
test("zoom goes from stop to stop inside its limits", () => {
  const zoomList = [
    stepZoom(137, "in"),
    stepZoom(137, "out"),
    stepZoom(500, "in"),
    stepZoom(25, "out"),
    boundZoom(812),
  ];
  logger.info("zoom_stepped", { zoomList });
  expect(zoomList, "each zoom should be the next stop or the limit").toEqual([
    150, 125, 500, 25, 500,
  ]);
});

/**
 * - The page that the browser tests load is the real frame page with one more
 *   line, so the tests run under the real content policy, which allows no code
 *   from text, no WebAssembly, and no request
 *
 * @example
 * Input: pdf_frame.html and tests/fixtures/pdf_frame_fixture.html
 * Output: the same text once the shim line is taken out
 */
test("the pdf frame page is strict and the test page is the same page", () => {
  const real = readFileSync("pdf_frame.html", "utf8");
  const fixture = readFileSync("tests/fixtures/pdf_frame_fixture.html", "utf8");
  logger.info("frame_page_read", { chars: real.length });

  expect(fixture, "the test page should load the shim").toContain(SHIM_LINE);
  expect(
    fixture.replace(SHIM_LINE, ""),
    "the test page should otherwise be the real page",
  ).toBe(real);
  expect(real, "the page should carry its content policy").toContain(
    "default-src 'none'; script-src 'self'; style-src",
  );
  expect(real, "the policy should allow no code from text").not.toMatch(
    /unsafe-eval|connect-src|worker-src/,
  );
});
