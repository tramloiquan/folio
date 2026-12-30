//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import { CoreError, installCoreStandIn } from "../src/bridge_client";
import { EditorFile } from "../src/editor";
import {
  createModeKeyReader,
  endsModeChord,
  readTabKey,
  type ToFrame,
} from "../src/frame_link";
import { MarkdownTab } from "../src/markdown_tab";
import { ImageFeed } from "../src/markdown_tab/image_feed";
import { readLinkTarget, showTarget } from "../src/markdown_tab/link_target";
import { ScrollSync } from "../src/markdown_tab/scroll_sync";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/markdown_tab.test.ts" });

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/** A tab of `docs/a.md`, and what it told the workspace. */
function makeTab(): {
  readonly tab: MarkdownTab;
  readonly openedList: string[];
  readonly statusList: string[];
  readonly hoverList: (string | null)[];
  readonly askedLightList: boolean[];
  readonly askedContentsList: boolean[];
} {
  const askedLightList: boolean[] = [];
  const askedContentsList: boolean[] = [];
  const openedList: string[] = [];
  const statusList: string[] = [];
  const hoverList: (string | null)[] = [];
  const tab = new MarkdownTab({
    file: new EditorFile({
      folderNumber: 1,
      path: "docs/a.md",
      text: "# A\n",
      head: { load_number: 1, is_read_only: false },
    }),
    onOpenFile: (path) => openedList.push(path),
    onStatus: (message) => statusList.push(message),
    onLinkHover: (target) => hoverList.push(target),
    onTabKey: () => undefined,
    isPageLight: false,
    onPageLightChange: (isLight) => askedLightList.push(isLight),
    isContentsShown: true,
    onContentsShownChange: (isShown) => askedContentsList.push(isShown),
  });
  return {
    tab,
    openedList,
    statusList,
    hoverList,
    askedLightList,
    askedContentsList,
  };
}

/** A key press, as far as the mode shortcuts read it. */
function press(
  key: string,
  held: { meta?: boolean; ctrl?: boolean; shift?: boolean } = {},
): KeyboardEvent {
  // The reader looks at these fields only, and Node has no KeyboardEvent
  return {
    key,
    metaKey: held.meta ?? false,
    ctrlKey: held.ctrl ?? false,
    shiftKey: held.shift ?? false,
    altKey: false,
    isComposing: false,
  } as KeyboardEvent;
}

//////////////////////////////////////////////////////////////////////
// MARKDOWN TAB TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the targets that a file can write
 *
 * @example
 * Input: "#usage", "HTTPS://a.test", "../ghi%20ch%C3%BA.md#x", "javascript:alert(1)"
 * Output: heading, web, file "../ghi chú.md", none
 */
test("a link means a heading, a web address, a file, or nothing", () => {
  const read = (target: string): unknown => readLinkTarget(target);
  expect(read("#usage"), "a heading").toEqual({
    kind: "heading",
    anchor: "usage",
  });
  for (const address of ["HTTPS://a.test/x", "http://a.test", "mailto:a@b.c"]) {
    expect(read(address), address).toEqual({ kind: "web", address });
  }
  expect(read("../ghi%20ch%C3%BA.md?x=1#muc"), "a file").toEqual({
    kind: "file",
    link: "../ghi chú.md",
  });
  for (const target of [
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "vscode://x",
    "//a.test/x",
    "C:\\x",
    "",
    "#",
    "?q",
    `#${"a".repeat(600)}`,
  ]) {
    expect(read(target), target.slice(0, 30)).toEqual({ kind: "none" });
  }
  expect(showTarget("https://a.test/\u202Egnp"), "no hidden mark").toBe(
    "https://a.test/%E2%80%AEgnp",
  );
});

/**
 * - Passes scroll reports and edits to the rule of Side by side, at given times
 *
 * @example
 * Input: a scroll of the editor at 5000, then one of the page at 5050
 * Output: the first drives the page, and the second is its echo
 */
test("only the operator's own scroll moves the other half", () => {
  const sync = new ScrollSync();
  const source = sync.judgeSource("side_by_side", 5_000);
  expect(source, "the editor leads").toEqual({
    isKept: true,
    isOtherDriven: true,
  });
  expect(sync.judgePage("side_by_side", 5_050).isKept, "the echo").toBe(false);
  expect(
    sync.judgePage("side_by_side", 6_000).isOtherDriven,
    "a later scroll of the page is the operator's",
  ).toBe(true);
  expect(sync.judgeSource("side_by_side", 6_100).isKept, "its echo").toBe(
    false,
  );
  sync.noteEdit(9_000);
  expect(
    sync.judgeSource("side_by_side", 9_010),
    "the editor follows its cursor",
  ).toEqual({ isKept: true, isOtherDriven: false });
  expect(
    sync.judgePage("side_by_side", 9_500).isKept,
    "the page shows the edit",
  ).toBe(false);
  sync.hold();
  expect(sync.judgePage("page", 20_000).isKept, "a mode change").toBe(false);
  sync.release();
  expect(sync.judgePage("page", 20_000).isKept, "page alone").toBe(true);
  expect(sync.judgePage("source", 20_000).isKept, "a hidden page").toBe(false);
});

