//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, StrictMode } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import { type CoreStandIn, installCoreStandIn } from "../src/bridge_client";
import { EditorFile } from "../src/editor";
import { type FramePlace, placeOfFrame } from "../src/frame_link";
import { MarkdownTab, MarkdownView } from "../src/markdown_tab";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/markdown_tab_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The command key of the shortcuts: Cmd on macOS, Ctrl elsewhere. */
const MOD = navigator.platform.startsWith("Mac") ? "Meta" : "Control";

/** The longest wait for the frame to draw, in milliseconds. */
const WAIT_MS = 20_000;

/** The time each test may take, in milliseconds. */
const TEST_MS = 60_000;

/** The lines of one section of `LONG_TEXT`. */
const SECTION_LINES = 6;

/** Forty sections, so both halves have far to scroll. */
const LONG_TEXT = Array.from({ length: 40 }, (_, index) => {
  const number = String(index + 1);
  return `## Section ${number}\n\nThe first line of part ${number}.\n\nThe second line of part ${number}.\n`;
}).join("\n");

/** A link of each kind, a picture, and a heading far enough to scroll to. */
const LINK_TEXT = [
  "# Links",
  "",
  "[Jump](#far-heading) [Other](notes/ghi%20ch%C3%BA.md#x) [Web](https://example.org/a)",
  "",
  "![Icon](pictures/icon.png)",
  "",
  ...Array.from({ length: 40 }, (_, index) => `Line ${String(index)}.\n`),
  "## Far heading",
  "",
  ...Array.from({ length: 40 }, (_, index) => `After ${String(index)}.\n`),
].join("\n");

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

let standIn: CoreStandIn;
let openedList: string[] = [];
let statusList: string[] = [];
let addressList: string[] = [];
/** The contents choices that the tabs asked the core for. */
let askedContentsList: boolean[] = [];

let pageList: {
  readonly title: string;
  readonly body: string;
  readonly isLight: boolean;
}[] = [];
let tabKeyList: string[] = [];
let imageDelayMs = 0;

/** A small PNG picture, made with a canvas. */
async function pngBytes(): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(64, 32);
  const context = canvas.getContext("2d");
  if (context !== null) {
    context.fillStyle = "#8497F5";
    context.fillRect(0, 0, 64, 32);
  }
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new Uint8Array(await blob.arrayBuffer());
}

beforeEach(async () => {
  await page.viewport(1000, 700);
  openedList = [];
  statusList = [];
  addressList = [];
  pageList = [];
  askedContentsList = [];
  tabKeyList = [];
  imageDelayMs = 0;
  standIn = installCoreStandIn({
    save_file: () => ({ answer: { kind: "saved" }, payload: null }),
    read_image: async () => {
      await new Promise((resolve) => setTimeout(resolve, imageDelayMs));
      return {
        answer: { media_type: "image/png" },
        payload: await pngBytes(),
      };
    },
    resolve_link: (args) => ({ answer: `docs/${args.link}`, payload: null }),
    load_other_version: () => ({
      answer: { load_number: 2, is_read_only: false },
      payload: "pear\n",
    }),
    open_address: (args) => {
      addressList.push(args.address);
      return { answer: null, payload: null };
    },
    open_in_browser: (args, body) => {
      pageList.push({ title: args.title, body, isLight: args.page_light });
      return { answer: null, payload: null };
    },
  });
});

afterEach(() => {
  standIn.remove();
});

/** The view in an area of a fixed height, drawn twice at the start as the window page does. */
function Stage(props: { readonly tab: MarkdownTab }): ReactNode {
  return (
    <StrictMode>
      <div ref={(area) => area?.style.setProperty("height", "640px")}>
        <MarkdownView tab={props.tab} />
      </div>
    </StrictMode>
  );
}

/** The frame page served from the test's own host, so the test can read it. */
function framePlace(
  path = "/tests/fixtures/markdown_frame_fixture.html",
  host = location.hostname,
): FramePlace {
  const url = new URL(path, location.href);
  url.hostname = host;
  url.searchParams.set("windowOrigin", location.origin);
  return { address: url.href, origin: url.origin };
}

