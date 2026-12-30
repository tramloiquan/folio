//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import { countRefusals, type NotebookOutput } from "../src/frame_link";
import { logger as rootLogger } from "../src/sysconf";

import { FOREIGN_HOST, openNotebook, WAIT_MS } from "./notebook_frame_page";

const logger = rootLogger.bind({
  src: "tests/notebook_frame_hostile_ui.test.tsx",
});

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How long a payload gets to run, in milliseconds. */
const PAYLOAD_WAIT_MS = 2_000;

/** What every payload would do: tell the window page that a script ran. */
const PAYLOAD =
  "parent.postMessage({kind:'pwned'},'*');top.postMessage({kind:'pwned'},'*')";

/** An SVG that tries a script, an event, and a picture of the web. */
const HOSTILE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" onload="${PAYLOAD}"><script>${PAYLOAD}</script><image href="https://evil.test/svg.png" width="9" height="9"/><rect width="40" height="20" fill="red"/></svg>`;

/** HTML outputs that try to run a script, load an address, or leave their place. */
const HOSTILE_HTML_LIST = [
  `<div>before<script>${PAYLOAD}</script></div>`,
  `<img src="x.png" onerror="${PAYLOAD}"><b onclick="${PAYLOAD}" onmouseover="${PAYLOAD}">click me</b>`,
  `<a href="javascript:${PAYLOAD}">script link</a><a href="data:text/html,<b>x</b>">data link</a>`,
  `<iframe srcdoc="<scr` +
    `ipt>${PAYLOAD}</scr` +
    `ipt>"></iframe><object data="https://evil.test/a"></object><embed src="https://evil.test/b">`,
  `<style>@import url("https://evil.test/a.css"); body { display: none }</style><link rel="stylesheet" href="https://evil.test/b.css"><base href="https://evil.test/"><p>after style</p>`,
  `<svg onload="${PAYLOAD}"><foreignObject><img src="x" onerror="${PAYLOAD}"></foreignObject></svg><math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=${PAYLOAD}&gt;">`,
  `<form action="https://evil.test/"><input name="q" autofocus onfocus="${PAYLOAD}"><button>Go</button></form>`,
  '<img src="http://evil.test/a.png" alt="web one"><img src="https://evil.test/b.png" srcset="https://evil.test/c.png 2x" alt="web two">',
  '<p style="position:fixed;inset:0" class="nb-block" data-key="forged" id="h-x">styled</p>',
] as const;

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the outputs of the hostile notebook
 *
 * @returns one output for each payload
 * @example
 * Input: hostileOutputs()
 * Output: 9 HTML outputs, an SVG, a JavaScript output, a text, and an error
 */
function hostileOutputs(): NotebookOutput[] {
  const data = (mediaType: string, value: string): NotebookOutput => ({
    type: "data",
    items: [{ mediaType, value }],
  });
  return [
    ...HOSTILE_HTML_LIST.map((html) => data("text/html", html)),
    data("image/svg+xml", HOSTILE_SVG),
    data("application/javascript", PAYLOAD),
    data("text/markdown", `<img src=x onerror="${PAYLOAD}"> **bold**`),
    data("text/latex", `$\\href{javascript:${PAYLOAD}}{x}$`),
    data("image/png", `"onerror="${PAYLOAD}`),
    {
      type: "stream",
      name: "stdout",
      text: `<img src=x onerror="${PAYLOAD}">\x1b]8;;javascript:alert(1)\x07link\x1b]8;;\x07`,
    },
    {
      type: "error",
      name: `<img src=x onerror="${PAYLOAD}">`,
      message: `<script>${PAYLOAD}</script>`,
      traceback: `\x1b[31m<script>${PAYLOAD}</script>`,
    },
  ];
}

//////////////////////////////////////////////////////////////////////
// HOSTILE NOTEBOOK TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A hostile notebook runs nothing and loads nothing, on the origin of its
 *   own as in the program, and on the test page's own host, where the test
 *   can also read what the frame shows
 *
 * @example
 * Input: 16 hostile outputs and a hostile Markdown cell, on both hosts
 * Output: logs hostile_notebook_checked { pwned: 0, unlisted: 0 } twice
 */
