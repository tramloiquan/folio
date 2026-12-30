//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { StrictMode } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import type { FramePlace } from "../src/frame_link";
import { logger as rootLogger } from "../src/sysconf";
import { LeaveQuestion, Workspace, WorkspaceScreen } from "../src/workspace";

import { edgeContrast, textContrast } from "./contrast";
import { FolderStandIn, REMOTE_FOLDER, TEST_FOLDER } from "./folder_stand_in";
import { notebookTextOf } from "./notebook_samples";
import {
  foundLine,
  panelHandlers,
  type PanelHandlers,
} from "./panels_stand_in";
import { reportPdf } from "./pdf_files";

const logger = rootLogger.bind({ src: "tests/workspace_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The command key of the shortcuts: Cmd on macOS, Ctrl elsewhere. */
const MOD = navigator.platform.startsWith("Mac") ? "Meta" : "Control";

/** The longest wait for the frame to draw, in milliseconds. */
const WAIT_MS = 20_000;

/** The longest wait for a save, which starts a second after the last key, in milliseconds. */
const SAVE_WAIT_MS = 5_000;

/** The time each test may take, in milliseconds. */
const TEST_MS = 60_000;

/** A made-up folder with a file of each kind that opens in this pass. */
const FILES: Readonly<Record<string, string>> = {
  "notes.md":
    "# Notes\n\n[Other](docs/other.md) and [Web](https://example.org/a?q=1)\n",
  "docs/other.md": "# Other\n\nThe other page.\n",
  "a.py": "a = 1\n",
  "b.py": "b = 2\n",
  "lines.py": "a = 1\nb = 2\nc = 3\nd = 4\n",
};

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

let core: FolderStandIn;
let workspace: Workspace;
/** How often the screen asked to reconnect. */
let reconnectCount = 0;

/** The frame page served from the test's own host, so the test can read it. */
function framePlace(): FramePlace {
  const url = new URL(
    "/tests/fixtures/markdown_frame_fixture.html",
    location.href,
  );
  url.searchParams.set("windowOrigin", location.origin);
  return { address: url.href, origin: url.origin };
}

/** Takes the place of the core with these files, and makes a workspace over them. */
function useFiles(files: Readonly<Record<string, string>>): void {
  core.remove();
  core = new FolderStandIn(files);
  workspace = new Workspace({
    folder: TEST_FOLDER,
    framePlace: framePlace(),
    isWebglAllowed: false,
  });
}

beforeEach(async () => {
  await page.viewport(1000, 700);
  core = new FolderStandIn(FILES);
  workspace = new Workspace({
    folder: TEST_FOLDER,
    framePlace: framePlace(),
    isWebglAllowed: false,
  });
});

afterEach(() => {
  core.remove();
});

/** Draws the screen, twice at the start as the window page does. */
async function drawScreen(): Promise<void> {
  await render(
    <StrictMode>
      <WorkspaceScreen
        onReconnect={() => {
          reconnectCount += 1;
        }}
        workspace={workspace}
      />
    </StrictMode>,
  );
  await expect
    .element(page.getByRole("tree", { name: "notes" }), {
      message: "the tree of the folder should show",
    })
    .toBeVisible();
}

/** Opens a file by a click on its row. */
async function clickFile(name: string): Promise<void> {
  await page.getByRole("treeitem", { name, exact: true }).click();
  await expect
    .element(tabNamed(name), { message: `${name} should be the open tab` })
    .toHaveAttribute("aria-selected", "true");
}

/** The tab whose name starts with this one. */
function tabNamed(name: string): ReturnType<typeof page.getByRole> {
  return page.getByRole("tab", { name: new RegExp(`^${name}`) });
}

/** The text area of a file. */
function textOf(name: string): ReturnType<typeof page.getByRole> {
  return page.getByRole("textbox", { name: `Text of ${name}` });
}

/** Waits until the cursor is in the text of a file, which lives in a shadow root. */
async function expectCursorIn(name: string, message: string): Promise<void> {
  await expect
    .poll(
      () => {
        const element = textOf(name).query();
        const root = element?.getRootNode();
        return (
          root instanceof ShadowRoot &&
          root.activeElement === element &&
          document.activeElement === root.host
        );
      },
      { message },
    )
    .toBe(true);
}

/** The words at the right end of the status bar. */
function saveWords(): string {
  const regions = document.querySelectorAll('footer [role="status"]');
  return regions[regions.length - 1]?.textContent ?? "";
}

/** Waits for the words of the save state. */
async function expectSaveWords(words: string): Promise<void> {
  await expect
    .poll(saveWords, {
      timeout: SAVE_WAIT_MS,
      message: `the status bar should say ${words}`,
    })
    .toBe(words);
}

/** The frame of the tab on the screen; those of other tabs may stay drawn behind it. */
function shownFrame(): HTMLIFrameElement | null {
  return (
    [...document.querySelectorAll("iframe")].find(
      (frame) => frame.closest('[data-shown="false"]') === null,
    ) ?? null
  );
}

/** Waits for the rendered page to hold a text. */
async function waitForPage(text: string): Promise<void> {
  await expect
    .poll(() => shownFrame()?.contentDocument?.body.textContent ?? "", {
      timeout: WAIT_MS,
      message: `the page should show ${text}`,
    })
    .toContain(text);
}

/** Lets the drawing and the calls settle. */
async function settle(ms = 200): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

//////////////////////////////////////////////////////////////////////
// WORKSPACE UI TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Opens a file, types, and changes the tab before the second of auto-save is over
 * - Walks back with Ctrl+Tab, and finds the text and its undo history as they were
 *
 * @example
 * Input: a click on a.py, "x", a click on b.py at once, then Ctrl+Tab and an undo
 * Output: "Saving…", a dot, a.py saved by the change of tab, and the cursor back in a.py
 */
test("a click opens a file to type in, and changing the tab saves it", async () => {
  await drawScreen();
  await clickFile("a.py");
  await expectCursorIn("a.py", "the cursor should be in the text");
  await expectSaveWords("Saved");
  await userEvent.keyboard("x");
  await expectSaveWords("Saving…");
  await expect
    .element(page.getByRole("tab", { name: "a.py , not saved yet" }))
    .toBeVisible();
  await clickFile("b.py");
  expect(core.files.get("a.py"), "the change of tab saves at once").toBe(
    "xa = 1\n",
  );
  await expectSaveWords("Saved");
  await expectCursorIn("b.py", "the cursor should be in b.py");

  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await expectCursorIn("a.py", "back to a.py");
  workspace.runCommand("undo");
  await userEvent.keyboard(`{${MOD}>}s{/${MOD}}`);
  await expect
    .poll(() => core.files.get("a.py"), { message: "the undo is saved" })
    .toBe("a = 1\n");
});

/**
 * - Lets a save fail, tries again, and closes the tab with both answers
 *
 * @example
 * Input: a save with no permission, Cmd+W, Enter on the question, then the red answer
 * Output: a red bar with the reason; Go back has the focus and keeps the text; only the red answer closes
 */
test("a failed save keeps the text, and closing asks first", async () => {
  core.refusals.set("save_file a.py", { kind: "no_permission" });
  await drawScreen();
  await clickFile("a.py");
  await userEvent.keyboard("mine ");
  await expect
    .element(page.getByRole("alert"), { message: "the red bar" })
    .toHaveTextContent(
      "This file could not be saved: this account has no permission for it. Your edits are kept here.Try again",
    );
  await expectSaveWords("Not saved: this account has no permission for it");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect
    .poll(() => core.count("save_file", "a.py"), { message: "a second try" })
    .toBeGreaterThanOrEqual(2);

  workspace.runCommand("close_tab");
  const dialog = page.getByRole("dialog", { name: "Close without saving?" });
  await expect
    .element(dialog.getByText(/^The edits in a\.py are not saved/))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Go back" }))
    .toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(textOf("a.py"), { message: "the text is still there" })
    .toHaveTextContent("mine a = 1");

  await page.getByTitle("Close a.py").click();
  await page.getByRole("button", { name: "Close and lose the edits" }).click();
  await expect.element(tabNamed("a.py")).not.toBeInTheDocument();
  expect(core.files.get("a.py"), "the file is as it was").toBe("a = 1\n");
  expect(core.count("discard_file", "a.py"), "the core forgets it").toBe(1);
  await expect
    .element(page.getByRole("button", { name: /^Go to File/ }), {
      message: "the hints of an empty workspace",
    })
    .toBeVisible();
});

/**
 * - Changes a file outside while an edit waits, looks at the other version, and keeps the own one
 *
 * @example
 * Input: "mine " typed, the file changed to "theirs", Load the other version, undo, Keep my version
 * Output: amber bars that say what shows, and the file holds the own text at the end
 */
test("a file that changed outside waits for the operator's answer", async () => {
  await drawScreen();
  await clickFile("a.py");
  await userEvent.keyboard("mine ");
  core.files.set("a.py", "theirs\n");
  workspace.applyNotice({
    kind: "folder_changed",
    folder_number: 7,
    path_list: ["a.py"],
  });
  await expect
    .element(
      page.getByText(/^This file changed on this computer after you opened it/),
    )
    .toBeVisible();
  await expectSaveWords("Not saved: the file was changed outside Folio");
  await page.getByRole("button", { name: "Load the other version" }).click();
  await expect.element(textOf("a.py")).toHaveTextContent("theirs");
  await expect
    .element(page.getByText(/Undo brings your own text back/))
    .toBeVisible();
  await expectCursorIn("a.py", "the text has the focus again");
  workspace.runCommand("undo");
  await expect.element(textOf("a.py")).toHaveTextContent("mine a = 1");
  expect(core.files.get("a.py"), "nothing is overwritten").toBe("theirs\n");
  await page.getByRole("button", { name: "Keep my version" }).click();
  await expectSaveWords("Saved");
  expect(core.files.get("a.py")).toBe("mine a = 1\n");
});

/**
 * - Closes the window while a save is slow, types meanwhile, and answers a failing one
 *
 * @example
 * Input: "x", leave(), then "lost" while the save is held back
 * Output: the locked screen takes no key, and the file holds "x"
 */
test("no key falls between the last save and the end of the window", async () => {
  await drawScreen();
  await clickFile("a.py");
  await userEvent.keyboard("x");
  const letGo = core.hold("save_file a.py");
  const leaving = workspace.leave();
  await settle();
  await userEvent.keyboard("lost");
  workspace.runCommand("close_tab");
  letGo();
  expect(await leaving, "the window may close").toBe(true);
  expect(core.files.get("a.py"), "only what was typed before").toBe("xa = 1\n");
  await expect.element(textOf("a.py")).toHaveTextContent("xa = 1");
  workspace.stay();
  await expectCursorIn("a.py", "the text has the focus again");
  await userEvent.keyboard("y");
  await expect.element(textOf("a.py")).toHaveTextContent("xya = 1");
});

/**
 * - Asks from a page whose screen is gone, as after a broken screen
 *
 * @example
 * Input: LeaveQuestion alone, with an edit that cannot be saved
 * Output: the question shows, and the red answer lets the window close
 */
test("a broken screen can still ask before edits are lost", async () => {
  core.keptEdits.set("a.py", "mine\n");
  core.refusals.set("save_file a.py", { kind: "failed", reason: "disk full" });
  await workspace.start();
  await render(<LeaveQuestion workspace={workspace} />);
  const leaving = workspace.leave();
  await page.getByRole("button", { name: "Close and lose the edits" }).click();
  expect(await leaving, "the window may close").toBe(true);
});

/**
 * - Opens a Markdown page, points at its links, and leaves it by keyboard
 *
 * @example
 * Input: a click on notes.md, the pointer on Web, a click on Other, then Ctrl+Tab from inside the page
 * Output: the frame does not get the focus, the whole target shows, docs/other.md opens, and notes.md is back
 */
test(
  "a page shows the full target of a link and opens files in tabs",
  { timeout: TEST_MS },
  async () => {
    await drawScreen();
    await clickFile("notes.md");
    await waitForPage("Web");
    expect(
      document.activeElement?.getAttribute("role"),
      "the click on the tree gives the frame no focus",
    ).toBe("treeitem");
    // The page of a file stays in the window behind the next one, so each is found by its name
    const frame = page.frameLocator(
      page.getByTitle(/^Rendered page of notes.md/),
    );
    await frame.getByText("Web").hover();
    await expect
      .element(page.getByTestId("link-target"))
      .toHaveTextContent("https://example.org/a?q=1");
    await frame.getByText("Other").click();
    await expect
      .element(tabNamed("other.md"), { message: "the link opens a tab" })
      .toHaveAttribute("aria-selected", "true");
    await expect
      .element(tabNamed("other.md"), {
        message: "the focus was in the page that is gone",
      })
      .toHaveFocus();
    await expect
      .element(page.getByTestId("link-target"))
      .not.toBeInTheDocument();
    await waitForPage("The other page.");
    await page
      .frameLocator(page.getByTitle(/^Rendered page of other.md/))
      .getByText("The other page.")
      .click();
    await userEvent.keyboard("{Control>}{Tab}{/Control}");
    await expect
      .element(tabNamed("notes.md"), { message: "Ctrl+Tab leaves the page" })
      .toHaveAttribute("aria-selected", "true");
    // Source by the keyboard of the page, as the operator does it, with no menu
    await page
      .frameLocator(page.getByTitle(/^Rendered page of notes.md/))
      .getByText("Web")
      .click();
    await userEvent.keyboard(
      navigator.platform.startsWith("Mac")
        ? "{Meta>}{Shift>}v{/Shift}{/Meta}"
        : "{Control>}{Shift>}v{/Shift}{/Control}",
    );
    await expect
      .element(page.getByRole("radio", { name: "Source" }))
      .toBeChecked();
    await expectCursorIn("notes.md", "the cursor should be in notes.md");
  },
);

/**
 * - The pages used last stay drawn behind the open tab, so going back to one
 *   finds its frame and its reading place, and the oldest one lets go of its own
 * - A page behind another tab keeps no focus and no open panel
 *
 * @example
 * Input: five Markdown files opened one after another, then a click on the tab of the fourth
 * Output: the frame of the fourth file as it was, and four frames in the window
 */
test("the pages used last stay drawn behind the open tab", async () => {
  const names = ["a.md", "b.md", "c.md", "d.md", "e.md"];
  useFiles(
    Object.fromEntries(
      names.map((name) => [
        name,
        `# Page ${name}\n\n## One\n\n## Two\n\n## Three\n\n${"A line of it.\n\n".repeat(200)}`,
      ]),
    ),
  );
  await drawScreen();
  const isPanelOpen = (): boolean =>
    shownFrame()?.contentDocument?.querySelector(
      "nav.page-contents[data-open]",
    ) != null;
  const frames: (HTMLIFrameElement | null)[] = [];
  for (const name of names) {
    await clickFile(name);
    await waitForPage(`Page ${name}`);
    frames.push(shownFrame());
    if (name === "d.md") {
      shownFrame()?.contentWindow?.scrollTo(0, 900);
      await page.getByRole("button", { name: "Contents" }).click();
      await expect.poll(isPanelOpen, { message: "the panel opens" }).toBe(true);
    }
  }
  expect(
    frames.map((frame) => frame?.isConnected),
    "the page used first lets go of its frame",
  ).toEqual([false, true, true, true, true]);
  expect(
    document.activeElement?.closest('[data-shown="false"]') ?? null,
    "a page behind another tab keeps no focus",
  ).toBeNull();

  await tabNamed("d.md").click();
  expect(shownFrame(), "the frame should be the same one").toBe(frames[3]);
  expect(
    shownFrame()?.contentWindow?.scrollY,
    "the page should stand where it was left",
  ).toBe(900);
  expect(isPanelOpen(), "the panel over the page should be closed").toBe(false);

  await tabNamed("a.md").click();
  await waitForPage("Page a.md");
  expect(
    document.querySelectorAll("iframe").length,
    "no more than four pages should be drawn",
  ).toBe(4);
});

/**
 * - Shows a target that is as long as a frame may send, on the smallest window
 *
 * @example
 * Input: 8,192 characters on 800 by 560 px
 * Output: the host shows, its length is told, and the bar stays inside the window
 */
test("a very long target keeps its start and stays in the window", async () => {
  await page.viewport(800, 560);
  const long = `https://evil.test/${"a".repeat(8_174)}`;
  useFiles({ "a.md": "# A\n" });
  await drawScreen();
  await clickFile("a.md");
  const content = workspace.getSnapshot().tabList[0]?.content;
  if (content?.kind === "text") {
    content.markdown?.hoverLink(long);
  }
  const target = page.getByTestId("link-target");
  await expect.element(target).toBeVisible();
  const shown = target.element().textContent;
  expect(shown.startsWith("https://evil.test/aaa"), "the host").toBe(true);
  expect(shown.endsWith("… (8,192 characters)"), "the length").toBe(true);
  const box = target.element().getBoundingClientRect();
  expect(box.top, "the start is on the screen").toBeGreaterThanOrEqual(0);
  expect(box.bottom, "the end is on the screen").toBeLessThanOrEqual(560);
});

/**
 * - Resizes the sidebar by keyboard and pointer, hides it, and asks for the files
 *
 * @example
 * Input: ArrowRight, Home, End, a drag of 40 px, a double click, then the two commands
 * Output: 280, 200, 480, 440, 264; the sidebar goes, and comes back with the focus on a row
 */
test("the sidebar is resized and hidden by mouse and keyboard", async () => {
  await drawScreen();
  const edge = page.getByRole("separator", { name: "Width of the sidebar" });
  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  const width = (): number => sidebar.element().getBoundingClientRect().width;
  expect(width(), "the first width").toBe(264);
  (edge.element() as HTMLElement).focus();
  for (const [key, size] of [
    ["{ArrowRight}", 280],
    ["{Home}", 200],
    ["{ArrowLeft}", 200],
    ["{End}", 480],
  ] as const) {
    await userEvent.keyboard(key);
    await expect.poll(width, { message: `after ${key}` }).toBe(size);
  }
  await expect.element(edge).toHaveAttribute("aria-valuenow", "480");
  await userEvent.dragAndDrop(edge, page.getByRole("contentinfo"), {
    sourcePosition: { x: 4, y: 300 },
    targetPosition: { x: 440, y: 10 },
  });
  expect(Math.abs(width() - 440), "the edge follows").toBeLessThanOrEqual(1);
  await edge.dblClick();
  await expect.poll(width, { message: "a double click" }).toBe(264);

  await clickFile("a.py");
  workspace.runCommand("toggle_sidebar");
  await expect.element(sidebar).not.toBeInTheDocument();
  workspace.runCommand("show_files");
  await expect.element(sidebar).toBeVisible();
  await expect
    .poll(() => document.activeElement?.getAttribute("role"), {
      message: "Show files puts the focus into the tree",
    })
    .toBe("treeitem");
  workspace.runCommand("toggle_sidebar");
  await expectCursorIn("a.py", "the focus goes back to the text");
});

/**
 * - Opens thirty files, two with one name and one with a hidden mark, and moves by keyboard
 *
 * @example
 * Input: Home, ArrowLeft, Delete in the strip, then the list button on 800 by 560 px
 * Output: the open tab is always in view, Delete keeps the focus in the strip, and the list fits the window
 */
test("many tabs scroll, and a list shows every open file", async () => {
  await page.viewport(800, 560);
  const files: Record<string, string> = { "docs/x.py": "", "x.py": "" };
  for (let index = 0; index < 30; index += 1) {
    files[`file${String(index)}.py`] = "";
  }
  files["evil\u202Egnp.py"] = "";
  useFiles(files);
  await drawScreen();
  for (const path of Object.keys(files)) {
    await workspace.openFile(path);
  }
  const strip = page.getByRole("tablist", { name: "Open tabs" });
  const isActiveInView = (): boolean => {
    const box = strip.element().getBoundingClientRect();
    const tab = strip
      .element()
      .querySelector('[role="tab"][aria-selected="true"]')
      ?.getBoundingClientRect();
    return (
      tab !== undefined &&
      tab.left >= box.left - 1 &&
      tab.right <= box.right + 1
    );
  };
  await expect.poll(isActiveInView, { message: "the last tab" }).toBe(true);
  await expect
    .element(page.getByRole("tab", { name: "evil⟨U+202E⟩gnp.py" }))
    .toBeVisible();

  const active = strip
    .element()
    .querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  active?.focus();
  await userEvent.keyboard("{Home}");
  await expect
    .element(page.getByRole("tab", { name: "x.py docs" }), {
      message: "Home reaches the first tab, which shows its folder",
    })
    .toHaveFocus();
  await expect.poll(isActiveInView, { message: "the first tab" }).toBe(true);
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(page.getByRole("tab", { name: "x.py ./" }))
    .toHaveFocus();
  await userEvent.keyboard("{Delete}");
  await expect
    .element(page.getByRole("tab", { name: "x.py", exact: true }), {
      message: "the other name is alone now, and the strip keeps the focus",
    })
    .toHaveFocus();
  expect(
    strip.element().querySelectorAll('[role="tab"][tabindex="0"]'),
    "one stop of Tab",
  ).toHaveLength(1);

  await page.getByRole("button", { name: "All open tabs" }).click();
  const menu = page.getByRole("menu", { name: "All open tabs" });
  await expect.element(menu).toBeVisible();
  const box = menu.element().getBoundingClientRect();
  logger.info("tab_menu", { top: box.top, bottom: box.bottom });
  expect(box.top, "the list starts in the window").toBeGreaterThanOrEqual(0);
  expect(box.bottom, "the list ends in the window").toBeLessThanOrEqual(560);
  await userEvent.keyboard("{End}{Enter}");
  await expectCursorIn("evil\u202Egnp.py", "the chosen file is open");
});

/**
 * - Reads the colors of the screen, and draws it under the content policy of the window page
 *
 * @example
 * Input: `style-src 'self'`, a failed save, and a tab that is not open
 * Output: text of at least 4.5:1, signs of at least 3:1, and no violation
 */
test("the screen keeps its contrast and the content policy", async () => {
  const violationList: string[] = [];
  document.addEventListener("securitypolicyviolation", (event) => {
    violationList.push(event.violatedDirective);
  });
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = "style-src 'self'";
  document.head.append(meta);
  core.refusals.set("save_file a.py", { kind: "no_permission" });
  await drawScreen();
  await clickFile("b.py");
  await clickFile("a.py");
  await userEvent.keyboard("x");
  await expectSaveWords("Not saved: this account has no permission for it");
  const textMap = {
    openTab: tabNamed("a.py").element(),
    otherTab: tabNamed("b.py").element(),
    openView: page.getByRole("tab", { name: "Files" }).element(),
    otherView: page.getByRole("tab", { name: "Search" }).element(),
    place: page.getByText("This computer · notes").element(),
    problem: document.querySelector('footer [data-tone="problem"]'),
  };
  for (const [name, element] of Object.entries(textMap)) {
    const ratio = element === null ? 0 : textContrast(element);
    logger.info("text_contrast", { name, ratio });
    expect(ratio, `${name} should be readable`).toBeGreaterThanOrEqual(4.5);
  }
  await userEvent.keyboard("{Shift}");
  const tab = tabNamed("a.py").element() as HTMLElement;
  tab.focus();
  expect(
    edgeContrast(tab, "outlineColor", true),
    "the focus ring should be visible",
  ).toBeGreaterThanOrEqual(3);
  expect(violationList, "nothing breaks the policy").toEqual([]);
});

/**
 * - Shows the lost connection over the tabs with Reconnect, keeps the text
 *   editable, counts the waiting file in the status bar, and takes the bar away
 *   once the edit is on the server
 *
 * @example
 * Input: a server folder, the notice lost, "mine " typed, then a new login
 * Output: "1 file waits for web-01" with no red bar, then "Saved" and "web-01 · Connected"
 */
test("a lost connection keeps the text and offers to reconnect", async () => {
  core.remove();
  core = new FolderStandIn(FILES);
  workspace = new Workspace({
    folder: REMOTE_FOLDER,
    framePlace: framePlace(),
  });
  reconnectCount = 0;
  await drawScreen();
  await clickFile("a.py");
  await expectCursorIn("a.py", "the cursor should be in the text");
  await expect
    .element(page.getByText("web-01 · Connected"), {
      message: "the status bar should say the connection",
    })
    .toBeVisible();

  core.refusals.set("save_file a.py", { kind: "connection_lost" });
  workspace.applyNotice({
    kind: "connection_changed",
    host: "web-01",
    state: "lost",
  });
  await userEvent.keyboard("mine ");
  await expectSaveWords("1 file waits for web-01");
  const lostText =
    "The connection to web-01 is lost. Your edits are kept here.";
  await expect
    .element(page.getByText(lostText), { message: "the bar should show" })
    .toBeVisible();
  expect(
    page.getByRole("alert").elements().length,
    "no red bar for a file that only waits",
  ).toBe(0);
  await expect
    .element(tabNamed("a.py"), { message: "the tab shows the dot" })
    .toHaveAccessibleName(/not saved yet/);
  const textMap = {
    bar: page.getByText(lostText).element(),
    waiting: document.querySelector('footer [data-tone="waiting"]'),
    greyRow: page.getByRole("treeitem", { name: "b.py" }).element(),
    chosenRow: page.getByRole("treeitem", { name: "a.py" }).element(),
  };
  for (const [name, element] of Object.entries(textMap)) {
    const ratio = element === null ? 0 : textContrast(element);
    logger.info("text_contrast", { name, ratio });
    expect(ratio, `${name} should be readable`).toBeGreaterThanOrEqual(4.5);
  }
  await page.getByRole("button", { name: "Reconnect" }).click();
  expect(reconnectCount, "Reconnect asks for the panel").toBe(1);

  core.refusals.clear();
  await workspace.noteConnected();
  workspace.activateTab(workspace.getSnapshot().activeId ?? 0, "text");
  await expectSaveWords("Saved");
  await expect
    .poll(() => page.getByText(lostText).elements().length, {
      message: "the bar should go away",
    })
    .toBe(0);
  expect(core.files.get("a.py"), "the typed text is on the server").toBe(
    "mine a = 1\n",
  );
  await expectCursorIn("a.py", "the cursor is back in the text");
  await expect.element(page.getByText("web-01 · Connected")).toBeVisible();
});

//////////////////////////////////////////////////////////////////////
// TERMINAL, SEARCH, AND QUICK OPEN TESTS
//////////////////////////////////////////////////////////////////////

/** A workspace over these files, with the made-up shell, search, and file list of quick open. */
function usePanels(
  folder = TEST_FOLDER,
  isMac = navigator.platform.startsWith("Mac"),
): PanelHandlers {
  const panel = panelHandlers(Object.keys(FILES));
  core.remove();
  core = new FolderStandIn(FILES, panel.handlers);
  workspace = new Workspace({
    folder,
    framePlace: framePlace(),
    isWebglAllowed: false,
    isMac,
  });
  return panel;
}

/** Says that the shell started, and prints a prompt. */
function startShell(): void {
  core.core.send("open_terminal", {
    kind: "started",
    terminal_number: 1,
    host: null,
  });
  core.core.send("open_terminal", { kind: "output", data: btoa("$ ") });
}

/** Waits until the keyboard is in the shell. */
async function expectShellFocus(message: string): Promise<void> {
  await expect
    .poll(() => workspace.terminal?.isFocused(), {
      message,
      timeout: WAIT_MS,
    })
    .toBe(true);
}

/** The view of the terminal tab, found by its name. */
function terminalView(): ReturnType<typeof page.getByRole> {
  return page.getByRole("region", { name: "Terminal: This computer" });
}

/**
 * - Opens the terminal as a tab from the hint of the empty editor, over the
 *   whole content area, and goes back and forth with a file while the shell
 *   runs on and keeps its output and its size
 *
 * @example
 * Input: a click on Terminal, "ls" and Enter, a.py opened, output while a.py shows, the command Terminal twice
 * Output: a tab "Terminal: This computer", the core got "ls\r", one shell, the output on the way back, and a.py shown again
 */
test(
  "the terminal opens as a tab and keeps its shell behind another tab",
  { timeout: TEST_MS },
  async () => {
    const { calls } = usePanels();
    await page.viewport(1000, 700);
    await drawScreen();
    await page.getByRole("button", { name: /^Terminal/ }).click();
    await expect
      .element(tabNamed("Terminal: This computer"), {
        message: "the terminal is a tab of the strip",
        timeout: WAIT_MS,
      })
      .toHaveAttribute("aria-selected", "true");
    await expect.element(terminalView()).toBeVisible();
    await expect
      .poll(() => calls.openCount(), {
        message: "the shell should be asked for",
      })
      .toBe(1);
    startShell();
    await expectShellFocus(
      "opening the terminal gives the keyboard to the shell",
    );
    await userEvent.keyboard("ls{Enter}");
    await expect
      .poll(() => calls.keyText(), { message: "the keys reach the shell" })
      .toBe("ls\r");
    const shownBox = terminalView().element().getBoundingClientRect();
    const contentId = tabNamed("Terminal: This computer")
      .element()
      .getAttribute("aria-controls");
    const contentBox =
      contentId === null
        ? undefined
        : document.getElementById(contentId)?.getBoundingClientRect();
    logger.info("terminal_box", { shownBox, contentBox });
    expect(shownBox.height, "the terminal takes the whole content area").toBe(
      contentBox?.height,
    );
    expect(
      page.getByRole("separator", { name: /terminal/i }).elements().length,
      "the terminal has no edge of its own",
    ).toBe(0);
    const resizeCount = calls.resizeList.length;

    await page.getByRole("treeitem", { name: "a.py" }).click();
    await expect
      .element(tabNamed("a.py"))
      .toHaveAttribute("aria-selected", "true");
    const hidden = document.querySelector("section[data-shown='false']");
    expect(hidden, "the terminal stays drawn out of sight").not.toBe(null);
    expect(
      hidden?.getBoundingClientRect().height,
      "out of sight it keeps its size",
    ).toBe(shownBox.height);
    core.core.send("open_terminal", {
      kind: "output",
      data: btoa("built while a.py showed\r\n"),
    });
    await expect
      .poll(() => workspace.terminal?.getScreenText(), {
        message: "the shell runs on behind another tab",
      })
      .toContain("built while a.py showed");

    workspace.runCommand("toggle_terminal");
    await expect.element(terminalView()).toBeVisible();
    await expectShellFocus(
      "going to the terminal gives the keyboard to the shell",
    );
    expect(calls.openCount(), "the shell was not started again").toBe(1);
    expect(
      calls.resizeList.length,
      "the shell got no new size from the change of tab",
    ).toBe(resizeCount);
    workspace.runCommand("toggle_terminal");
    await expect
      .element(tabNamed("a.py"), {
        message: "the way out goes back to the tab used before",
      })
      .toHaveAttribute("aria-selected", "true");
    await expectCursorIn("a.py", "the cursor is back in the text");
    expect(calls.openCount(), "the shell still runs").toBe(1);
  },
);

/**
 * - Closes an idle terminal tab with no question, and asks first while a
 *   program runs in it, on its close button and when the window closes
 *
 * @example
 * Input: a running program, the close button, Go back, the close button, End and close; a new idle shell, its close; a running program and leave() twice
 * Output: the dialog, the tab kept, the tab gone and its shell ended; no dialog; leave false after Go back and true after End and close
 */
test(
  "closing the terminal tab asks only while a program runs",
  { timeout: TEST_MS },
  async () => {
    const { calls } = usePanels();
    await drawScreen();
    workspace.runCommand("toggle_terminal");
    await expect.poll(() => calls.openCount(), { timeout: WAIT_MS }).toBe(1);
    startShell();
    await expect
      .poll(() => workspace.terminal?.getSnapshot().status)
      .toBe("running");
    calls.setBusy(true);
    const closeButton = page.getByRole("button", {
      name: "Close Terminal: This computer",
      includeHidden: true,
    });
    await closeButton.click({ force: true });
    const dialog = page.getByRole("dialog", {
      name: "End the running program?",
    });
    await expect
      .element(dialog, { message: "a running program asks first" })
      .toBeVisible();
    await expect
      .element(
        page.getByText(/A program still runs in Terminal: This computer/),
      )
      .toBeVisible();
    await page.getByRole("button", { name: "Go back" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(workspace.terminal, "Go back keeps the shell").not.toBe(null);

    await closeButton.click({ force: true });
    await page.getByRole("button", { name: "End and close" }).click();
    await expect
      .poll(() => workspace.terminal, { message: "the tab is gone" })
      .toBe(null);
    await expect
      .poll(() => core.core.countStreams("open_terminal"), {
        message: "closing the tab ends its shell",
      })
      .toBe(0);

    calls.setBusy(false);
    workspace.runCommand("toggle_terminal");
    await expect.poll(() => calls.openCount(), { timeout: WAIT_MS }).toBe(2);
    core.core.send("open_terminal", {
      kind: "started",
      terminal_number: 2,
      host: null,
    });
    await expect
      .poll(() => workspace.terminal?.getSnapshot().status)
      .toBe("running");
    workspace.runCommand("close_tab");
    await expect
      .poll(() => workspace.terminal, { message: "an idle shell just closes" })
      .toBe(null);
    expect(
      page.getByRole("dialog").elements().length,
      "no question for an idle shell",
    ).toBe(0);

    workspace.runCommand("toggle_terminal");
    await expect.poll(() => calls.openCount(), { timeout: WAIT_MS }).toBe(3);
    core.core.send("open_terminal", {
      kind: "started",
      terminal_number: 3,
      host: null,
    });
    await expect
      .poll(() => workspace.terminal?.getSnapshot().status)
      .toBe("running");
    calls.setBusy(true);
    const staying = workspace.leave();
    await expect
      .element(dialog, { message: "closing the window asks too" })
      .toBeVisible();
    await page.getByRole("button", { name: "Go back" }).click();
    expect(await staying, "Go back keeps the window").toBe(false);
    const leaving = workspace.leave();
    await expect.element(dialog).toBeVisible();
    await page.getByRole("button", { name: "End and close" }).click();
    expect(await leaving, "End and close lets the window close").toBe(true);
  },
);

/**
 * - Gives a shell the control byte of a key that the Ubuntu menu took, and runs the command on macOS
 *
 * @example
 * Input: close_tab and toggle_sidebar with the keyboard in the shell, on Ubuntu and on macOS
 * Output: Ubuntu sends "\x17" and "\x02" and keeps the sidebar; macOS hides the sidebar
 */
test(
  "the keys that the Ubuntu menu took go to the shell",
  { timeout: TEST_MS },
  async () => {
    const { calls } = usePanels(TEST_FOLDER, false);
    await drawScreen();
    workspace.runCommand("toggle_terminal");
    await expect.poll(() => calls.openCount(), { timeout: WAIT_MS }).toBe(1);
    startShell();
    await expectShellFocus("the keyboard is in the shell");
    // The Ubuntu menu bar carries these three; the shell takes the other Ctrl keys itself
    for (const command of [
      "toggle_sidebar",
      "go_to_file",
      "close_tab",
    ] as const) {
      workspace.runCommand(command);
    }
    await expect
      .poll(() => calls.keyText(), { message: "each key is a control byte" })
      .toBe("\x02\x10\x17");
    expect(
      workspace.getSnapshot().isSidebarShown,
      "no command ran in the window",
    ).toBe(true);
    expect(
      workspace.getSnapshot().isQuickOpenShown,
      "Go to File did not open the box",
    ).toBe(false);
  },
);

/**
 * - Runs the command on macOS, where the shell gets the Ctrl keys itself
 *
 * @example
 * Input: toggle_sidebar with the keyboard in the shell on macOS
 * Output: the sidebar is hidden and the shell got no byte
 */
test(
  "on macOS a menu command runs even with the keyboard in the shell",
  { timeout: TEST_MS },
  async () => {
    const { calls } = usePanels(TEST_FOLDER, true);
    await drawScreen();
    workspace.runCommand("toggle_terminal");
    await expect.poll(() => calls.openCount(), { timeout: WAIT_MS }).toBe(1);
    startShell();
    await expectShellFocus("the keyboard is in the shell");
    workspace.runCommand("toggle_sidebar");
    expect(workspace.getSnapshot().isSidebarShown, "the sidebar hides").toBe(
      false,
    );
    expect(calls.keyText(), "the shell got no byte").toBe("");
  },
);

/**
 * - Chooses the Search view by click and by arrow key, and keeps the tree
 *
 * @example
 * Input: a click on Search, then ArrowLeft on the tab row
 * Output: the field has the keyboard, then the tree shows again
 */
test(
  "the sidebar has two views, Files and Search",
  { timeout: TEST_MS },
  async () => {
    usePanels();
    await drawScreen();
    await page.getByRole("tab", { name: "Search" }).click();
    await expect
      .element(page.getByRole("textbox", { name: "Search in the folder" }), {
        message: "the field of the search has the keyboard",
      })
      .toHaveFocus();
    await expect
      .element(page.getByRole("tree", { name: "notes" }), {
        message: "the tree is hidden",
      })
      .not.toBeInTheDocument();
    page.getByRole("tab", { name: "Search" }).element().focus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect
      .element(page.getByRole("tab", { name: "Files" }))
      .toHaveAttribute("aria-selected", "true");
    await expect
      .element(page.getByRole("tree", { name: "notes" }), {
        message: "the tree shows again",
      })
      .toBeVisible();
  },
);

/**
 * - Searches, and opens a result at its line, a Markdown result in Source mode
 *
 * @example
 * Input: "c" typed, a match on line 3 of lines.py, a click, then "X" typed
 * Output: lines.py holds "Xc = 3" on its third line; a match in notes.md opens Source
 */
test(
  "a result opens its file with the cursor at the found line",
  { timeout: TEST_MS },
  async () => {
    const { calls } = usePanels();
    await drawScreen();
    workspace.runCommand("search_in_folder");
    const field = page.getByRole("textbox", { name: "Search in the folder" });
    await expect.element(field).toHaveFocus();
    await userEvent.type(field, "c");
    await expect
      .poll(() => core.core.countStreams("search_text"), {
        message: "the search starts after the typing",
        timeout: WAIT_MS,
      })
      .toBe(1);
    expect(calls.searchList[0]?.pattern, "the pattern is what was typed").toBe(
      "c",
    );
    core.core.send("search_text", {
      kind: "started",
      uses_extended_patterns: false,
    });
    core.core.send("search_text", foundLine("lines.py", 3, "c = 3", 0, 1));
    core.core.send("search_text", foundLine("notes.md", 1, "# Notes", 2, 3));
    core.core.send("search_text", { kind: "done", is_cut: false });
    await expect
      .element(page.getByText("2 matches in 2 files"), { timeout: WAIT_MS })
      .toBeVisible();

    await page.getByRole("button", { name: /c = 3/ }).click();
    await expectCursorIn("lines.py", "the cursor is in the opened file");
    await userEvent.keyboard("X");
    await expect
      .poll(() => core.files.get("lines.py"), {
        message: "the typed letter is at the start of line 3",
        timeout: SAVE_WAIT_MS * 2,
      })
      .toBe("a = 1\nb = 2\nXc = 3\nd = 4\n");

    await page.getByRole("button", { name: /# Notes/ }).click();
    await expect
      .element(page.getByRole("radio", { name: "Source" }), {
        message: "a Markdown result opens in Source mode",
        timeout: WAIT_MS,
      })
      .toBeChecked();
  },
);

/**
 * - Takes the selected word into the search field
 *
 * @example
 * Input: "a =" selected in a.py, then Search in Folder
 * Output: the field holds "a ="
 */
test(
  "Search in Folder takes the selected text",
  { timeout: TEST_MS },
  async () => {
    usePanels();
    await drawScreen();
    await clickFile("a.py");
    await expectCursorIn("a.py", "the cursor is in the text");
    await userEvent.keyboard(
      "{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}",
    );
    workspace.runCommand("search_in_folder");
    await expect
      .element(page.getByRole("textbox", { name: "Search in the folder" }), {
        message: "the selection is the pattern",
      })
      .toHaveValue("a =");
  },
);

/**
 * - Opens a file by its name from the hint, and lists it first the next time
 *
 * @example
 * Input: a click on Go to File, "ines", Enter, then Go to File again
 * Output: lines.py is open; the box lists lines.py first
 */
test("quick open finds a file by its name", { timeout: TEST_MS }, async () => {
  usePanels();
  await drawScreen();
  await page.getByRole("button", { name: /^Go to File/ }).click();
  const field = page.getByRole("combobox", { name: "Go to file" });
  await expect.element(field, { timeout: WAIT_MS }).toHaveFocus();
  await userEvent.type(field, "ines");
  await expect
    .element(page.getByRole("option", { name: "lines.py" }), {
      timeout: WAIT_MS,
    })
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(field).not.toBeInTheDocument();
  await expectCursorIn("lines.py", "the opened file has the cursor");
  workspace.runCommand("go_to_file");
  await expect
    .element(page.getByRole("option", { name: "lines.py" }), {
      message: "the file opened last is listed with nothing typed",
      timeout: WAIT_MS,
    })
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(field).not.toBeInTheDocument();
});

//////////////////////////////////////////////////////////////////////
// PDF AND FILE ACTION TESTS
//////////////////////////////////////////////////////////////////////

/** A workspace over these files, where each PDF file holds a report of this many pages. */
function usePdfFiles(
  files: Readonly<Record<string, string>>,
  pageCount: number,
): void {
  const bytes = new Uint8Array(reportPdf(pageCount));
  const url = new URL("/tests/fixtures/pdf_frame_fixture.html", location.href);
  url.searchParams.set("windowOrigin", location.origin);
  let offset = 0;
  core.remove();
  core = new FolderStandIn(files, {
    load_pdf: () => {
      offset = 0;
      setTimeout(() => {
        core.core.send("load_pdf", {
          kind: "started",
          pdf_number: 3,
          byte_count: bytes.length,
        });
      }, 5);
    },
    read_pdf_chunk: () => {
      const piece = bytes.slice(offset, offset + 65_536);
      offset += piece.length;
      return {
        answer: { read_byte_count: offset, is_whole: piece.length === 0 },
        payload: piece,
      };
    },
  });
  workspace = new Workspace({
    folder: TEST_FOLDER,
    framePlace: framePlace(),
    pdfFramePlace: { address: url.href, origin: url.origin },
    isWebglAllowed: false,
  });
}

/**
 * - Opens a PDF file in its own tab, keeps its page while another tab is
 *   shown, and drops the frame when the tab closes
 *
 * @example
 * Input: a click on paper.pdf, page 7, a click on a.py and back, then Close Tab
 * Output: "of 12" with the focus in the pages; page 7 still, from the same frame; no frame at the end
 */
test(
  "a PDF keeps its page while another tab is shown",
  { timeout: TEST_MS },
  async () => {
    usePdfFiles({ "a.py": "a = 1\n", "paper.pdf": "%PDF" }, 12);
    await drawScreen();
    await clickFile("paper.pdf");
    await expect
      .element(page.getByText("of 12"), {
        timeout: WAIT_MS,
        message: "the file should open in the PDF tab",
      })
      .toBeVisible();
    await expect
      .poll(() => document.activeElement?.tagName, {
        message: "the pages take the keyboard",
      })
      .toBe("IFRAME");
    const field = page.getByRole("textbox", { name: "Page" });
    await field.fill("7");
    await userEvent.keyboard("{Enter}");
    await expect.element(field, { timeout: WAIT_MS }).toHaveValue("7");
    const frame = document.querySelector("iframe");

    await clickFile("a.py");
    await expectCursorIn("a.py", "the text takes the keyboard");
    expect(frame?.checkVisibility(), "the PDF is off the screen").toBe(false);
    await clickFile("paper.pdf");
    await expect.element(field).toHaveValue("7");
    expect(document.querySelector("iframe"), "the frame stayed").toBe(frame);

    workspace.runCommand("close_tab");
    await expect
      .poll(() => document.querySelector("iframe"), {
        message: "the frame goes with the tab",
      })
      .toBeNull();
  },
);

/**
 * - Renames the open file in the tree, and leaves its tab with the text in it
 *
 * @example
 * Input: a.py open with a typed x, Rename in the right-click menu of its row, then "c.py" and Enter
 * Output: a tab c.py with the edit, a file c.py, and no file a.py
 */
test("a rename in the tree takes the open tab with it", async () => {
  await drawScreen();
  await clickFile("a.py");
  await expectCursorIn("a.py", "the cursor should be in the text");
  await userEvent.keyboard("x");
  // The right-click menu of the row, with no menu bar
  await page
    .getByRole("treeitem", { name: "a.py", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const field = page.getByRole("textbox", { name: "New name of a.py" });
  await expect
    .element(field, { message: "the row turns into a name field" })
    .toHaveFocus();
  await field.fill("c.py");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(tabNamed("c.py"))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => core.files.get("c.py"), { message: "the edit moved with it" })
    .toBe("xa = 1\n");
  expect(core.files.has("a.py"), "no file of the old name comes back").toBe(
    false,
  );
  await expect
    .element(textOf("c.py"), { message: "the text shows under the new name" })
    .toBeVisible();
});

/**
 * - A click on a notebook opens its cells with the focus on the first one, an
 *   edit is saved by a change of tab, and Delete can be undone in the status bar
 *
 * @example
 * Input: a click on prices.ipynb, Enter, "y", a click on a.py, back again, D D, and Undo
 * Output: logs notebook_used with the saved text, and the cell is back
 */
test("a notebook opens, edits, and undoes in the window", async () => {
  const text = notebookTextOf([
    { type: "code", id: "first", source: "x = 1" },
    { type: "code", id: "second", source: "z = 3" },
  ]);
  useFiles({ "a.py": "a = 1\n", "prices.ipynb": text });
  await drawScreen();
  await clickFile("prices.ipynb");
  const focused = (): string | null | undefined =>
    document.activeElement?.getAttribute("data-cell");
  await expect
    .poll(focused, { message: "the first cell should have the focus" })
    .toBe("first");
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("y");
  await clickFile("a.py");
  await expect
    .poll(() => core.files.get("prices.ipynb"), {
      message: "the change of tab should save the cell",
    })
    .toBe(text.replace("x = 1", "yx = 1"));
  await clickFile("prices.ipynb");
  await userEvent.keyboard("{Escape}");
  await expect.poll(focused).toBe("first");
  await userEvent.keyboard("dd");
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect.element(undo, { message: "Undo should be there" }).toBeVisible();
  expect(focused(), "the next cell should be chosen").toBe("second");
  await undo.click();
  await expect
    .poll(focused, { message: "the cell should be back and chosen" })
    .toBe("first");
  workspace.runCommand("redo");
  await expect
    .poll(focused, { message: "Redo of the menu should reach the cells" })
    .toBe("second");
  workspace.runCommand("undo");
  await expect.poll(focused, { message: "and so should Undo" }).toBe("first");
  logger.info("notebook_used", { saved: core.files.get("prices.ipynb") });
  await expect
    .element(undo, { message: "a used button should go" })
    .not.toBeInTheDocument();
});

/**
 * - A JSON Lines file that is too large shows its start under why, with the
 *   cursor in it, and takes no typing
 *
 * @example
 * Input: a click on trace.jsonl, which the core refuses as too large
 * Output: logs start_on_screen, a bar with both sizes, and the first lines
 */
test(
  "a large JSON Lines file shows its first lines and says why",
  async () => {
    useFiles({ "trace.jsonl": '{"id": 1}\n{"id": 2}\n' });
    core.refusals.set("open_file trace.jsonl", {
      kind: "too_large",
      byte_count: 100 * 1024 * 1024,
      max_byte_count: 10 * 1024 * 1024,
    });
    await drawScreen();
    await clickFile("trace.jsonl");
    await expect
      .element(
        page.getByRole("status").filter({ hasText: "This file is 100 MB" }),
        {
          message: "the bar should say why",
        },
      )
      .toBeVisible();
    await expect
      .element(textOf("trace.jsonl"), { message: "the text should show" })
      .toHaveTextContent('{"id": 1}{"id": 2}');
    await expectCursorIn("trace.jsonl", "the cursor should be in the text");
    await userEvent.keyboard("x(");
    logger.info("start_on_screen", {
      text: textOf("trace.jsonl").element().textContent,
    });
    await expect
      .element(textOf("trace.jsonl"), { message: "nothing should be typed" })
      .toHaveTextContent('{"id": 1}{"id": 2}');
  },
  TEST_MS,
);
