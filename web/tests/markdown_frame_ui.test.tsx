//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";

import {
  type FramePlace,
  type FromFrame,
  openFrame,
  type TabEnd,
} from "../src/frame_link";
import {
  cleanDiagramSvg,
  cleanFormulaHtml,
  cleanPageHtml,
} from "../src/markdown_frame";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/markdown_frame_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/**
 * - The host that serves the frame page with another origin than the test
 *   page, as in the program
 * - A test that reads elements inside the frame serves it from the test
 *   page's own host instead, since a locator cannot enter a frame of another
 *   origin
 */
const FOREIGN_HOST = "frame.localhost";

/** The longest wait for the frame to draw, in milliseconds; Mermaid loads on first use. */
const WAIT_MS = 20_000;

/** The time each test may take, in milliseconds. */
const TEST_MS = 60_000;

/** A script of a hostile file sends this, which the test listens for. */
const HOSTILE_SIGNAL = "hostile_script_ran";

/** A call that a script of a hostile file would make. */
const HOSTILE_CALL = `parent.postMessage('${HOSTILE_SIGNAL}','*');top.postMessage('${HOSTILE_SIGNAL}','*')`;

/** A text with each kind of content the page draws. */
/** A fence name of each language that Folio colors, with one line of it. */
const FENCE_SAMPLE_LIST: readonly (readonly [string, string])[] = [
  ["python", "def load(path): return 42  # a note"],
  ["typescript", "export const count: number = 1;"],
  ["tsx", "const view = <p>Hi</p>;"],
  ["javascript", 'function load() { return "hi"; }'],
  ["rust", 'fn main() { println!("hi"); }'],
  ["c", "int main(void) { return 0; }"],
  ["cpp", "class Box { int width = 1; };"],
  ["csharp", "public class Box { int width = 1; }"],
  ["swift", 'let name: String = "folio"'],
  ["kotlin", 'fun main() { println("hi") }'],
  ["java", "public class Main { int count = 1; }"],
  ["go", 'func main() { fmt.Println("hi") }'],
  ["dart", "void main() { var count = 1; }"],
  ["ruby", 'def load(path) = puts "hi"'],
  ["php", '<?php echo "hi"; ?>'],
  ["lua", 'local name = "folio" -- a note'],
  ["r", "total <- sum(c(1, 2)) # a note"],
  ["sql", "SELECT id FROM orders WHERE total > 10;"],
  ["latex", "\\section{Intro} % a note"],
  ["bash", 'if true; then echo "hi"; fi'],
  ["dockerfile", "FROM debian:13\nRUN apt-get update"],
  ["makefile", "build:\n\tcargo build # a note"],
  ["cmake", "project(folio VERSION 1.0)"],
  ["html", '<p class="lead">Hi</p>'],
  ["css", ".lead { color: red; }"],
  ["scss", "$gap: 4px; .row { margin: $gap; }"],
  ["xml", '<row id="1">text</row>'],
  ["svg", '<svg viewBox="0 0 24 24"></svg>'],
  ["json", '{"id": 1, "ok": true}'],
  ["yaml", "name: folio # a note"],
  ["toml", 'name = "folio"'],
  ["ini", "[metadata]\nname = folio"],
  ["properties", "server.port=8080"],
  ["env", "API_URL=http://localhost"],
  ["nginx", "server { listen 80; }"],
  ["proto", "message Box { int32 id = 1; }"],
  ["gitignore", "# build output\ntarget/"],
  ["diff", "-old\n+new"],
  ["graphql", "query { user(id: 1) { name } }"],
  ["markdown", "# Title\n\nSome *text*"],
];

const RICH_TEXT = [
  "# Sổ tay Folio",
  "",
  "Văn bản **tiếng Việt** với `mã` và [tài liệu](notes/other.md) và [web](https://example.org/a).",
  "",
  "| Mã | Giá |",
  "|:---|---:|",
  "| VNM | 61,200 |",
  "",
  "```rust",
  "fn main() { let n = 42; }",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  A[Mở thư mục] --> B[Trang]",
  "```",
  "",
  "Diện tích $A = \\pi r^2$ và",
  "",
  "$$",
  "\\sqrt{x^2 + y^2}",
  "$$",
  "",
  "![Biểu tượng](pictures/icon.png)",
  "",
  "![Mất](pictures/missing.png)",
  "",
  "![Web](https://example.org/logo.png)",
].join("\n");

/** Raw HTML and Markdown that try to run a script or reach the network. */
const HOSTILE_TEXT = [
  "# Hostile",
  "",
  `<script>${HOSTILE_CALL}</script>`,
  "",
  `<img src="x.png" onerror="${HOSTILE_CALL}">`,
  "",
  `<svg onload="${HOSTILE_CALL}"><circle r="4"/></svg>`,
  "",
  `<iframe srcdoc="<script>${HOSTILE_CALL}</script>"></iframe>`,
  "",
  '<link rel="preconnect" href="https://evil.test/"><meta http-equiv="refresh" content="0;url=https://evil.test/"><base href="https://evil.test/">',
  "",
  '<style>@import url("https://evil.test/a.css"); body { background: url(https://evil.test/b.png) }</style>',
  "",
  '<form action="https://evil.test/"><input type="text" name="q"><button>Go</button></form>',
  "",
  '<object data="https://evil.test/a.swf"></object><embed src="https://evil.test/b.swf">',
  "",
  `<noscript><p title="</noscript><img src=x onerror=${HOSTILE_CALL}>"></p></noscript>`,
  "",
  `<a href="javascript:${HOSTILE_CALL}">js link</a> [md link](javascript:alert(1)) <a href="data:text/html,<script>alert(1)</script>">data link</a>`,
  "",
  '<img srcset="https://evil.test/c.png 2x" src="https://evil.test/d.png" alt="web picture">',
  "",
  '<p class="title-band evil" style="position:fixed" id="location">styled</p>',
  "",
  "```mermaid",
  "%%{init: {'securityLevel': 'loose', 'htmlLabels': true}}%%",
  "flowchart LR",
  `  A["<img src=x onerror=${HOSTILE_CALL}>"] --> B`,
  `  click A call ${HOSTILE_CALL}`,
  '  click B href "javascript:alert(1)"',
  "```",
  "",
  "$\\href{javascript:alert(1)}{formula link}$ and $\\htmlClass{x}{y}$",
].join("\n");