/** A tab of `docs/a.md` with this text, not yet on the screen. */
function makeTab(
  text: string,
  place: FramePlace = framePlace(),
): { readonly tab: MarkdownTab; readonly file: EditorFile } {
  const file = new EditorFile({
    folderNumber: 1,
    path: "docs/a.md",
    text,
    head: { load_number: 1, is_read_only: false },
  });
  const tab: MarkdownTab = new MarkdownTab({
    file,
    framePlace: place,
    onOpenFile: (path) => openedList.push(path),
    onStatus: (message) => statusList.push(message),
    onLinkHover: () => undefined,
    onTabKey: (key) => tabKeyList.push(key),
    isPageLight: false,
    onPageLightChange: () => undefined,
    isContentsShown: true,
    onContentsShownChange: (isShown) => {
      askedContentsList.push(isShown);
      // The notice of the core, which every tab of every window gets
      tab.setContentsShown(isShown);
    },
  });
  return { tab, file };
}

/** The frame element on the screen, or null. */
function frameElement(): HTMLIFrameElement | null {
  return document.querySelector("iframe");
}

/** The first element of the frame page that matches, or null. */
function inFrame(selector: string): HTMLElement | null {
  return frameElement()?.contentDocument?.querySelector(selector) ?? null;
}

/** Waits for the page to hold a text. */
async function waitForPage(text: string): Promise<void> {
  await expect
    .poll(() => inFrame("main")?.textContent ?? "", {
      timeout: WAIT_MS,
      message: `the page should show ${text}`,
    })
    .toContain(text);
}

/** The number of the section at the top of the page. */
function pageSection(): number {
  const headings = [
    ...(frameElement()?.contentDocument?.querySelectorAll("h2") ?? []),
  ];
  const above = headings.filter(
    (heading) => heading.getBoundingClientRect().top <= 40,
  );
  return above.length;
}

/** The number of the section at the top of the editor. */
function sourceSection(file: EditorFile): number {
  return Math.floor((file.readTopLine() - 1) / SECTION_LINES) + 1;
}

/** Scrolls the page to a section, as the operator's wheel would. */
function scrollPageTo(section: number): void {
  const heading = frameElement()?.contentDocument?.querySelector(
    `#h-section-${String(section)}`,
  );
  heading?.scrollIntoView({ block: "start" });
}

/** Lets scroll reports and drawings settle. */
async function settle(ms = 400): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

//////////////////////////////////////////////////////////////////////
// MARKDOWN TAB UI TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Lets a frame of another origin send what a taken-over page could send, with no click
 *
 * @example
 * Input: link_clicked and mode_key from a probe frame that was given the focus by a script
 * Output: no address leaves, no file opens, and the mode stays
 */
test(
  "a frame that was taken over opens nothing without a click",
  { timeout: TEST_MS },
  async () => {
    const probe = framePlace(
      "/tests/fixtures/frame_probe.html",
      "frame.localhost",
    );
    const { tab } = makeTab("# A\n", probe);
    let isLoaded = false;
    const handleLoaded = (event: MessageEvent<unknown>): void => {
      isLoaded ||= event.origin === probe.origin;
    };
    window.addEventListener("message", handleLoaded);
    await render(<Stage tab={tab} />);
    await expect.poll(() => isLoaded, { timeout: WAIT_MS }).toBe(true);
    await settle();
    const send = (raw: object): void => {
      frameElement()?.contentWindow?.postMessage({ raw }, "*");
    };
    frameElement()?.focus();
    send({ kind: "link_clicked", target: "https://evil.test/?q=secret" });
    send({ kind: "link_clicked", target: "notes.md" });
    send({ kind: "body", html: "<p>not asked for</p>" });
    await settle(600);
    window.removeEventListener("message", handleLoaded);
    expect(addressList, "no address leaves without a click").toEqual([]);
    expect(openedList, "no file opens without a click").toEqual([]);
    expect(pageList, "a body nobody asked for is dropped").toEqual([]);
    expect(frameElement()?.getAttribute("src") ?? "").toContain(
      "frame_probe.html",
    );
    expect(placeOfFrame("markdown").origin).toBe("folio-viewer://markdown");
  },
);

