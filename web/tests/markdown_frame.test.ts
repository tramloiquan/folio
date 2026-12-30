//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { renderMarkdown } from "../src/markdown_frame";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/markdown_frame.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The line of the test page that gives the frame Vitest's import wrapper. */
const SHIM_LINE =
  '    <script type="module" src="/tests/fixtures/vitest_import_shim.ts"></script>\n';

/** A text with each kind of content the page draws, in English and Vietnamese. */
const RICH_TEXT = [
  "# Sổ tay Folio",
  "",
  "Giá **cổ phiếu** tăng, và $E = mc^2$ vẫn đúng; $5 and $10 stay money.",
  "",
  "## Tiếng Việt & bảng",
  "",
  "| Mã | Giá |",
  "|:---|---:|",
  "| VNM | 61,200 |",
  "",
  "- [x] done",
  "- [ ] open",
  "",
  "```rust",
  "fn main() {}",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  A --> B",
  "```",
  "",
  "$$",
  "\\int_0^1 x\\,dx",
  "$$",
  "",
  "![Bản đồ](<hình/bản đồ.png>)",
  "",
  "## Tiếng Việt & bảng",
].join("\n");

//////////////////////////////////////////////////////////////////////
// MARKDOWN FRAME TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A text with a code block, a table, a diagram, a formula, and a picture
 *   renders each as the holder or element the page draws, with line numbers
 *   and anchors, and tells which libraries the page needs
 *
 * @example
 * Input: RICH_TEXT
 * Output: rendered_markdown with has_code, has_diagram, and has_formula true
 */
test("renders all five kinds of content with lines and anchors", () => {
  const rendered = renderMarkdown(RICH_TEXT);
  logger.info("rendered_markdown", {
    chars: rendered.html.length,
    hasCode: rendered.hasCode,
    hasDiagram: rendered.hasDiagram,
    hasFormula: rendered.hasFormula,
  });
  const html = rendered.html;

  expect(rendered.hasCode, "a rust block needs the code colors").toBe(true);
  expect(rendered.hasDiagram, "a mermaid block needs Mermaid").toBe(true);
  expect(rendered.hasFormula, "a $ formula needs KaTeX").toBe(true);
  expect(html, "a first heading 1 should stand on the title band").toMatch(
    /^<header class="title-band" data-line="1">\n<h1 data-line="1" id="h-sổ-tay-folio">/,
  );
  expect(html, "a repeated heading should get a second anchor").toContain(
    'id="h-tiếng-việt--bảng-1"',
  );
  expect(html, "a table cell should keep its alignment as a class").toContain(
    '<td class="align-right">61,200</td>',
  );
  expect(html, "a table should sit in a box that scrolls").toContain(
    '<div class="table-box" data-line="7"><table>',
  );
  expect(html, "a task should show a box that cannot be clicked").toContain(
    '<li class="task" data-line="11"><input type="checkbox" disabled checked>done',
  );
  expect(html, "a task list should carry its class").toContain(
    '<ul class="task-list" data-line="11">',
  );
  expect(html, "code should sit in a box with its language name").toContain(
    '<div class="code-box" data-line="14"><div class="code-lang">rust</div><pre><code data-lang="rust">fn main() {}</code></pre></div>',
  );
  expect(html, "a diagram should keep its source as text").toContain(
    '<div class="diagram" data-line="18" data-diagram="">flowchart LR\n  A --&gt; B</div>',
  );
  expect(html, "a formula inside a line should be a holder").toContain(
    '<span class="formula" data-formula="inline">E = mc^2</span>',
  );
  expect(html, "a formula on its own lines should be a holder").toContain(
    '<div class="formula-box" data-line="23"><span class="formula" data-formula="block">\\int_0^1 x\\,dx</span></div>',
  );
  expect(html, "money should stay text").toContain("$5 and $10 stay money");
  expect(html, "a picture should keep its path").toContain(
    '<img src="h%C3%ACnh/b%E1%BA%A3n%20%C4%91%E1%BB%93.png" alt="Bản đồ">',
  );
});

/**
 * - The language of the page and of each part that differs is named, so only
 *   English is hyphenated, and a long name may break after its signs
 *
 * @example
 * Input: an English page with a Vietnamese item, and a Vietnamese page with an English one
 * Output: languages_named with "en" and "vi", and lang on the two items alone
 */