/**
 * - Presses the two shortcuts
 *
 * @example
 * Input: Cmd+Shift+V, then Cmd+K and V, then a plain V, and the V that an input method types
 * Output: toggle_source, side_by_side, and nothing
 */
test("the two mode shortcuts are read from the keys", () => {
  const read = createModeKeyReader(true);
  expect(read(press("V", { meta: true, shift: true }), 0).key).toBe(
    "toggle_source",
  );
  expect(read(press("k", { meta: true }), 10)).toEqual({
    isUsed: true,
    key: null,
    chordEndMs: 2_010,
  });
  expect(
    endsModeChord("v", 2_010, 15),
    "an input method's V ends the waiting chord",
  ).toBe(true);
  expect(read(press("Shift"), 20).isUsed, "a held key passes").toBe(false);
  expect(read(press("v"), 30).key).toBe("side_by_side");
  expect(read(press("v"), 40).isUsed, "a v is typed").toBe(false);
  read(press("k", { meta: true }), 100);
  expect(read(press("v"), 5_000).isUsed, "the chord ran out").toBe(false);
  read(press("k", { meta: true }), 6_000);
  expect(read(press("l"), 6_100).key, "Cmd+K then L").toBe("toggle_light_page");
  const readLinux = createModeKeyReader(false);
  readLinux(press("k", { ctrl: true }), 0);
  expect(readLinux(press("l"), 10).key, "Ctrl+K then L on Ubuntu").toBe(
    "toggle_light_page",
  );
});

/**
 * - Flips the light page from the switch and from its shortcut, which only
 *   asks the core, and turns the page once the settings say so
 *
 * @example
 * Input: flipPageLight() on the dark page, then setPageLight(true), then the shortcut
 * Output: the core is asked for true, the page turns light, then it is asked for false
 */
test("the light page switch asks the core and follows the settings", () => {
  const { tab, askedLightList } = makeTab();
  expect(tab.getSnapshot().isPageLight, "the dark page comes first").toBe(
    false,
  );
  const shownList: boolean[] = [];
  tab.attachView({
    buildBody: () => Promise.resolve(""),
    find: () => undefined,
    scrollToHeading: () => undefined,
    focusPage: () => undefined,
    setFont: () => undefined,
    setPageLight: (isLight) => shownList.push(isLight),
    setContentsShown: () => undefined,
    toggleContents: () => undefined,
  });
  tab.flipPageLight();
  logger.info("page_light_asked", { askedLightList });
  expect(askedLightList, "the flip asks the core").toEqual([true]);
  expect(
    tab.getSnapshot().isPageLight,
    "the page waits for the notice of the core",
  ).toBe(false);
  tab.setPageLight(true);
  expect(tab.getSnapshot().isPageLight, "the notice turns the page").toBe(true);
  expect(shownList, "the page on the screen turns at once").toEqual([true]);
  tab.runModeKey("toggle_light_page");
  expect(askedLightList, "the shortcut asks for the dark page").toEqual([
    true,
    false,
  ]);
  expect(tab.getSnapshot().mode, "the mode stays").toBe("page");
});

/**
 * - Runs the Contents button: with room beside the page it only asks the core
 *   and follows the settings; without room it opens the panel of the page
 *
 * @example
 * Input: pressContents() with room, setContentsShown(false), then pressContents() without room
 * Output: the core is asked for false, the page hides the column, then the panel is asked for once
 */
test("the contents button hides the column with room and opens the panel without", () => {
  const { tab, askedContentsList } = makeTab();
  const shownList: boolean[] = [];
  let toggleCount = 0;
  let focusCount = 0;
  tab.attachView({
    buildBody: () => Promise.resolve(""),
    find: () => undefined,
    scrollToHeading: () => undefined,
    focusPage: () => {
      focusCount += 1;
    },
    setFont: () => undefined,
    setPageLight: () => undefined,
    setContentsShown: (isShown) => shownList.push(isShown),
    toggleContents: () => {
      toggleCount += 1;
    },
  });
  expect(
    tab.getSnapshot().contents.count,
    "no contents before the frame speaks",
  ).toBe(0);
  tab.noteContents({ count: 5, hasRoom: true, isOpen: false });
  tab.pressContents();
  logger.info("contents_asked", { askedContentsList });
  expect(askedContentsList, "the button asks the core to hide").toEqual([
    false,
  ]);
  expect(
    tab.getSnapshot().isContentsShown,
    "the column waits for the notice",
  ).toBe(true);
  tab.setContentsShown(false);
  expect(tab.getSnapshot().isContentsShown, "the notice hides the column").toBe(
    false,
  );
  expect(shownList, "the page on the screen hears at once").toEqual([false]);
  tab.noteContents({ count: 5, hasRoom: false, isOpen: false });
  tab.pressContents();
  expect(
    [toggleCount, focusCount, askedContentsList.length],
    "without room the panel opens and the focus goes into the page, with no call to the core",
  ).toEqual([1, 1, 1]);
});