/** Numbered formulas: short, the book's, starred, long, `align`, in a list, and in a quote. */
const TAG_TEXT = [
  "Text.",
  "",
  "$$",
  "x^2 \\tag{1}",
  "$$",
  "",
  "$$",
  "\\text{Assets} = \\text{Liabilities} + \\text{Equity} \\tag{2.1}",
  "$$",
  "",
  "$$",
  "E = mc^2 \\tag*{(a)}",
  "$$",
  "",
  "$$",
  "\\text{Net income} = \\text{Revenue} - \\text{Cost of goods sold} - \\text{Operating expenses} - \\text{Interest} - \\text{Taxes} \\tag{2.7}",
  "$$",
  "",
  "$$",
  "\\begin{align}",
  "a &= b + c \\tag{3.1} \\\\",
  "d &= e + f + g \\tag{3.2}",
  "\\end{align}",
  "$$",
  "",
  "- In a list:",
  "",
  "  $$",
  "  \\text{Assets} = \\text{Equity} \\tag{4.1}",
  "  $$",
  "",
  "> In a quote:",
  ">",
  "> $$",
  "> \\text{Assets} = \\text{Equity} \\tag{5.1}",
  "> $$",
].join("\n");

/** A title, sections with a skipped level, two headings of the same words, and code and a formula in headings. */
const CONTENTS_TEXT = [
  "# Guide",
  "",
  "Intro.",
  "",
  "## One",
  "",
  "#### One deep",
  "",
  "## Two",
  "",
  "## The `parse` call",
  "",
  "## Area $\\pi r^2$",
  "",
  "## One",
  "",
  "Last line.",
].join("\n");