test("names the language of each part and the breaks of long words", () => {
  const english = "The bank kept the rate for the whole of the year";
  const vietnamese = "Ngân hàng giữ lãi suất điều hành trong cả năm";
  const german =
    "Umsatz und Gewinn wuchsen im letzten Jahr deutlich schneller als viele Anleger zuvor erwartet hatten";
  const englishPage = renderMarkdown(
    `${english}.\n\n${english} again.\n\n- ${vietnamese}\n  - ${english}\n- Cash flow\n\n${german}`,
  );
  const vietnamesePage = renderMarkdown(
    `${vietnamese}.\n\n${vietnamese}.\n\n- ${english}\n- Tiền`,
  );
  logger.info("languages_named", {
    english: englishPage.html,
    vietnamese: vietnamesePage.html,
  });
  expect(englishPage.language, "the page is English").toBe("en");
  expect(vietnamesePage.language, "the page is Vietnamese").toBe("vi");
  expect(englishPage.html, "a Vietnamese item says so").toContain(
    `<li data-line="5" lang="vi">${vietnamese}`,
  );
  expect(englishPage.html, "an English item under it too").toContain(
    `<li data-line="6" lang="en">${english}`,
  );
  expect(englishPage.html, "a short item is as its page").toContain(
    '<li data-line="7">Cash flow',
  );
  expect(englishPage.html, "a third language is none of the two").toContain(
    `<p data-line="9" lang="">${german}`,
  );
  expect(vietnamesePage.html, "an English item says so").toContain(
    `<li data-line="5" lang="en">${english}`,
  );
  expect(
    renderMarkdown("The syllable nghie\u0302ng of the word").language,
    "marks apart from their letters would make a syllable too long",
  ).not.toBe("en");

  const { html } = renderMarkdown(
    "See `docs/part00_requirement.md`, `36,872.05`, `a/b`, https://example.com/one/two and either/or/neither.",
  );
  logger.info("breaks_placed", { html });
  expect(html, "a path breaks after its signs").toContain(
    "<code>docs/<wbr>part00_<wbr>requirement.md</code>",
  );
  expect(html, "a number stays whole").toContain("<code>36,872.05</code>");
  expect(html, "a short word stays whole").toContain("<code>a/b</code>");
  expect(html, "an address breaks, and is of no language").toContain(
    'lang="">https://<wbr>example.<wbr>com/<wbr>one/<wbr>two</a>',
  );
});

/**
 * - Raw HTML of the file passes the renderer as it is written, so the
 *   cleaning is the one place that removes a script, and a `javascript:` link
 *   never becomes a link
 *
 * @example
 * Input: a script tag, an event attribute, and a javascript: link
 * Output: the script stays in the HTML for the cleaning, and the link stays text
 */
test("hands raw html to the cleaning and never links javascript", () => {
  const rendered = renderMarkdown(
    '<script>alert(1)</script>\n\n<p onclick="x()">raw</p>\n\n[click](javascript:alert(1))',
  );
  logger.info("rendered_hostile", { html: rendered.html });

  expect(rendered.html, "raw HTML should reach the cleaning").toContain(
    "<script>alert(1)</script>",
  );
  expect(rendered.html, "a javascript: link should stay text").toContain(
    "[click](javascript:alert(1))",
  );
  expect(rendered.hasCode, "no library is needed").toBe(false);
});

/**
 * - The page the browser tests load is the real frame page with one more
 *   line, the module that gives it Vitest's import wrapper, so the tests run
 *   the real content policy and the real entry
 *
 * @example
 * Input: markdown_frame.html and tests/fixtures/markdown_frame_fixture.html
 * Output: the same text once the shim line is taken out
 */
test("the test page of the frame is the real page plus the import shim", () => {
  const real = readFileSync("markdown_frame.html", "utf8");
  const fixture = readFileSync(
    "tests/fixtures/markdown_frame_fixture.html",
    "utf8",
  );
  logger.info("frame_pages_read", {
    realChars: real.length,
    fixtureChars: fixture.length,
  });

  expect(fixture, "the test page should load the shim").toContain(SHIM_LINE);
  expect(
    fixture.replace(SHIM_LINE, ""),
    "the test page should otherwise be the real page",
  ).toBe(real);
  expect(real, "the real page should carry its content policy").toContain(
    "default-src 'none'; script-src 'self'",
  );
});

/**
 * - A page is split into its blocks, so its top can be drawn first; HTML that
 *   opens in one block and closes in another keeps them together, and HTML that
 *   does not add up keeps the page whole
 *
 * @example
 * Input: a title and two paragraphs, the same with <details> around the first, and with a lone </div>
 * Output: pieces_listed with 3, 3, and 1 pieces
 */
test("a page splits only where no element stays open", () => {
  const counts = {
    plain: renderMarkdown("# A\n\nb\n\n- c\n- d").pieces.length,
    folded: renderMarkdown(
      "# A\n\n<details>\n\nb **c**\n\n- d\n\n</details>\n\ne <br> f",
    ).pieces.length,
    kept: renderMarkdown("a <kbd>b</kbd>\n\nc <!-- <b> --> d").pieces.length,
    leaking: renderMarkdown("a <b>b\n\nc\n\nd").pieces.length,
    crossed: renderMarkdown("a\n\n</div>\n\nb\n\n<div>").pieces.length,
    heading: renderMarkdown("a\n\n<h2>b</h2>\n\nc").pieces.length,
  };
  logger.info("pieces_listed", counts);
  expect(counts).toEqual({
    plain: 3,
    folded: 3,
    kept: 2,
    leaking: 1,
    crossed: 1,
    heading: 1,
  });
  const rendered = renderMarkdown(RICH_TEXT);
  expect(
    rendered.pieces.join(""),
    "the pieces should hold the whole page",
  ).toBe(rendered.html);
  expect(rendered.headingHtml, "the headings should come alone").toContain(
    'id="h-tiếng-việt--bảng"',
  );
});