/**
 * - Reads the two steps through the recent tabs
 *
 * @example
 * Input: Ctrl+Tab, Ctrl+Shift+Tab, a plain Tab, and Cmd+Tab
 * Output: next_tab, previous_tab, and nothing twice
 */
test("the steps through the recent tabs are read from the keys", () => {
  expect(readTabKey(press("Tab", { ctrl: true })), "forward").toBe("next_tab");
  expect(
    readTabKey(press("Tab", { ctrl: true, shift: true })),
    "backward",
  ).toBe("previous_tab");
  expect(readTabKey(press("Tab")), "a plain Tab moves the focus").toBeNull();
  expect(
    readTabKey(press("Tab", { meta: true })),
    "Cmd+Tab belongs to the system",
  ).toBeNull();
});

/**
 * - Changes the mode by switch and shortcut, and opens both finds
 *
 * @example
 * Input: openFind(false), then openFind(true), in Page mode
 * Output: a find bar on the page, then Source mode with the replace row
 */
test("a tab keeps its mode and picks the find of its mode", () => {
  const { tab } = makeTab();
  expect(tab.getSnapshot().mode, "a Markdown file opens as a page").toBe(
    "page",
  );
  tab.openFind(false);
  expect(tab.getSnapshot().find.isOpen, "find on the page").toBe(true);
  tab.openFind(true);
  expect(tab.getSnapshot().mode, "replace needs the source").toBe("source");
  expect(tab.getSnapshot().find.isOpen).toBe(false);
  expect(tab.file.getSnapshot().find.isReplaceShown).toBe(true);
  tab.runModeKey("toggle_source");
  expect(tab.getSnapshot().mode).toBe("page");
  expect(tab.takeFocusRequest(), "a shortcut moves the focus").toBe(true);
  tab.runModeKey("side_by_side");
  expect(tab.getSnapshot().mode).toBe("side_by_side");
  tab.runModeKey("toggle_source");
  expect(tab.getSnapshot().mode).toBe("source");
});

/**
 * - Follows three links through the core stand-in
 *
 * @example
 * Input: "b.md", "https://a.test/", and a link out of the folder
 * Output: the file opens, the address leaves, and a sentence says why not
 */
test("a link opens a file or an address, and says why it cannot", async () => {
  const addressList: string[] = [];
  const standIn = installCoreStandIn({
    resolve_link: (args) => {
      if (args.link.startsWith("../..")) {
        throw new CoreError({ kind: "outside_folder" });
      }
      return { answer: `docs/${args.link}`, payload: null };
    },
    open_address: (args) => {
      addressList.push(args.address);
      return { answer: null, payload: null };
    },
  });
  const { tab, openedList, statusList, hoverList } = makeTab();
  await tab.openLink("b.md");
  await tab.openLink("https://a.test/");
  await tab.openLink("javascript:alert(1)");
  await tab.openLink("../../x.md");
  tab.hoverLink("b.md");
  tab.hoverLink(null);
  standIn.remove();
  logger.info("links_followed", { openedList, addressList, statusList });
  expect(openedList).toEqual(["docs/b.md"]);
  expect(addressList).toEqual(["https://a.test/"]);
  expect(statusList, "a failed link is news").toHaveLength(1);
  expect(hoverList).toEqual(["b.md", null]);
});

/**
 * - Asks a feed for a picture that is there and one that is not
 *
 * @example
 * Input: request(0, "a.png"), request(1, "gone.png")
 * Output: show_image for 0, image_missing for 1
 */
test("every asked picture gets one answer", async () => {
  const standIn = installCoreStandIn({
    read_image: (args) => {
      if (args.link === "gone.png") {
        throw new Error("no such file");
      }
      return {
        answer: { media_type: "image/png" },
        payload: new Uint8Array([1, 2, 3]),
      };
    },
  });
  const sentList: ToFrame<"markdown">[] = [];
  const feed = new ImageFeed({
    folderNumber: 1,
    path: "docs/a.md",
    send: (message) => sentList.push(message),
  });
  for (let id = 0; id < 8; id += 1) {
    feed.request(id, id === 1 ? "gone.png" : `${String(id)}.png`);
  }
  await expect.poll(() => sentList.length, { message: "8 asks" }).toBe(8);
  standIn.remove();
  const missing = sentList.filter((sent) => sent.kind === "image_missing");
  expect(missing).toEqual([{ kind: "image_missing", id: 1 }]);
  const first = sentList.find((sent) => sent.kind === "show_image");
  expect(first?.kind === "show_image" ? first.bytes.byteLength : 0).toBe(3);
});