/**
 * - Opens a file, and walks the mode switch with the arrow keys
 *
 * @example
 * Input: ArrowRight twice from the chosen item Page
 * Output: Side by side shows both halves, then Source shows the text alone
 */
test(
  "a markdown file opens as a page, and the switch works by keyboard",
  { timeout: TEST_MS },
  async () => {
    const { tab } = makeTab("# Notes\n\nSome **strong** words.\n");
    await render(<Stage tab={tab} />);
    const radio = (name: string) =>
      page.getByRole("radio", { name, exact: true });
    await expect
      .element(radio("Page"), { message: "Page is chosen" })
      .toBeChecked();
    await waitForPage("strong");
    const box = page.getByRole("textbox", { name: "Text of a.md" });
    await expect.element(box).not.toBeInTheDocument();
    await radio("Page").click();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(radio("Side by side")).toBeChecked();
    await expect.element(box).toBeVisible();
    await expect
      .element(page.getByTitle("Rendered page of a.md"))
      .toBeVisible();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(radio("Source")).toBeChecked();
    await expect
      .element(page.getByTitle("Rendered page of a.md"))
      .not.toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open in browser" }))
      .toBeVisible();
  },
);

/**
 * - Shows the shortcut of each part of the mode switch under the pointer and on the focus, since no menu lists it
 *
 * @example
 * Input: the pointer over Side by side, then the keyboard focus on Source
 * Output: "Side by side · Cmd+K, then V", then "Source · Cmd+Shift+V", and the same keys named to a screen reader
 */
test(
  "the parts of the mode switch tell their shortcuts",
  { timeout: TEST_MS },
  async () => {
    const { tab } = makeTab("# Notes\n");
    await render(<Stage tab={tab} />);
    const command = navigator.platform.startsWith("Mac") ? "Cmd" : "Ctrl";
    const radio = (name: string) =>
      page.getByRole("radio", { name, exact: true });
    await expect
      .element(radio("Side by side"))
      .toHaveAttribute("aria-keyshortcuts", `${command}+K, then V`);
    await expect
      .element(radio("Page"))
      .toHaveAttribute("aria-keyshortcuts", `${command}+Shift+V`);
    await radio("Side by side").hover();
    await expect
      .element(page.getByText(`Side by side · ${command}+K, then V`))
      .toBeVisible();
    radio("Source").element().focus();
    await expect
      .element(page.getByText(`Source · ${command}+Shift+V`), {
        message: "the focus shows the hint as the pointer does",
      })
      .toBeVisible();
  },
);

/**
 * - Scrolls each half of Side by side, then types at the end of the text
 *
 * @example
 * Input: the editor halfway down, then the page at section 30, then a new line
 * Output: the other half shows the same section, and the page holds the new line
 */
test(
  "both halves move to the same section, and the page follows typing",
  { timeout: TEST_MS },
  async () => {
    const { tab, file } = makeTab(LONG_TEXT);
    tab.setMode("side_by_side");
    await render(<Stage tab={tab} />);
    await waitForPage("part 40");
    const box = page.getByRole("textbox", { name: "Text of a.md" });
    await expect.element(box).toBeVisible();
    await settle();
    const scroller = box.element().closest(".cm-scroller");
    scroller?.scrollTo(0, scroller.scrollHeight / 2);
    await expect
      .poll(() => Math.abs(pageSection() - sourceSection(file)), {
        message: "the page should follow the editor",
      })
      .toBeLessThanOrEqual(1);
    logger.info("page_followed", {
      source: sourceSection(file),
      page: pageSection(),
    });
    expect(pageSection(), "the page moved").toBeGreaterThan(10);
    await settle();
    scrollPageTo(30);
    await expect
      .poll(() => Math.abs(sourceSection(file) - 30), {
        message: "the editor should follow the page",
      })
      .toBeLessThanOrEqual(1);
    await settle();
    expect(pageSection(), "the echo moves nothing back").toBe(30);
    await userEvent.click(box);
    await userEvent.keyboard(`{${MOD}>}{ArrowDown}{/${MOD}}`);
    if (MOD === "Control") {
      await userEvent.keyboard("{Control>}{End}{/Control}");
    }
    await userEvent.keyboard("{Enter}The newest line.");
    await waitForPage("The newest line.");
    await settle(800);
    const added = [
      ...(frameElement()?.contentDocument?.querySelectorAll("p") ?? []),
    ].find((paragraph) => paragraph.textContent.includes("newest"));
    const top = added?.getBoundingClientRect().top ?? -1;
    expect(top, "the edited part is in view").toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(frameElement()?.clientHeight ?? 0);
  },
);