test.each([FOREIGN_HOST, null])(
  "a hostile notebook runs nothing on %s",
  { timeout: 60_000 },
  async (host) => {
    let pwnedCount = 0;
    const listen = (event: MessageEvent<unknown>): void => {
      if (JSON.stringify(event.data).includes("pwned")) {
        pwnedCount += 1;
      }
    };
    window.addEventListener("message", listen);
    // The listener must hear a payload that does run, or its silence would prove nothing
    window.postMessage({ kind: "pwned" }, "*");
    await expect
      .poll(() => pwnedCount, { message: "the listener should work" })
      .toBe(1);
    pwnedCount = 0;
    const unlistedBefore = countRefusals().unlisted_kind;
    const open = await openNotebook(host ?? location.hostname);
    open.put("out", {
      type: "outputs",
      outputs: hostileOutputs(),
      hiddenCount: 0,
    });
    open.put("md", {
      type: "markdown",
      text: `# Hi <script>${PAYLOAD}</script>\n\n<img src=x onerror="${PAYLOAD}">\n\n![web three](https://evil.test/d.png)\n\n[md](javascript:${PAYLOAD})`,
      attachments: [
        {
          name: "x",
          mediaType: "image/svg+xml",
          data: btoa(HOSTILE_SVG),
        },
      ],
    });
    await expect
      .poll(() => open.heightMap.size, {
        timeout: WAIT_MS,
        message: "both blocks should be drawn",
      })
      .toBe(2);
    await new Promise((resolve) => setTimeout(resolve, PAYLOAD_WAIT_MS));
    const unlisted = countRefusals().unlisted_kind - unlistedBefore;
    logger.info("hostile_notebook_checked", {
      host,
      pwned: pwnedCount,
      unlisted,
    });
    expect(pwnedCount, "no payload should reach the window page").toBe(0);
    expect(unlisted, "the frame should send no unlisted kind").toBe(0);

    if (host === null) {
      const doc = open.end.element.contentDocument;
      const out = open.blockOf("out");
      const text = out?.textContent ?? "";
      const layer = doc?.querySelector(".nb-layer");
      const eventList = [...(layer?.querySelectorAll("*") ?? [])].filter(
        (element) =>
          element
            .getAttributeNames()
            .some((name) => name.startsWith("on") || name === "srcset"),
      );
      const addressList = [
        ...(layer?.querySelectorAll("[href], [src]") ?? []),
      ].map(
        (element) =>
          element.getAttribute("href") ?? element.getAttribute("src") ?? "",
      );
      const loadList = (
        open.end.element.contentWindow?.performance.getEntriesByType(
          "resource",
        ) ?? []
      )
        .map((entry) => entry.name)
        .filter((name) => name.includes("evil.test"));
      logger.info("hostile_notebook_read", { addressList, loadList });
      expect(
        layer?.querySelectorAll(
          "script, iframe, object, embed, form, link, base, style, foreignObject",
        ).length,
        "no element that runs or loads should be there",
      ).toBe(0);
      expect(eventList.length, "no event attribute should be there").toBe(0);
      expect(
        addressList.filter((address) =>
          /^(?:javascript|https?):/i.test(address),
        ),
        "no script link and no picture of the web should be there",
      ).toEqual([]);
      expect(loadList, "nothing of the web should be asked for").toEqual([]);
      expect(
        out?.querySelectorAll('img[alt="SVG picture"]').length,
        "the SVG should show as a picture",
      ).toBe(1);
      expect(
        text,
        "HTML with a script should say why it is not shown",
      ).toContain(
        "This output needs a script (text/html), and Folio runs no script from a file.",
      );
      expect(text, "JavaScript should say why it is not shown").toContain(
        "This output needs a script (application/javascript)",
      );
      for (const address of [
        "http://evil.test/a.png",
        "https://evil.test/b.png",
      ]) {
        expect(text, "a picture of the web should show its address").toContain(
          address,
        );
      }
      expect(
        doc?.querySelectorAll('.nb-block[data-key="forged"]').length,
        "a file cannot forge a block",
      ).toBe(0);
    }
    open.close();
    window.removeEventListener("message", listen);
  },
);