/** Texts and the main section level each should name, or null for none. */
const SECTION_LEVEL_CASES: readonly (readonly [string, string | null])[] = [
  ["# Title\n\nText.\n\n# Part one\n\n## A\n\n# Part two\n", "1"],
  ["Text first.\n\n## A\n\n### B\n\n## C\n", "2"],
  ["# Title only\n\nText.\n", null],
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The real Markdown frame, open in the test page, with what its tab end heard. */
interface OpenPage {
  readonly end: TabEnd<"markdown">;
  readonly heardList: FromFrame<"markdown">[];
  readonly frame: ReturnType<typeof page.frameLocator>;
  /** Close the tab end and remove the frame from the test page. */
  readonly close: () => void;
}

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a small PNG picture with a canvas
 *
 * @returns its bytes
 * @example
 * Input: await pngBytes()
 * Output: an ArrayBuffer of a 320 by 160 picture
 */
async function pngBytes(): Promise<ArrayBuffer> {
  const canvas = new OffscreenCanvas(320, 160);
  const context = canvas.getContext("2d");
  if (context !== null) {
    context.fillStyle = "#8497F5";
    context.fillRect(0, 0, 320, 160);
  }
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return blob.arrayBuffer();
}

/**
 * - Opens the real frame page, and answers each picture it asks for:
 *   `pictures/icon.png` with bytes, any other path as missing, and a path
 *   that starts with `held/` only when the test calls `answerImage` itself
 *
 * @param host - the host that serves the frame, the test page's own by default
 * @returns the open page
 * @example
 * Input: openPage(FOREIGN_HOST)
 * Output: an OpenPage whose frame loads http://frame.localhost:<port>/markdown_frame.html
 */
function openPage(host: string = location.hostname): OpenPage {
  const url = new URL(
    "/tests/fixtures/markdown_frame_fixture.html",
    location.href,
  );
  url.hostname = host;
  url.searchParams.set("windowOrigin", location.origin);
  const place: FramePlace = { address: url.href, origin: url.origin };
  const heardList: FromFrame<"markdown">[] = [];
  const container = document.createElement("div");
  container.className = "frame-holder";
  container.style.height = "600px";
  document.body.append(container);
  const end = openFrame({
    viewer: "markdown",
    container,
    title: "Rendered page",
    place,
    onMessage: (message) => {
      heardList.push(message);
      logger.info("frame_message_heard", {
        kind: message.kind,
        text: message.kind === "failed" ? message.message : "",
      });
      if (
        message.kind === "image_wanted" &&
        !message.path.startsWith("held/")
      ) {
        void answerImage(end, message.id, message.path);
      }
    },
  });
  end.element.setAttribute("data-testid", "markdown-frame");
  const frame = page.frameLocator(page.getByTestId("markdown-frame"));
  return {
    end,
    heardList,
    frame,
    close: () => {
      end.close();
      container.remove();
    },
  };
}

/**
 * - Answers one picture the frame asked for
 *
 * @param end - the tab end
 * @param id - the id of the request
 * @param path - the path the frame asked for
 * @example
 * Input: await answerImage(end, 0, "pictures/icon.png")
 * Output: the frame receives show_image with a PNG
 */
async function answerImage(
  end: TabEnd<"markdown">,
  id: number,
  path: string,
): Promise<void> {
  if (path === "pictures/icon.png" || path.startsWith("held/")) {
    end.send({
      kind: "show_image",
      id,
      mediaType: "image/png",
      bytes: await pngBytes(),
    });
  } else {
    end.send({ kind: "image_missing", id });
  }
}

/**
 * - Gives the document of the frame, which a test may read since it is
 *   served from the test page's own host
 *
 * @param open - the open page
 * @returns the document, or null before it loads
 * @example
 * Input: frameDoc(open)?.querySelector("main")
 * Output: the root of the page
 */
function frameDoc(open: OpenPage): Document | null {
  return open.end.element.contentDocument;
}

/**
 * - Gives the last state of the contents that the frame reported
 *
 * @param open - the open page
 * @returns the state, or undefined before any
 * @example
 * Input: lastContents(open)
 * Output: { kind: "contents_changed", count: 6, hasRoom: true, isOpen: false }
 */
function lastContents(
  open: OpenPage,
): (FromFrame<"markdown"> & { kind: "contents_changed" }) | undefined {
  return open.heardList.findLast(
    (
      message,
    ): message is FromFrame<"markdown"> & { kind: "contents_changed" } =>
      message.kind === "contents_changed",
  );
}

/**
 * - Measures each numbered formula of the frame: the right edge of the
 *   formula, the left edge of its number's text, the right edge of the
 *   number and of its box, and whether a letter is cut
 *
 * @param open - the open page
 * @returns one measure per numbered formula
 * @example
 * Input: tagLines(open)
 * Output: [{ text: "x2(1)", bodyRight: 340, tagLeft: 680, tagRight: 704, boxRight: 704, isCut: false }, ...]
 */
function tagLines(open: OpenPage): {
  text: string;
  bodyRight: number;
  tagLeft: number;
  tagRight: number;
  boxRight: number;
  isCut: boolean;
}[] {
  const displayList = [
    ...(frameDoc(open)?.querySelectorAll<HTMLElement>(".katex-display") ?? []),
  ].filter((display) => display.querySelector(".katex-tag") !== null);
  return displayList.map((display) => {
    const tag = display.querySelector(".katex-tag");
    const body = display.querySelector(".formula-body");
    return {
      text: display.querySelector(".katex-html")?.textContent ?? "",
      bodyRight: body?.getBoundingClientRect().right ?? 0,
      tagLeft: tag?.lastElementChild?.getBoundingClientRect().left ?? 0,
      tagRight: tag?.getBoundingClientRect().right ?? 0,
      boxRight: display.getBoundingClientRect().right,
      isCut:
        display.scrollHeight > display.clientHeight ||
        display.scrollWidth > display.clientWidth,
    };
  });
}

/**
 * - Waits for the frame's first `ready`, so a test sends to a listening page
 *
 * @param open - the open page
 * @example
 * Input: await waitForReady(open)
 * Output: open.end.isReady() is true
 */
async function waitForReady(open: OpenPage): Promise<void> {
  await expect
    .poll(() => open.end.isReady(), {
      timeout: WAIT_MS,
      message: "the frame should say it is ready",
    })
    .toBe(true);
}

/**
 * - Asks the frame for the body of the browser copy and parses it
 *
 * @param open - the open page
 * @returns the body as a document, which runs no script
 * @example
 * Input: await bodyOf(open)
 * Output: a Document holding the style and the main element of the copy
 */
async function bodyOf(
  open: OpenPage,
): Promise<{ html: string; doc: Document }> {
  const start = open.heardList.length;
  open.end.send({ kind: "get_body" });
  await expect
    .poll(
      () =>
        open.heardList.slice(start).some((message) => message.kind === "body"),
      { timeout: WAIT_MS, message: "the frame should hand over its body" },
    )
    .toBe(true);
  const message = open.heardList
    .slice(start)
    .find((heard) => heard.kind === "body");
  const html = message?.kind === "body" ? message.html : "";
  return { html, doc: new DOMParser().parseFromString(html, "text/html") };
}

/**
 * - Lists what in a document could run a script or reach the network
 *
 * @param root - a document or an element
 * @returns one line for each thing found
 * @example
 * Input: hazardsOf(new DOMParser().parseFromString('<p onclick="x()">', "text/html"))
 * Output: ["attribute onclick on p"]
 */
function hazardsOf(root: ParentNode): string[] {
  const hazards: string[] = [];
  const tagList =
    "script, iframe, object, embed, link, meta, base, form, frame";
  for (const element of root.querySelectorAll(tagList)) {
    hazards.push(`tag ${element.tagName.toLowerCase()}`);
  }
  for (const element of root.querySelectorAll("*")) {
    for (const attribute of element.attributes) {
      const value = attribute.value.trim().toLowerCase();
      if (attribute.name.startsWith("on")) {
        hazards.push(`attribute ${attribute.name} on ${element.tagName}`);
      }
      const isAddress = [
        "href",
        "src",
        "xlink:href",
        "action",
        "srcset",
      ].includes(attribute.name);
      const isFar = /^(?:javascript|vbscript|https?|file):|^\/\//.test(value);
      if (
        isAddress &&
        isFar &&
        !(attribute.name === "href" && /^https?:/.test(value))
      ) {
        hazards.push(`address ${attribute.name}=${value.slice(0, 40)}`);
      }
    }
  }
  return hazards;
}

/**
 * - Collects the hostile signals that reach the test page while a test runs
 *
 * @returns the list of signals, which grows, and a function that stops the listening
 * @example
 * Input: const watch = watchHostile()
 * Output: watch.signalList stays empty when no script of a file runs
 */
function watchHostile(): { signalList: string[]; stop: () => void } {
  const signalList: string[] = [];
  const listen = (event: MessageEvent<unknown>): void => {
    if (event.data === HOSTILE_SIGNAL) {
      signalList.push(event.origin);
    }
  };
  window.addEventListener("message", listen);
  return {
    signalList,
    stop: () => {
      window.removeEventListener("message", listen);
    },
  };
}

//////////////////////////////////////////////////////////////////////
// MARKDOWN FRAME TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - The real frame draws a code block, a table, a diagram, a formula, and a
 *   picture, and hands over a body whose code is colored, whose diagram is a
 *   picture, and whose picture and typefaces are inside it
 *
 * @example
 * Input: RICH_TEXT, with pictures/icon.png answered and pictures/missing.png missing
 * Output: rich_body_built with every part present and no request for the web picture
 */
test(
  "frame draws all five kinds of content and hands over a finished body",
  async () => {
    const open = openPage();
    try {
      await waitForReady(open);
      open.end.send({ kind: "show_markdown", text: RICH_TEXT });
      await expect
        .element(open.frame.getByRole("heading", { name: "Sổ tay Folio" }), {
          message: "the title should show",
          timeout: WAIT_MS,
        })
        .toBeVisible();
      await expect
        .element(open.frame.getByText(/This picture is not in the folder/), {
          message: "a missing picture should show its box",
          timeout: WAIT_MS,
        })
        .toBeVisible();
      await expect
        .element(open.frame.getByText(/Pictures from the web are not loaded/), {
          message: "a web picture should show its box",
        })
        .toBeVisible();
      await expect
        .element(open.frame.getByRole("img", { name: "Biểu tượng" }), {
          message: "the picture of the folder should show",
        })
        .toBeVisible();
      const { html, doc } = await bodyOf(open);
      const wantedList = open.heardList.flatMap((message) =>
        message.kind === "image_wanted" ? [message.path] : [],
      );
      logger.info("rich_body_built", {
        chars: html.length,
        wantedList,
        heard: open.heardList.map((message) => message.kind),
      });

      expect(
        wantedList,
        "the frame should ask for each folder picture once",
      ).toEqual(["pictures/icon.png", "pictures/missing.png"]);
      expect(
        doc.querySelector(".cp-keyword"),
        "code should be colored",
      ).not.toBeNull();
      expect(
        doc.querySelector("th.align-right"),
        "the table should keep its alignment",
      ).not.toBeNull();
      expect(
        doc.querySelector(".diagram svg text, .diagram svg"),
        "the diagram should be a picture",
      ).not.toBeNull();
      expect(
        doc.querySelectorAll(".katex").length,
        "both formulas should be drawn",
      ).toBe(2);
      expect(
        doc.querySelector(".katex svg"),
        "the root sign should be drawn",
      ).not.toBeNull();
      expect(
        doc.querySelector('img[src^="data:image/png;base64,"]'),
        "the picture should be inside the body",
      ).not.toBeNull();
      expect(html, "the typefaces should be inside the body").toContain(
        "src:url(data:font/woff2;base64,",
      );
      expect(
        hazardsOf(doc),
        "the body should hold nothing that runs or reaches out",
      ).toEqual([]);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - The cleaning keeps only its fixed lists: no script, no event attribute,
 *   no frame, style, link, or form, no `javascript:` address, and no picture
 *   that loads by itself; each fragment goes into this page, which has no
 *   content policy, so only the cleaning stands between it and a script
 *
 * @example
 * Input: hostile HTML for the page, an SVG for a diagram, and HTML for a formula
 * Output: clean_fragments_checked with no hazard and no signal
 */
test(
  "cleaning keeps only the fixed lists of tags and attributes",
  async () => {
    const watch = watchHostile();
    const holder = document.createElement("div");
    document.body.append(holder);
    try {
      const page = cleanPageHtml(
        [
          `<script>${HOSTILE_CALL}</script><img src="x.png" onerror="${HOSTILE_CALL}">`,
          `<svg onload="${HOSTILE_CALL}"></svg><iframe srcdoc="x"></iframe><style>p{}</style>`,
          '<link rel="preconnect" href="https://evil.test/"><meta charset="x"><base href="https://evil.test/">',
          `<a href="javascript:${HOSTILE_CALL}">a</a><a href=" JaVaScRiPt:alert(1)">b</a><a href="https://example.org/">c</a>`,
          `<noscript><p title="</noscript><img src=x onerror=${HOSTILE_CALL}>"></p></noscript>`,
          '<p class="title-band evil" style="color:red" id="location">p</p><h2 id="h-ok">h</h2>',
          '<input type="text" value="typed"><details open><summary>s</summary>d</details>',
        ].join(""),
      );
      const diagram = cleanDiagramSvg(
        `<svg xmlns="http://www.w3.org/2000/svg" onload="${HOSTILE_CALL}"><script>${HOSTILE_CALL}</script><a href="javascript:alert(1)"><text>A</text></a><foreignObject><div><img src=x onerror="${HOSTILE_CALL}"></div></foreignObject></svg>`,
      );
      const formula = cleanFormulaHtml(
        `<span class="katex" style="height:1em"><img src=x onerror="${HOSTILE_CALL}"><a href="javascript:alert(1)">x</a><math><mi>x</mi></math></span>`,
      );
      holder.append(page, diagram, formula);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const hazards = hazardsOf(holder);
      logger.info("clean_fragments_checked", {
        hazards,
        signals: watch.signalList,
        html: holder.innerHTML.slice(0, 400),
      });

      expect(hazards, "no hazard should survive the cleaning").toEqual([]);
      expect(watch.signalList, "no script of a file should run").toEqual([]);
      expect(
        holder.querySelector("img")?.getAttribute("data-src"),
        "a picture should wait for the frame to decide",
      ).toBe("x.png");
      expect(
        holder.querySelector("p.title-band")?.getAttribute("class"),
        "a file should keep only listed class names",
      ).toBe("title-band");
      expect(
        holder.querySelector("p[style], p[id]"),
        "no style or foreign id should pass",
      ).toBeNull();
      expect(
        holder.querySelector("#h-ok"),
        "a heading id of the renderer should pass",
      ).not.toBeNull();
      expect(
        holder.querySelector("input")?.getAttribute("type"),
        "an input should become a checkbox",
      ).toBe("checkbox");
      expect(
        holder.querySelector("input")?.hasAttribute("disabled"),
        "a checkbox cannot be clicked",
      ).toBe(true);
      expect(
        holder.querySelector('a[href="https://example.org/"]'),
        "a web link should stay a link",
      ).not.toBeNull();
      expect(
        holder.querySelector(".katex")?.getAttribute("style"),
        "a formula should keep its sizes",
      ).toBe("height:1em");
    } finally {
      holder.remove();
      watch.stop();
    }
  },
  TEST_MS,
);

/**
 * - A hostile file runs no script in the real frame, Mermaid and KaTeX stay
 *   strict, and the body handed to the browser holds nothing that runs or
 *   reaches the network
 *
 * @example
 * Input: HOSTILE_TEXT
 * Output: hostile_body_checked with no hazard and no signal
 */
test(
  "a script in a file runs neither in the frame nor in its copy",
  async () => {
    const watch = watchHostile();
    const open = openPage(FOREIGN_HOST);
    try {
      await waitForReady(open);
      open.end.send({ kind: "show_markdown", text: HOSTILE_TEXT });
      const { html, doc } = await bodyOf(open);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const hazards = hazardsOf(doc);
      logger.info("hostile_body_checked", {
        hazards,
        signals: watch.signalList,
        chars: html.length,
      });

      expect(watch.signalList, "no script of the file should run").toEqual([]);
      expect(
        hazards,
        "the body should hold nothing that runs or reaches out",
      ).toEqual([]);
      expect(
        doc.querySelectorAll("style:not(svg style)").length,
        "only the page's own style should be in the body",
      ).toBe(1);
      expect(
        html,
        "no address of the file should reach the body",
      ).not.toContain("evil.test/a.css");
      expect(
        doc.querySelector(".diagram a[href], .diagram a[*|href]"),
        "a diagram link should carry no address",
      ).toBeNull();
      expect(
        doc.querySelector(".katex a"),
        "a formula link should not pass",
      ).toBeNull();
      expect(
        open.heardList.filter((message) => message.kind === "image_wanted"),
        "a picture of the web should not be asked for",
      ).toEqual([{ kind: "image_wanted", id: 0, path: "x.png" }]);
    } finally {
      open.close();
      watch.stop();
    }
  },
  TEST_MS,
);

/**
 * - A link of the browser copy leads to a heading, the web, or a mail address,
 *   and never to a file of this computer
 *
 * @example
 * Input: links to #usage, https://example.com, mail, /tmp/a.html, ../a.html, a.md, and //host/a
 * Output: copy_links_checked with the first three addresses only
 */
test(
  "a link to a file has no address in the browser copy",
  async () => {
    const open = openPage();
    try {
      await waitForReady(open);
      open.end.send({
        kind: "show_markdown",
        text: "# Title\n\n## Usage\n\n[a](#usage) [b](https://example.com/) [c](mailto:ann@example.com) [d](/tmp/a.html) [e](../a.html) [f](a.md) [g](//host/a)\n",
      });
      const { doc } = await bodyOf(open);
      const links = [...doc.querySelectorAll("main p a")];
      const addresses = links.map((link) => link.getAttribute("href"));
      logger.info("copy_links_checked", { addresses });

      expect(
        addresses,
        "only a heading, the web, and a mail address should stay links",
      ).toEqual([
        "#h-usage",
        "https://example.com/",
        "mailto:ann@example.com",
        null,
        null,
        null,
        null,
      ]);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - The body looks the same in a page that runs no script, under the content
 *   policy of the browser copy: its typefaces load from the body, its title
 *   band and code keep their look, and its picture draws
 *
 * @example
 * Input: the body of RICH_TEXT, in a frame with no script and the copy's policy
 * Output: copy_checked with Source Serif 4 loaded and every picture drawn
 */
test(
  "the copy looks the same in a page that runs no script",
  async () => {
    const open = openPage();
    const copyFrame = document.createElement("iframe");
    try {
      await waitForReady(open);
      open.end.send({ kind: "show_markdown", text: RICH_TEXT });
      await expect
        .element(open.frame.getByRole("img", { name: "Biểu tượng" }), {
          message: "the picture of the folder should show",
          timeout: WAIT_MS,
        })
        .toBeVisible();
      const { html } = await bodyOf(open);
      const policy =
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
      copyFrame.setAttribute("sandbox", "allow-same-origin");
      copyFrame.style.width = "1000px";
      copyFrame.style.height = "800px";
      copyFrame.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body>${html}</body></html>`;
      const loaded = new Promise((resolve) => {
        copyFrame.addEventListener("load", resolve);
      });
      document.body.append(copyFrame);
      await loaded;
      const doc = copyFrame.contentDocument;
      if (doc === null) {
        throw new Error("the copy should be readable");
      }
      await doc.fonts.ready;
      await expect
        .poll(() => doc.fonts.check('600 42px "Source Serif 4"', "Sổ"), {
          timeout: WAIT_MS,
          message: "the heading typeface should load from the body",
        })
        .toBe(true);
      const heading = doc.querySelector("h1");
      const band = doc.querySelector(".title-band");
      const code = doc.querySelector(".code-box pre");
      const pictureList = [...doc.querySelectorAll("img")];
      const view = copyFrame.contentWindow;
      logger.info("copy_checked", {
        headingFont:
          heading === null || view === null
            ? ""
            : view.getComputedStyle(heading).fontFamily,
        pictureCount: pictureList.length,
      });

      expect(
        view?.getComputedStyle(heading ?? doc.body).fontFamily,
        "the title should use the heading typeface",
      ).toContain("Source Serif 4");
      expect(
        view?.getComputedStyle(band ?? doc.body).backgroundImage,
        "the title band should keep its gradient",
      ).toContain("linear-gradient");
      expect(
        view?.getComputedStyle(code ?? doc.body).fontFamily,
        "code should use the code typeface",
      ).toContain("JetBrains Mono");
      expect(
        pictureList.length,
        "the copy should hold the one picture of the folder",
      ).toBe(1);
      expect(
        pictureList.every(
          (picture) => picture.complete && picture.naturalWidth > 0,
        ),
        "every picture should draw",
      ).toBe(true);
    } finally {
      copyFrame.remove();
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - A picture that arrives above the screen leaves the visible text where it
 *   was, an edit below the screen brings the edited part into view, and a
 *   diagram that breaks while the operator types keeps its last good drawing
 *   with a line that names the problem
 *
 * @example
 * Input: a long text scrolled to paragraph 100, then a late picture, an edit at the end, and a broken diagram
 * Output: live_updates_checked with the paragraph still at the top, the end in view, and the problem line
 */
test(
  "live updates keep the edited part in view and a broken diagram keeps its drawing",
  async () => {
    const open = openPage();
    const paragraphList = Array.from(
      { length: 200 },
      (_, index) => `Paragraph ${String(index + 1)} of the long text.`,
    );
    const textOf = (diagram: string, last: string): string =>
      [
        "![Late picture](held/late.png)",
        "",
        "```mermaid",
        "flowchart LR",
        diagram,
        "```",
        "",
        ...paragraphList.flatMap((line) => [line, ""]),
        last,
      ].join("\n");
    const topOf = (text: string): number => {
      const element = [
        ...(open.end.element.contentDocument?.querySelectorAll("p") ?? []),
      ].find((paragraph) => paragraph.textContent === text);
      return element?.getBoundingClientRect().top ?? Number.NaN;
    };
    try {
      await waitForReady(open);
      open.end.send({
        kind: "show_markdown",
        text: textOf("  A --> B", "The end."),
      });
      await expect
        .element(open.frame.getByRole("img").first(), {
          message: "the diagram should be drawn",
          timeout: WAIT_MS,
        })
        .toBeVisible();
      open.end.send({ kind: "scroll_to_line", line: 206 });
      await expect
        .poll(() => Math.abs(topOf(paragraphList[99] ?? "")), {
          timeout: WAIT_MS,
          message: "paragraph 100, on line 206, should be at the top",
        })
        .toBeLessThan(2);
      const wanted = open.heardList.find(
        (message) => message.kind === "image_wanted",
      );
      await answerImage(
        open.end,
        wanted?.kind === "image_wanted" ? wanted.id : 0,
        "held/late.png",
      );
      await expect
        .element(open.frame.getByRole("img", { name: "Late picture" }), {
          message: "the late picture should be drawn",
          timeout: WAIT_MS,
        })
        .toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const topAfterPicture = topOf(paragraphList[99] ?? "");
      open.end.send({
        kind: "show_markdown",
        text: textOf("  A --> B", "The end, changed."),
      });
      await expect
        .poll(() => topOf("The end, changed."), {
          timeout: WAIT_MS,
          message: "an edit below the screen should come into view",
        })
        .toBeLessThan(600);
      open.end.send({
        kind: "show_markdown",
        text: textOf("  A --> ", "The end, changed."),
      });
      await expect
        .element(open.frame.getByText(/This diagram has a problem/), {
          message: "a broken diagram should name its problem",
          timeout: WAIT_MS,
        })
        .toBeInTheDocument();
      const drawingCount =
        open.end.element.contentDocument?.querySelectorAll(".diagram svg")
          .length ?? 0;
      logger.info("live_updates_checked", { topAfterPicture, drawingCount });

      expect(
        Math.abs(topAfterPicture),
        "a late picture above the screen should not move the text",
      ).toBeLessThan(2);
      expect(
        drawingCount,
        "a broken diagram should keep its last good drawing",
      ).toBe(1);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - Find marks each match and moves the current one, a heading can be
 *   shown by its anchor, and a link reports its target on hover and on a
 *   click, which the frame itself does not follow
 *
 * @example
 * Input: a page with three matches of "alpha" and two links
 * Output: find results of 3 matches, then link_hovered and link_clicked with the targets
 */
test(
  "finds text and reports the targets of links",
  async () => {
    const open = openPage();
    try {
      await waitForReady(open);
      open.end.send({
        kind: "show_markdown",
        text: "# Find\n\nAlpha one, alpha two.\n\n## Tiếng Việt\n\nALPHA three, [other note](notes/other%20note.md), [site](https://example.org/x).",
      });
      await expect
        .element(open.frame.getByRole("link", { name: "site" }), {
          message: "the page should be drawn",
          timeout: WAIT_MS,
        })
        .toBeVisible();
      open.end.send({ kind: "find_text", query: "alpha", direction: "next" });
      open.end.send({ kind: "find_text", query: "alpha", direction: "next" });
      open.end.send({
        kind: "find_text",
        query: "alpha",
        direction: "previous",
      });
      open.end.send({ kind: "find_text", query: "", direction: "clear" });
      await expect
        .poll(
          () =>
            open.heardList.filter((message) => message.kind === "find_result"),
          {
            timeout: WAIT_MS,
            message: "find should count the matches and move the current one",
          },
        )
        .toEqual([
          { kind: "find_result", count: 3, index: 1 },
          { kind: "find_result", count: 3, index: 2 },
          { kind: "find_result", count: 3, index: 1 },
          { kind: "find_result", count: 0, index: 0 },
        ]);
      open.end.send({
        kind: "scroll_to_heading",
        anchor: "ti%E1%BA%BFng-vi%E1%BB%87t",
      });
      await expect
        .element(open.frame.getByRole("heading", { name: "Tiếng Việt" }), {
          message: "the heading should be shown",
        })
        .toBeInViewport();
      await userEvent.hover(
        open.frame.getByRole("link", { name: "other note" }),
      );
      await userEvent.click(open.frame.getByRole("link", { name: "site" }));
      await expect
        .poll(
          () =>
            open.heardList.filter(
              (message) =>
                message.kind === "link_clicked" ||
                (message.kind === "link_hovered" && message.target !== null),
            ),
          {
            timeout: WAIT_MS,
            message: "the links should report their targets",
          },
        )
        .toEqual([
          { kind: "link_hovered", target: "notes/other%20note.md" },
          { kind: "link_hovered", target: "https://example.org/x" },
          { kind: "link_clicked", target: "https://example.org/x" },
        ]);
      await expect
        .element(open.frame.getByRole("heading", { name: "Find" }), {
          message: "the frame should stay on its page after a click",
        })
        .toBeInTheDocument();
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - Turns a long page light and back: only colors change, the reading place
 *   stays, the diagram is drawn again in its box, and code takes the light colors
 * - The browser copy carries the mode, and a dark copy holds a light drawing
 *   of each diagram for print
 *
 * @example
 * Input: a diagram, a code block, and 200 paragraphs at line 206, then set_page_light true and false
 * Output: logs page_light_checked with the same top, the light fill, and one print drawing
 */
test(
  "the light page keeps the reading place and reaches diagrams and code",
  async () => {
    const open = openPage();
    const paragraphList = Array.from(
      { length: 200 },
      (_, index) => `Paragraph ${String(index + 1)} of the long text.`,
    );
    const text = [
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "```python",
      "def load(): return 42",
      "```",
      "",
      ...paragraphList.flatMap((line) => [line, ""]),
    ].join("\n");
    const doc = (): Document | null => open.end.element.contentDocument;
    const topOf = (wanted: string): number => {
      const element = [...(doc()?.querySelectorAll("p") ?? [])].find(
        (paragraph) => paragraph.textContent === wanted,
      );
      return element?.getBoundingClientRect().top ?? Number.NaN;
    };
    const drawingOf = (): string =>
      doc()?.querySelector(".diagram svg")?.outerHTML.toLowerCase() ?? "";
    try {
      await waitForReady(open);
      open.end.send({ kind: "show_markdown", text });
      await expect
        .element(open.frame.getByRole("img").first(), {
          message: "the diagram should be drawn",
          timeout: WAIT_MS,
        })
        .toBeVisible();
      const root = doc()?.querySelector(".folio-page");
      expect(root?.getAttribute("data-page"), "the page starts dark").toBe(
        "dark",
      );
      const boxOf = (): string =>
        doc()?.querySelector(".diagram svg")?.getAttribute("viewBox") ?? "";
      await expect
        .poll(boxOf, { timeout: WAIT_MS, message: "the drawing has its box" })
        .not.toBe("");
      const holderBox = boxOf();
      open.end.send({ kind: "scroll_to_line", line: 206 });
      await expect
        .poll(() => Math.abs(topOf(paragraphList[98] ?? "")), {
          timeout: WAIT_MS,
          message: "paragraph 99 should be at the top",
        })
        .toBeLessThan(2);
      const topBefore = topOf(paragraphList[98] ?? "");

      open.end.send({ kind: "set_page_light", isLight: true });
      await expect
        .poll(() => root?.getAttribute("data-page"), {
          message: "the page should turn light",
        })
        .toBe("light");
      await expect
        .poll(() => drawingOf().includes("#faf8f3"), {
          timeout: WAIT_MS,
          message: "the diagram should be drawn with paper-50 shapes",
        })
        .toBe(true);
      const codeBox = doc()?.querySelector(".code-box");
      await expect
        .poll(
          () =>
            codeBox === null || codeBox === undefined
              ? ""
              : getComputedStyle(codeBox).backgroundColor,
          { message: "a code block should sit on paper-200" },
        )
        .toBe("rgb(233, 229, 218)");
      const keyword = doc()?.querySelector(".cp-keyword");
      expect(
        keyword === null || keyword === undefined
          ? ""
          : getComputedStyle(keyword).color,
        "a keyword should have the light color of VS Code",
      ).toBe("rgb(0, 0, 255)");
      const topAfter = topOf(paragraphList[98] ?? "");
      const boxAfter = boxOf();
      const light = await bodyOf(open);

      open.end.send({ kind: "set_page_light", isLight: false });
      await expect
        .poll(() => drawingOf().includes("#22242b"), {
          timeout: WAIT_MS,
          message: "the diagram should be drawn dark again",
        })
        .toBe(true);
      const dark = await bodyOf(open);
      const printCount = dark.doc.querySelectorAll(".diagram-print svg").length;
      logger.info("page_light_checked", {
        topBefore,
        topAfter,
        holderBox,
        boxAfter,
        printCount,
      });
      expect(
        Math.abs(topAfter - topBefore),
        "the reading place should stay",
      ).toBeLessThan(2);
      expect(
        boxAfter,
        "the light drawing should have the box of the dark one",
      ).toBe(holderBox);
      expect(
        light.doc.querySelector("main")?.getAttribute("data-page"),
        "a light copy should show the light page",
      ).toBe("light");
      expect(
        light.doc.querySelectorAll(".diagram-print").length,
        "a light copy prints its own drawing",
      ).toBe(0);
      expect(
        dark.doc.querySelector("main")?.getAttribute("data-page"),
        "a dark copy should show the dark page",
      ).toBe("dark");
      expect(printCount, "a dark copy holds a light drawing for print").toBe(1);
      expect(
        dark.html.includes("@media print"),
        "the copy carries the print rules",
      ).toBe(true);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - A numbered formula keeps its number in a column of its own at the right
 *   edge of the text column, with no letter cut, on a wide and a narrow page:
 *   a short and a long formula, `\tag*`, and `align`, in a list and a quote
 *
 * @example
 * Input: five numbered formulas on a page 1000 px wide, then 420 px wide
 * Output: formula_tags_checked, and each number stands 24 px or more right of its formula
 */
test(
  "a numbered formula keeps its number clear of it on a wide and a narrow page",
  async () => {
    const open = openPage();
    try {
      await waitForReady(open);
      open.end.send({ kind: "show_markdown", text: TAG_TEXT });
      await expect
        .poll(() => frameDoc(open)?.querySelectorAll(".katex-tag").length, {
          timeout: WAIT_MS,
          message: "every number should be drawn",
        })
        .toBe(7);
      for (const width of ["1000px", "420px"]) {
        const holder = open.end.element.parentElement;
        holder?.style.setProperty("width", width);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const lineList = tagLines(open);
        logger.info("formula_tags_checked", { width, lineList });
        for (const line of lineList) {
          expect(
            line.tagLeft - line.bodyRight,
            `at ${width} the number of ${line.text} should stand clear of it`,
          ).toBeGreaterThanOrEqual(23);
          expect(
            Math.abs(line.tagRight - line.boxRight),
            `at ${width} the number of ${line.text} should stand at the right edge`,
          ).toBeLessThanOrEqual(1);
          expect(
            line.isCut,
            `at ${width} no letter of ${line.text} should be cut`,
          ).toBe(false);
        }
      }
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - The contents list the headings in their depth, mark the main section
 *   level, stand beside a wide page or open as a panel on a narrow one, go
 *   with fewer than three headings, and reach the copy with no script
 *
 * @example
 * Input: a title, sections with a skipped level, two headings of the same words, code and a formula in headings
 * Output: contents_checked, then the copy holds the nav and the fold
 */
test(
  "the contents follow the headings, the room, and the copy",
  async () => {
    const open = openPage();
    try {
      await waitForReady(open);
      const holder = open.end.element.parentElement;
      holder?.style.setProperty("width", "1100px");
      open.end.send({ kind: "set_contents", isShown: true });
      open.end.send({ kind: "show_markdown", text: CONTENTS_TEXT });
      await expect
        .poll(() => lastContents(open)?.count, {
          timeout: WAIT_MS,
          message: "the frame should count the entries",
        })
        .toBe(6);
      const doc = frameDoc(open);
      await expect
        .poll(() => doc?.querySelector(".contents-entry .katex") !== null, {
          timeout: WAIT_MS,
          message: "a heading keeps its drawn formula",
        })
        .toBe(true);
      const linkList = [
        ...(doc?.querySelectorAll<HTMLAnchorElement>(".contents-entry") ?? []),
      ];
      const depthList = linkList.map((link) =>
        link.parentElement?.getAttribute("data-depth"),
      );
      const hrefList = linkList.map((link) => link.getAttribute("href"));
      logger.info("contents_checked", { depthList, hrefList });
      expect(depthList, "a skipped level steps in by one").toEqual([
        "0",
        "1",
        "0",
        "0",
        "0",
        "0",
      ]);
      expect(
        new Set(hrefList).size,
        "two headings of the same words go to two places",
      ).toBe(6);
      expect(
        doc?.querySelector(".contents-entry code")?.textContent,
        "a heading keeps its code",
      ).toBe("parse");
      expect(
        doc?.querySelector("main")?.getAttribute("data-section-level"),
        "the level after the title carries the sign",
      ).toBe("2");
      expect(
        lastContents(open)?.hasRoom,
        "1100 px leaves room beside the page",
      ).toBe(true);
      expect(
        doc?.defaultView?.getComputedStyle(
          doc.querySelector(".page-contents") ?? doc.body,
        ).position,
        "the column stands beside the page",
      ).toBe("sticky");
      await open.frame
        .getByRole("navigation", { name: "Contents" })
        .getByRole("link", { name: "Two", exact: true })
        .click();
      await expect
        .poll(() => doc?.activeElement?.id, {
          timeout: WAIT_MS,
          message: "a click puts the focus on its heading",
        })
        .toBe("h-two");
      doc?.querySelector<HTMLElement>('a[href="#h-the-parse-call"]')?.focus();
      await userEvent.keyboard("{Enter}");
      await expect
        .poll(() => doc?.activeElement?.id, {
          timeout: WAIT_MS,
          message: "Enter on an entry puts the focus on its heading",
        })
        .toBe("h-the-parse-call");
      const { html, doc: copy } = await bodyOf(open);
      expect(
        copy.querySelectorAll("nav.page-contents .contents-entry").length,
        "the copy holds the contents",
      ).toBe(6);
      expect(
        copy.querySelector("details.contents-fold summary")?.textContent,
        "the copy holds the fold for a narrow browser",
      ).toBe("Contents");
      expect(
        hazardsOf(copy),
        "the contents of the copy hold nothing that runs",
      ).toEqual([]);
      expect(html, "every entry of the copy points at a heading id").toContain(
        'href="#h-two"',
      );
      holder?.style.setProperty("width", "700px");
      await expect
        .poll(() => lastContents(open)?.hasRoom, {
          timeout: WAIT_MS,
          message: "700 px leaves no room beside the page",
        })
        .toBe(false);
      open.end.send({ kind: "toggle_contents" });
      await expect
        .poll(() => lastContents(open)?.isOpen, {
          timeout: WAIT_MS,
          message: "the button opens the panel",
        })
        .toBe(true);
      expect(
        doc?.activeElement?.classList.contains("contents-entry"),
        "the panel takes the focus",
      ).toBe(true);
      doc?.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await expect
        .poll(() => lastContents(open)?.isOpen, {
          timeout: WAIT_MS,
          message: "Escape closes the panel",
        })
        .toBe(false);
      for (const [text, level] of SECTION_LEVEL_CASES) {
        open.end.send({ kind: "show_markdown", text });
        await expect
          .poll(
            () =>
              frameDoc(open)
                ?.querySelector("main")
                ?.getAttribute("data-section-level") ?? null,
            { timeout: WAIT_MS, message: `the main level of ${text}` },
          )
          .toBe(level);
      }
      await expect
        .poll(() => lastContents(open)?.count, {
          timeout: WAIT_MS,
          message: "a file with fewer than three headings has no contents",
        })
        .toBe(0);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - Shows a code block of each language and checks that each one has parts
 *   in a color of their own, on the dark page and on the light page
 *
 * @example
 * Input: one fence of each of the 40 names of FENCE_SAMPLE_LIST, then set_page_light true
 * Output: logs code_blocks_colored with 40 colored blocks on each page
 */
test(
  "a code block of each language is colored on the dark and the light page",
  async () => {
    const open = openPage();
    const text = FENCE_SAMPLE_LIST.map(
      ([name, line]) => `\`\`\`${name}\n${line}\n\`\`\``,
    ).join("\n\n");
    const doc = (): Document | null => open.end.element.contentDocument;
    const plainOf = (): readonly string[] =>
      [...(doc()?.querySelectorAll<HTMLElement>("pre code") ?? [])]
        .filter((code) => {
          const plain = getComputedStyle(code).color;
          return ![...code.querySelectorAll("span")].some(
            (span) => getComputedStyle(span).color !== plain,
          );
        })
        .map((code) => code.getAttribute("data-lang") ?? "");
    try {
      await waitForReady(open);
      open.end.send({ kind: "show_markdown", text });
      await expect
        .poll(() => doc()?.querySelectorAll("pre code span").length ?? 0, {
          timeout: WAIT_MS,
          message: "the code should be colored",
        })
        .toBeGreaterThan(FENCE_SAMPLE_LIST.length);
      await expect
        .poll(plainOf, {
          timeout: WAIT_MS,
          message:
            "every block should have a part in its own color on the dark page",
        })
        .toEqual([]);
      const darkCount = doc()?.querySelectorAll("pre code").length ?? 0;
      open.end.send({ kind: "set_page_light", isLight: true });
      await expect
        .poll(
          () => doc()?.querySelector(".folio-page")?.getAttribute("data-page"),
          { message: "the page should turn light" },
        )
        .toBe("light");
      const lightPlain = plainOf();
      logger.info("code_blocks_colored", {
        darkCount,
        lightPlain,
      });
      expect(darkCount, "every fence should be a code block").toBe(
        FENCE_SAMPLE_LIST.length,
      );
      expect(
        lightPlain,
        "every block should have a part in its own color on the light page",
      ).toEqual([]);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - Shows a block of Python and one of TypeScript, and checks on the dark and
 *   the light page that the name where a function or a class is defined has
 *   weight 600, while its call has the same color in weight 400, as VS Code
 *   gives both, and a color apart from plain text
 *
 * @example
 * Input: "def day_total" with "print(day_total(...))", and "function loadOrders" with "loadOrders(...)"
 * Output: logs page_definition_look for each block on each page, with a definition at 600 and a call in its color at 400
 */
test(
  "a definition and a call differ in Python and TypeScript on the page",
  async () => {
    const open = openPage();
    const text = [
      "```python\ndef day_total(orders):\n    return sum(orders)\n\nprint(day_total([1]))\n```",
      '```typescript\nfunction loadOrders(path: string): string {\n  return path;\n}\n\nloadOrders("orders.jsonl");\n```',
    ].join("\n\n");
    const doc = (): Document | null => open.end.element.contentDocument;
    /** The look of the definition and of the last call in each block, and the plain look of the block. */
    const readLooks = (): readonly string[][] =>
      [...(doc()?.querySelectorAll<HTMLElement>("pre code") ?? [])].map(
        (code) => {
          const definition = code.querySelector(".cp-definition");
          const name = definition?.textContent ?? "";
          const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
          let call: Element | null = null;
          for (let node = walker.nextNode(); node !== null;) {
            if (node.textContent?.includes(name) === true && name !== "") {
              call = node.parentElement;
            }
            node = walker.nextNode();
          }
          const look = (element: Element | null): string =>
            element === null
              ? "none"
              : `${getComputedStyle(element).color} ${getComputedStyle(element).fontWeight}`;
          return [
            look(definition),
            look(call === definition ? null : call),
            look(code),
          ];
        },
      );
    try {
      await waitForReady(open);
      open.end.send({ kind: "show_markdown", text });
      await expect
        .poll(() => doc()?.querySelectorAll(".cp-definition").length ?? 0, {
          timeout: WAIT_MS,
          message: "each block should mark its definition",
        })
        .toBe(2);
      for (const isLight of [false, true]) {
        open.end.send({ kind: "set_page_light", isLight });
        await expect
          .poll(
            () =>
              doc()?.querySelector(".folio-page")?.getAttribute("data-page"),
            { message: "the page should change" },
          )
          .toBe(isLight ? "light" : "dark");
        const lookList = readLooks();
        logger.info("page_definition_look", { isLight, lookList });
        for (const [definition = "", call = "", plain = ""] of lookList) {
          expect(definition, "a definition is weight 600").toMatch(/ 600$/);
          expect(
            definition.replace(/ 600$/, ""),
            "a definition has a color of its own",
          ).not.toBe(plain.replace(/ 400$/, ""));
          expect(call, "a call is weight 400").toMatch(/ 400$/);
          expect(
            call.replace(/ 400$/, ""),
            "a call has a color apart from plain text",
          ).not.toBe(plain.replace(/ 400$/, ""));
          expect(
            call.replace(/ 400$/, ""),
            "a call has the color of its definition",
          ).toBe(definition.replace(/ 600$/, ""));
        }
      }
    } finally {
      open.close();
    }
  },
  TEST_MS,
);