/**
 * - Reads halfway down the page, types in the source, and goes back and forth
 *
 * @example
 * Input: section 30 in Page mode, then Source, Page, and Source again, then undo
 * Output: each half shows section 30, and undo takes the typed word back
 */
test(
  "a change of mode keeps the reading position and the undo history",
  { timeout: TEST_MS },
  async () => {
    const { tab, file } = makeTab(LONG_TEXT);
    tab.setMode("source");
    await render(<Stage tab={tab} />);
    const box = page.getByRole("textbox", { name: "Text of a.md" });
    await userEvent.click(box);
    await userEvent.keyboard("typed ");
    const edited = file.readText();
    await page.getByRole("radio", { name: "Page" }).click();
    await waitForPage("part 40");
    await settle();
    scrollPageTo(30);
    await settle();
    await page.getByRole("radio", { name: "Source" }).click();
    await expect
      .poll(() => Math.abs(sourceSection(file) - 30), {
        message: "the source should show section 30",
      })
      .toBeLessThanOrEqual(1);
    await settle();
    await page.getByRole("radio", { name: "Page" }).click();
    await expect
      .poll(() => Math.abs(pageSection() - 30), {
        message: "the page should show section 30",
      })
      .toBeLessThanOrEqual(1);
    await page.getByRole("radio", { name: "Source" }).click();
    expect(file.readText()).toBe(edited);
    expect(file.undo(), "the history is still there").toBe(true);
    expect(file.readText()).toBe(LONG_TEXT);
  },
);

/**
 * - Clicks each kind of link on a page with a picture
 *
 * @example
 * Input: clicks on a heading link, a file link, and a web link
 * Output: the page scrolls, the file opens, and the address leaves
 */
test(
  "the page gets its pictures, and a click on a link does what it names",
  { timeout: TEST_MS },
  async () => {
    const { tab } = makeTab(LINK_TEXT);
    await render(<Stage tab={tab} />);
    await waitForPage("After 39");
    await expect
      .poll(() => (inFrame("img") as HTMLImageElement | null)?.naturalWidth, {
        timeout: WAIT_MS,
        message: "the picture should be drawn",
      })
      .toBe(64);
    const frame = page.frameLocator(page.getByTitle("Rendered page of a.md"));
    await frame.getByRole("link", { name: "Other" }).click();
    await expect.poll(() => openedList).toEqual(["docs/notes/ghi chú.md"]);
    await settle(600);
    await frame.getByRole("link", { name: "Web" }).click();
    await expect.poll(() => addressList).toEqual(["https://example.org/a"]);
    await settle(600);
    await frame.getByRole("link", { name: "Jump" }).click();
    await expect
      .poll(
        () => inFrame("#h-far-heading")?.getBoundingClientRect().top ?? 9_999,
        { message: "the heading should be at the top" },
      )
      .toBeLessThan(40);
  },
);

/**
 * - Asks for the browser copy of a file that was never shown as a page, with a slow picture
 *
 * @example
 * Input: a click on Open in browser in Source mode
 * Output: the core gets the whole page with the picture inside, and the mode stays
 */
