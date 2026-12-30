//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import type { NotebookOutput } from "../src/frame_link";
import { logger as rootLogger } from "../src/sysconf";

import {
  openNotebook,
  type OpenNotebook,
  WAIT_MS,
} from "./notebook_frame_page";

const logger = rootLogger.bind({ src: "tests/notebook_frame_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The time each test may take, in milliseconds. */
const TEST_MS = 60_000;

/** A Markdown cell with everything the page draws, a picture of the folder, and an attached one. */
const MARKDOWN_TEXT = [
  "# Daily prices",
  "",
  "Loads `prices.parquet`, per [the guide](guide.md) and $E = mc^2$.",
  "",
  "| Code | Price |",
  "|:---|---:|",
  "| VNM | 61,200 |",
  "",
  "```python",
  "def load(path): return 42",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "```",
  "",
  "![Folder](pictures/map.png) ![Attached](attachment:sketch%20one.png)",
].join("\n");

/** An SVG as matplotlib writes one, without its name space. */
const SVG_TEXT =
  '<svg width="40" height="20" viewBox="0 0 40 20"><rect width="40" height="20" fill="red"/></svg>';

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a small picture with a canvas, as base64 text
 *
 * @param type - its media type
 * @returns the base64 text
 * @example
 * Input: await pictureText("image/png")
 * Output: "iVBORw0KGgo..."
 */
function pictureText(type: "image/png" | "image/jpeg"): string {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 32;
  canvas.getContext("2d")?.fillRect(0, 0, 64, 32);
  return canvas.toDataURL(type).replace(/^data:[^,]*,/, "");
}

/**
 * - Waits until a block shows a text
 *
 * @param open - the open notebook
 * @param key - the key of the block
 * @param text - the text it should show
 * @example
 * Input: await waitForText(open, "a", "42")
 * Output: the block "a" shows 42
 */
async function waitForText(
  open: OpenNotebook,
  key: string,
  text: string,
): Promise<void> {
  await expect
    .poll(() => open.blockOf(key)?.textContent ?? "", {
      timeout: WAIT_MS,
      message: `the block ${key} should show ${text.slice(0, 40)}`,
    })
    .toContain(text);
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK FRAME TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A Markdown cell and an output of every kind draw as the design says, and
 *   the frame reports a height for each block
 *
 * @example
 * Input: a rich Markdown cell, and text, warnings, an error, a table, a PNG, a JPEG, an SVG, a formula, a Plotly figure, and a widget
 * Output: logs every_kind_drawn with three pictures, one table, and one formula
 */
test(
  "the notebook frame draws every kind of block",
  { timeout: TEST_MS },
  async () => {
    const open = await openNotebook();
    const data = (mediaType: string, value: string): NotebookOutput => ({
      type: "data",
      items: [
        { mediaType, value },
        { mediaType: "text/plain", value: "<Figure>" },
      ],
    });
    open.put("md", {
      type: "markdown",
      text: MARKDOWN_TEXT,
      attachments: [
        {
          name: "sketch one.png",
          mediaType: "image/png",
          data: pictureText("image/png"),
        },
      ],
    });
    open.put("out", {
      type: "outputs",
      hiddenCount: 2,
      outputs: [
        { type: "stream", name: "stdout", text: "plain <b>text</b>\n" },
        { type: "stream", name: "stderr", text: "careful\n" },
        {
          type: "error",
          name: "KeyError",
          message: "'close'",
          traceback: "\x1b[0;31mKeyError\x1b[0m at line 3",
        },
        data(
          "text/html",
          '<style scoped>.x{}</style><table border="1"><thead><tr><th></th><th>close</th></tr></thead><tbody><tr><th>0</th><td>41.2</td></tr></tbody></table>',
        ),
        data("image/png", pictureText("image/png")),
        data("image/jpeg", pictureText("image/jpeg")),
        data("image/svg+xml", SVG_TEXT),
        data("text/latex", "\\frac{a}{b}"),
        {
          type: "data",
          items: [
            { mediaType: "application/vnd.plotly.v1+json", value: "" },
            { mediaType: "image/png", value: pictureText("image/png") },
          ],
        },
        {
          type: "data",
          items: [
            {
              mediaType: "application/vnd.jupyter.widget-view+json",
              value: "",
            },
          ],
        },
        data("image/png", "bm90IGEgcGljdHVyZQ=="),
      ],
    });
    await waitForText(open, "md", "Daily prices");
    await expect
      .poll(
        () => ({
          pictures: [
            ...(open
              .blockOf("out")
              ?.querySelectorAll<HTMLImageElement>("img.nb-picture") ?? []),
          ].filter((image) => image.naturalWidth > 0).length,
          formula: open.blockOf("out")?.querySelector(".katex") !== null,
          colored: open.blockOf("md")?.querySelector(".cp-keyword") !== null,
          asked: open.heardList.some(
            (message) => message.kind === "image_wanted",
          ),
          damaged: open.blockOf("out")?.textContent.includes("damaged"),
        }),
        { timeout: WAIT_MS, message: "the late parts should be drawn" },
      )
      .toEqual({
        pictures: 4,
        formula: true,
        colored: true,
        asked: true,
        damaged: true,
      });
    const wanted = open.heardList.find(
      (message) => message.kind === "image_wanted",
    );
    open.end.send({ kind: "image_missing", id: wanted?.id ?? 0 });
    await waitForText(open, "md", "This picture is not in the folder");

    const md = open.blockOf("md");
    const out = open.blockOf("out");
    const text = out?.textContent ?? "";
    logger.info("every_kind_drawn", {
      heights: [...open.heightMap],
      chars: text.length,
    });
    expect(
      md?.querySelector(".title-band"),
      "a cell has no title band",
    ).toBeNull();
    expect(
      md?.querySelector('code[data-lang="mermaid"]'),
      "a diagram block stays code",
    ).not.toBeNull();
    expect(
      md?.querySelector('img[alt="Attached"]')?.getAttribute("src") ?? "",
      "the attached picture is drawn from its data",
    ).toMatch(/^data:image\/png;base64,/);
    expect(text, "markup in a text shows as written").toContain(
      "plain <b>text</b>",
    );
    expect(text, "hidden outputs are counted").toContain(
      "2 earlier outputs are not shown",
    );
    expect(
      out?.querySelector('[data-stream="stderr"]')?.textContent,
      "a warning has its bar",
    ).toBe("careful");
    expect(
      out?.querySelector(".nb-error-title")?.textContent,
      "an error names itself",
    ).toBe("KeyError: 'close'");
    expect(
      out?.querySelector(".ansi-red")?.textContent,
      "a color of the traceback is a class",
    ).toBe("KeyError");
    expect(
      out?.querySelectorAll(".table-box > table").length,
      "a table stands in a box that scrolls",
    ).toBe(1);
    expect(text, "a widget alone says why it is not shown").toContain(
      "This output needs a script (application/vnd.jupyter.widget-view+json), and Folio runs no script from a file.",
    );
    expect(open.heightMap.get("md"), "the cell has a height").toBeGreaterThan(
      200,
    );
    expect(open.heightMap.get("out"), "the outputs have a height").toBe(
      Math.ceil(out?.getBoundingClientRect().height ?? 0),
    );
    open.close();
  },
);

/**
 * - Outputs that come one by one show one by one, and 100,000 lines leave
 *   the last 5,000 with the count of the others
 *
 * @example
 * Input: 20 lines in 20 messages, then 100,000 lines in 10 messages
 * Output: logs live_output_drawn with the time until the last line shows
 */
test(
  "the notebook frame shows live output and bounds it",
  { timeout: TEST_MS },
  async () => {
    const open = await openNotebook();
    const append = (key: string, text: string): void => {
      open.end.send({
        kind: "append_output",
        key,
        output: { type: "stream", name: "stdout", text },
      });
    };
    open.put("few", { type: "outputs", outputs: [], hiddenCount: 0 });
    for (let index = 1; index <= 20; index += 1) {
      append("few", `step ${String(index)}\n`);
    }
    await waitForText(open, "few", "step 20");
    const fewLines = open.blockOf("few")?.textContent.split("\n").length;

    open.put("many", { type: "outputs", outputs: [], hiddenCount: 0 });
    await waitForText(open, "few", "step 20");
    const startMs = performance.now();
    for (let piece = 0; piece < 10; piece += 1) {
      append(
        "many",
        Array.from(
          { length: 10_000 },
          (_line, index) => `line ${String(piece * 10_000 + index)}\n`,
        ).join(""),
      );
    }
    await waitForText(open, "many", "line 99999");
    const text = open.blockOf("many")?.textContent ?? "";
    logger.info("live_output_drawn", {
      fewLines,
      ms: Math.round(performance.now() - startMs),
    });
    expect(fewLines, "each of the 20 lines should show").toBe(20);
    expect(text, "the hidden lines should be counted").toContain(
      "95,000 earlier lines are not shown",
    );
    expect(text, "an early line should be gone").not.toContain("line 94999\n");
    open.close();
  },
);

/**
 * - Of 1,500 blocks only those near the view are drawn, each has a height at
 *   once, and after a jump to the end the first ones are empty again with
 *   their height held
 *
 * @example
 * Input: 1,500 blocks of 12 lines, a view at the top, then at the end
 * Output: logs near_blocks_drawn with fewer than 40 drawn blocks both times
 */
test(
  "the notebook frame draws only the blocks near the view",
  { timeout: TEST_MS },
  async () => {
    const open = await openNotebook();
    const drawnCount = (): number =>
      open.end.element.contentDocument?.querySelectorAll(".nb-block").length ??
      0;
    for (let index = 0; index < 1_500; index += 1) {
      open.put(`b${String(index)}`, {
        type: "outputs",
        hiddenCount: 0,
        outputs: [
          {
            type: "stream",
            name: "stdout",
            text: `block ${String(index)}\n`.repeat(12),
          },
        ],
      });
    }
    await waitForText(open, "b0", "block 0");
    const firstCount = drawnCount();
    const firstHeight = open.heightMap.get("b0");
    open.end.send({
      kind: "set_view",
      top: open.topOf("b1499") - 400,
      height: 600,
    });
    await waitForText(open, "b1499", "block 1499");
    const lastCount = drawnCount();
    logger.info("near_blocks_drawn", { firstCount, lastCount, firstHeight });
    expect(open.heightMap.size, "every block should have a height").toBe(1_500);
    expect(firstCount, "few blocks are drawn at the top").toBeLessThan(40);
    expect(lastCount, "few blocks are drawn at the end").toBeLessThan(40);
    expect(
      open.blockOf("b0"),
      "the first block should be empty again",
    ).toBeNull();
    expect(open.heightMap.get("b0"), "its height should be held").toBe(
      firstHeight,
    );
    open.close();
  },
);

/**
 * - A click names its block, a double click says so, and a link sends its
 *   target and never the block
 *
 * @example
 * Input: a click on an output, a double click on a Markdown cell, and a click on its link
 * Output: logs clicks_heard with cell_clicked twice and link_clicked once
 */
test(
  "the notebook frame reports clicks and links",
  { timeout: TEST_MS },
  async () => {
    const open = await openNotebook();
    open.put("md", {
      type: "markdown",
      text: "Read [the guide](guide.md#top) first.",
      attachments: [],
    });
    open.put("out", {
      type: "outputs",
      outputs: [{ type: "stream", name: "stdout", text: "42\n" }],
      hiddenCount: 0,
    });
    await waitForText(open, "md", "guide");
    await waitForText(open, "out", "42");
    open.blockOf("out")?.querySelector("pre")?.click();
    open
      .blockOf("md")
      ?.querySelector("p")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    open.blockOf("md")?.querySelector("a")?.click();
    await expect
      .poll(() => open.heardList.some(({ kind }) => kind === "link_clicked"), {
        timeout: WAIT_MS,
        message: "the link should be reported",
      })
      .toBe(true);
    const clickList = open.heardList.filter(
      ({ kind }) => kind === "cell_clicked" || kind === "link_clicked",
    );
    logger.info("clicks_heard", { clickList });
    expect(clickList, "each click should name its place once").toEqual([
      {
        kind: "cell_clicked",
        key: "out",
        isDouble: false,
        hasSelection: false,
        isInBox: false,
      },
      {
        kind: "cell_clicked",
        key: "md",
        isDouble: true,
        hasSelection: false,
        isInBox: false,
      },
      { kind: "link_clicked", target: "guide.md#top" },
    ]);
    open.close();
  },
);