test(
  "open in browser gives the whole page, also from source mode",
  { timeout: TEST_MS },
  async () => {
    imageDelayMs = 800;
    const { tab } = makeTab("# Copy me\n\n![Icon](pictures/icon.png)\n");
    tab.setMode("source");
    await render(<Stage tab={tab} />);
    await settle();
    expect(frameElement(), "no frame before it is needed").toBeNull();
    await page.getByRole("button", { name: "Open in browser" }).click();
    await expect
      .poll(() => statusList, { timeout: WAIT_MS })
      .toEqual(["Opened in browser"]);
    const [sent] = pageList;
    expect(sent?.title).toBe("a.md");
    expect(sent?.body).toContain("Copy me");
    expect(sent?.body, "the picture is inside the page").toContain(
      "data:image/png;base64,",
    );
    expect(tab.getSnapshot().mode).toBe("source");
    expect(tab.getSnapshot().notice).toBeNull();
  },
);

/**
 * - Finds a word on the page, steps through it, and then asks for Replace
 *
 * @example
 * Input: "apple" in the find bar of a page with three of them
 * Output: "1 of 3", then "2 of 3", and Replace opens the source
 */
test(
  "find works on the page, and replace switches to the source",
  { timeout: TEST_MS },
  async () => {
    const { tab } = makeTab("apple\n\napple pie\n\none more Apple\n");
    await render(<Stage tab={tab} />);
    await waitForPage("one more");
    tab.openFind(false);
    const field = page.getByRole("textbox", { name: "Find" });
    await expect.element(field).toHaveFocus();
    await field.fill("apple");
    await expect.element(page.getByText("1 of 3")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("2 of 3")).toBeVisible();
    await tab.file.loadOtherVersion();
    await expect
      .element(page.getByText("No matches"), {
        message: "the count follows a text that changed on disk",
      })
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(field).not.toBeInTheDocument();
    await expect.poll(() => inFrame("mark")).toBeNull();
    tab.openFind(true);
    await expect
      .element(page.getByRole("textbox", { name: "Replace with" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("radio", { name: "Source" }))
      .toBeChecked();
  },
);

/**
 * - Presses the shortcuts with the focus on the page and in the text, in a narrow tab
 *
 * @example
 * Input: Ctrl+Tab and Cmd+Shift+V on the page, then Cmd+K and V in the text, at 700 px wide
 * Output: a step through the recent tabs, Source mode, then Side by side with the source above the page
 */
test(
  "the shortcuts work from either half, and a narrow tab stacks them",
  { timeout: TEST_MS },
  async () => {
    await page.viewport(700, 700);
    const { tab, file } = makeTab("# Short\n\nA line.\n");
    await render(<Stage tab={tab} />);
    await waitForPage("A line.");
    const frame = page.frameLocator(page.getByTitle("Rendered page of a.md"));
    await frame.getByText("A line.").click();
    await userEvent.keyboard("{Control>}{Tab}{/Control}");
    await expect
      .poll(() => tabKeyList, { message: "Ctrl+Tab leaves the page" })
      .toEqual(["next_tab"]);
    await userEvent.keyboard(`{${MOD}>}{Shift>}v{/Shift}{/${MOD}}`);
    await expect
      .element(page.getByRole("radio", { name: "Source" }))
      .toBeChecked();
    await settle();
    await userEvent.keyboard(`{${MOD}>}k{/${MOD}}v`);
    await expect
      .element(page.getByRole("radio", { name: "Side by side" }))
      .toBeChecked();
    expect(file.readText(), "the v of the chord is not typed").toBe(
      "# Short\n\nA line.\n",
    );
    const box = page.getByRole("textbox", { name: "Text of a.md" });
    const source = box.element().closest(".cm-scroller");
    const sourceBottom = source?.getBoundingClientRect().bottom ?? 0;
    const pageTop = frameElement()?.getBoundingClientRect().top ?? 0;
    expect(pageTop, "the source is above the page").toBeGreaterThanOrEqual(
      sourceBottom - 1,
    );
  },
);

/**
 * - Gives a tab the font of the settings before its page shows, and another one after
 *
 * @example
 * Input: 20 px before the frame is there, then 10 px
 * Output: the root of the page is at 142.857% and then at 71.4286%, in each font
 */
test(
  "the rendered page takes the chosen font and size",
  { timeout: TEST_MS },
  async () => {
    const { tab } = makeTab("# Notes\n\n`code`\n");
    tab.setFont({ family: '"Courier New", monospace', sizePx: 20 });
    await render(<Stage tab={tab} />);
    await waitForPage("code");
    const rootStyle = (): string =>
      frameElement()?.contentDocument?.documentElement.style.cssText ?? "";
    await expect
      .poll(rootStyle, { timeout: WAIT_MS, message: "the first font" })
      .toContain("font-size: 142.857%");
    const code = inFrame("main code");
    expect(
      code === null
        ? ""
        : frameElement()?.contentWindow?.getComputedStyle(code).fontFamily,
      "code is in the chosen font",
    ).toContain("Courier New");

    tab.setFont({ family: "serif", sizePx: 10 });
    await expect
      .poll(rootStyle, { timeout: WAIT_MS, message: "the next font" })
      .toContain("font-size: 71.4286%");
    await tab.openInBrowser();
    expect(pageList.at(-1)?.body, "the copy looks the same").toContain(
      "html:root{--font-code: serif; font-size: 71.4286%;}",
    );
  },
);

/**
 * - Flips the Light page switch of the toolbar, and by its shortcut: each flip
 *   asks the core, and the notice that comes back turns the page in its frame
 * - The browser copy then gets the light page
 *
 * @example
 * Input: a click on Light page, then Cmd+K and L with the focus on the page
 * Output: the switch is on and the page is light, then the shortcut asks for the dark page
 */
test(
  "the light page switch turns the page and the copy",
  { timeout: TEST_MS },
  async () => {
    const askedList: boolean[] = [];
    const file = new EditorFile({
      folderNumber: 1,
      path: "docs/a.md",
      text: "# Light\n\nSome text.\n",
      head: { load_number: 1, is_read_only: false },
    });
    const tab: MarkdownTab = new MarkdownTab({
      file,
      framePlace: framePlace(),
      onOpenFile: () => undefined,
      onStatus: (message) => statusList.push(message),
      onLinkHover: () => undefined,
      onTabKey: () => undefined,
      isPageLight: false,
      onPageLightChange: (isLight) => {
        askedList.push(isLight);
        // The notice of the core, which every tab of every window gets
        tab.setPageLight(isLight);
      },
      isContentsShown: true,
      onContentsShownChange: () => undefined,
    });
    await render(<Stage tab={tab} />);
    await waitForPage("Some text.");
    const lightSwitch = page.getByRole("switch", { name: "Light page" });
    await expect
      .element(lightSwitch, { message: "the switch should be off at first" })
      .toHaveAttribute("aria-checked", "false");
    expect(inFrame("main")?.getAttribute("data-page")).toBe("dark");
    await lightSwitch.click();
    await expect
      .element(lightSwitch, { message: "the switch should be on" })
      .toHaveAttribute("aria-checked", "true");
    await expect
      .poll(() => inFrame("main")?.getAttribute("data-page"), {
        timeout: WAIT_MS,
        message: "the page in the frame should turn light",
      })
      .toBe("light");
    await page.getByRole("button", { name: "Open in browser" }).click();
    await expect
      .poll(() => pageList.at(-1)?.isLight, {
        timeout: WAIT_MS,
        message: "the copy should be the light page",
      })
      .toBe(true);
    const frame = page.frameLocator(page.getByTitle("Rendered page of a.md"));
    await frame.getByText("Some text.").click();
    await userEvent.keyboard(`{${MOD}>}k{/${MOD}}l`);
    await expect
      .poll(() => askedList, {
        timeout: WAIT_MS,
        message: "the shortcut on the page should ask for the dark page",
      })
      .toEqual([true, false]);
    logger.info("light_switch_checked", { askedList });
    await expect
      .element(lightSwitch, { message: "the switch should be off again" })
      .toHaveAttribute("aria-checked", "false");
  },
);

/**
 * - The Contents button shows for a page with headings, hides and shows the
 *   column beside a wide page through the settings, opens the panel on a
 *   narrow page, and goes in Source mode
 *
 * @example
 * Input: a page with a title and four sections at 1280 px, then at 700 px
 * Output: contents_button_checked with [false, true], and the panel opens
 */
test(
  "the contents button hides the column beside a wide page and opens the panel on a narrow one",
  { timeout: TEST_MS },
  async () => {
    await page.viewport(1280, 700);
    const { tab } = makeTab(
      "# Guide\n\nIntro.\n\n## One\n\nText one.\n\n## Two\n\n### Two a\n\n## Three\n",
    );
    await render(<Stage tab={tab} />);
    await waitForPage("Text one.");
    const button = page.getByRole("button", { name: "Contents" });
    await expect
      .element(button, { message: "the column stands beside a wide page" })
      .toHaveAttribute("aria-pressed", "true");
    expect(
      inFrame("nav.page-contents")?.hasAttribute("data-side"),
      "the frame stands the column beside the page",
    ).toBe(true);
    await button.click();
    await expect
      .element(button, { message: "a press hides the column" })
      .toHaveAttribute("aria-pressed", "false");
    expect(
      inFrame("nav.page-contents")?.hasAttribute("data-side"),
      "the frame hides the column",
    ).toBe(false);
    await button.click();
    logger.info("contents_button_checked", { askedContentsList });
    expect(askedContentsList, "each press asks the core").toEqual([
      false,
      true,
    ]);
    await page.viewport(700, 700);
    await expect
      .element(button, {
        message: "a narrow page keeps the contents behind the button",
      })
      .toHaveAttribute("aria-pressed", "false");
    await button.click();
    await expect
      .element(button, { message: "the press opens the panel" })
      .toHaveAttribute("aria-pressed", "true");
    expect(
      inFrame("nav.page-contents")?.hasAttribute("data-open"),
      "the frame shows the panel",
    ).toBe(true);
    expect(askedContentsList.length, "the panel asks the core nothing").toBe(2);
    tab.setMode("source");
    await expect
      .element(button, { message: "Source mode has no page, so no button" })
      .not.toBeInTheDocument();
  },
);

/**
 * - What the operator opened in the contents stays while the tab is open: the
 *   view goes when another tab comes, and the next one shows the same entries
 *   open; another tab of the same file starts at two levels
 *
 * @example
 * Input: an entry opened, the view removed and drawn again, then a new tab
 * Output: opened_entries_checked with ["h-two"], the third level back, then closed
 */
test(
  "the opened contents stay while the tab is open",
  { timeout: TEST_MS },
  async () => {
    await page.viewport(1280, 700);
    const text = "# Guide\n\nIntro.\n\n## One\n\n### Two\n\n#### Three\n";
    const { tab } = makeTab(text);
    const isDeepShown = (): boolean | undefined =>
      inFrame('nav a[href="#h-three"]')?.checkVisibility();
    const openEntry = (): string | null | undefined =>
      inFrame('nav a[href="#h-two"]')?.getAttribute("aria-expanded");
    const first = await render(<Stage tab={tab} />);
    await waitForPage("Intro.");
    await expect.poll(openEntry, { timeout: WAIT_MS }).toBe("false");
    await page
      .frameLocator(page.getByTitle("Rendered page of a.md"))
      .getByRole("button", { name: "Headings under Two", exact: true })
      .click();
    await expect
      .poll(() => tab.openEntryList, { message: "the tab keeps the entry" })
      .toEqual(["h-two"]);
    await first.unmount();
    expect(frameElement(), "the page goes with its view").toBeNull();
    const second = await render(<Stage tab={tab} />);
    await waitForPage("Intro.");
    await expect
      .poll(openEntry, {
        timeout: WAIT_MS,
        message: "the new page shows the entry open",
      })
      .toBe("true");
    expect(isDeepShown(), "with its third level").toBe(true);
    logger.info("opened_entries_checked", { idList: tab.openEntryList });
    await second.unmount();
    const other = makeTab(text);
    await render(<Stage tab={other.tab} />);
    await waitForPage("Intro.");
    await expect.poll(openEntry, { timeout: WAIT_MS }).toBe("false");
    expect(isDeepShown(), "a new tab starts at two levels").toBe(false);
  },
);
