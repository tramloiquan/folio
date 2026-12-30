//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, StrictMode } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { App } from "../src/app/App";
import "../src/app/global.css";
import { RootErrorBoundary } from "../src/app/RootErrorBoundary";
import { WindowSession } from "../src/app/window_session";
import {
  CoreError,
  type Notice,
  type OpenedFolder,
  type StandInHandlers,
  type WindowStart,
} from "../src/bridge_client";
import type { FramePlace } from "../src/frame_link";
import { logger as rootLogger } from "../src/sysconf";

import { FolderStandIn, REMOTE_FOLDER, TEST_FOLDER } from "./folder_stand_in";
import { panelHandlers } from "./panels_stand_in";

const logger = rootLogger.bind({ src: "tests/app_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A made-up folder with one Markdown file and one program. */
const FILES: Readonly<Record<string, string>> = {
  "notes.md": "# Notes\n\nThe first page.\n",
  "a.py": "a = 1\n",
};

/** The time each test may take, in milliseconds. */
const TEST_MS = 30_000;

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

let core: FolderStandIn | null = null;

/** The frame page served from the test's own host, so no real frame is needed. */
function framePlace(): FramePlace {
  const url = new URL(
    "/tests/fixtures/markdown_frame_fixture.html",
    location.href,
  );
  url.searchParams.set("windowOrigin", location.origin);
  return { address: url.href, origin: url.origin };
}

/** What `load_window` answers: the open folder, or none and one recent folder. */
function windowStart(folder: OpenedFolder | null): WindowStart {
  return {
    folder,
    connection: null,
    first_screen: "start",
    font: "",
    font_size: 14,
    page_light: false,
    contents_shown: true,
    recent_folder_list: [{ path: TEST_FOLDER.path, host: null }],
  };
}

/** Takes the place of the core, and notes each call of the window in the call list. */
function useCore(
  folder: OpenedFolder | null,
  handlers: StandInHandlers = {},
): FolderStandIn {
  const standIn: FolderStandIn = new FolderStandIn(FILES, {
    load_window: () => {
      standIn.callList.push("load_window");
      return { answer: windowStart(folder), payload: null };
    },
    close_window: () => {
      standIn.callList.push("close_window");
      return { answer: null, payload: null };
    },
    ...handlers,
  });
  core = standIn;
  return standIn;
}

/** Draws the page as main.tsx does, and gives its session. */
async function drawApp(): Promise<WindowSession> {
  const session = new WindowSession({
    workspaceOptions: { framePlace: framePlace(), isWebglAllowed: false },
  });
  await render(
    <StrictMode>
      <RootErrorBoundary session={session}>
        <App session={session} />
      </RootErrorBoundary>
    </StrictMode>,
  );
  return session;
}

/** Sends one notice as the core does, once the page listens. */
async function sendNotice(
  standIn: FolderStandIn,
  notice: Notice,
): Promise<void> {
  await expect
    .poll(() => standIn.core.countStreams("notices"), {
      message: "the page should listen to the notices",
    })
    .toBe(1);
  standIn.core.send("notices", notice);
}

/** Waits until the core was asked to close the window this many times. */
async function expectCloseCount(
  standIn: FolderStandIn,
  count: number,
  message: string,
): Promise<void> {
  await expect
    .poll(
      () => standIn.callList.filter((call) => call === "close_window").length,
      { message },
    )
    .toBe(count);
}

/** Waits for the tree of the test folder. */
async function expectTree(): Promise<void> {
  await expect
    .element(page.getByRole("tree", { name: "notes" }), {
      message: "the tree of the folder should show",
    })
    .toBeVisible();
}

/** A screen that breaks as soon as it draws. */
function BrokenScreen(): ReactNode {
  throw new Error("made-up failure of a screen");
}

beforeEach(async () => {
  await page.viewport(1000, 700);
});

afterEach(() => {
  core?.remove();
  core = null;
});

//////////////////////////////////////////////////////////////////////
// APP COMPONENT TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Starts on Start, opens a recent folder with one click, and proves the
 *   order of the calls: load_window, the notices, restore_edits, open_file
 *
 * @example
 * Input: a window with no folder, a click on notes, then on notes.md
 * Output: load_window, restore_edits, open_file notes.md, with the notices open before the restore
 */
test(
  "app opens a recent folder and restores before it opens a file",
  async () => {
    let releaseRestore = (): void => undefined;
    const standIn = useCore(null, {
      open_recent_folder: () => ({ answer: TEST_FOLDER, payload: null }),
    });
    standIn.gates.set(
      "restore_edits",
      new Promise((resolve) => {
        releaseRestore = resolve;
      }),
    );
    await drawApp();
    await expect
      .element(page.getByRole("heading", { name: "Folio" }), {
        message: "Start should show",
      })
      .toBeVisible();
    await page.getByRole("button", { name: /notes/ }).click();
    await expect
      .poll(() => standIn.callList.includes("restore_edits"), {
        message: "the workspace should restore its edits",
        // The first run loads the chunk of the workspace
        timeout: 10_000,
      })
      .toBe(true);
    const streamCount = standIn.core.countStreams("notices");
    releaseRestore();
    await expectTree();
    await page.getByRole("treeitem", { name: "notes.md" }).click();
    await expect
      .poll(() => standIn.callList.slice(0, 3), {
        message: "the restore should come before the first open_file",
      })
      .toEqual(["load_window", "restore_edits", "open_file notes.md"]);
    logger.info("calls_seen", { callList: standIn.callList, streamCount });
    expect(streamCount, "the notices should be open before the restore").toBe(
      1,
    );
  },
  TEST_MS,
);

/**
 * - Shows the open folder of a window at once, sends a menu command to the
 *   workspace, and closes the window after the workspace has saved
 *
 * @example
 * Input: a window with notes open, toggle_sidebar twice, then close_requested
 * Output: the sidebar hides and shows, and close_window
 */
test(
  "app routes menu commands to the workspace and closes it",
  async () => {
    const standIn = useCore(TEST_FOLDER);
    await drawApp();
    await expectTree();
    await sendNotice(standIn, {
      kind: "menu_command",
      command: "toggle_sidebar",
    });
    await expect
      .element(page.getByRole("complementary", { name: "Sidebar" }), {
        message: "the sidebar should hide",
      })
      .not.toBeInTheDocument();
    await sendNotice(standIn, { kind: "menu_command", command: "show_files" });
    await expectTree();
    await sendNotice(standIn, { kind: "close_requested" });
    await expectCloseCount(standIn, 1, "the window should close");
    logger.info("calls_seen", { callList: standIn.callList });
  },
  TEST_MS,
);

/**
 * - On Start, answers close_requested at once, names a folder that failed to
 *   open from the menu, and opens the next one it picks
 *
 * @example
 * Input: close_requested, then Open Folder… twice, refused and then answered
 * Output: close_window, a red bar "This account cannot open that folder.", then the tree
 */
test(
  "app answers close and runs open folder on start",
  async () => {
    let pickCount = 0;
    const standIn = useCore(null, {
      pick_folder: () => {
        pickCount += 1;
        if (pickCount === 1) {
          throw new CoreError({ kind: "no_permission" });
        }
        return { answer: TEST_FOLDER, payload: null };
      },
    });
    await drawApp();
    await sendNotice(standIn, { kind: "close_requested" });
    await expectCloseCount(standIn, 1, "Start should close at once");
    await sendNotice(standIn, { kind: "menu_command", command: "open_folder" });
    await expect
      .element(page.getByRole("alert"), {
        message: "the failure should be named",
      })
      .toHaveTextContent("This account cannot open that folder.");
    await page.getByRole("button", { name: "Dismiss" }).click();
    await sendNotice(standIn, { kind: "menu_command", command: "open_folder" });
    await expectTree();
    logger.info("calls_seen", { pickCount, callList: standIn.callList });
    expect(pickCount, "the folder dialog should open twice").toBe(2);
  },
  TEST_MS,
);

/**
 * - Shows one plain message when a screen breaks, and still closes the window
 *   through the workspace
 *
 * @example
 * Input: a screen that throws, with notes open, then close_requested
 * Output: "This screen stopped working", and close_window
 */
test(
  "app keeps answering close when a screen breaks",
  async () => {
    const standIn = useCore(TEST_FOLDER);
    const session = new WindowSession({
      workspaceOptions: { framePlace: framePlace() },
    });
    await session.start();
    await render(
      <RootErrorBoundary session={session}>
        <BrokenScreen />
      </RootErrorBoundary>,
    );
    await expect
      .element(
        page.getByRole("heading", { name: "This screen stopped working" }),
        {
          message: "the plain message should show",
        },
      )
      .toBeVisible();
    await sendNotice(standIn, { kind: "close_requested" });
    await expectCloseCount(standIn, 1, "a broken screen should still close");
    logger.info("calls_seen", {
      status: session.getSnapshot().state.status,
      callList: standIn.callList,
    });
    expect(
      session.getSnapshot().state.status,
      "the workspace should live on behind the message",
    ).toBe("workspace");
  },
  TEST_MS,
);

/**
 * - Goes from Start to Connect and back, then opens a recent folder of a
 *   server: the login runs by itself, and the folder shows as connected
 *
 * @example
 * Input: Connect to a server, Cancel, a click on the recent folder of web-01, a login that connects
 * Output: log_in for web-01, open_remote_folder for /home/folio/notes, and the tree with "web-01 · Connected"
 */
test(
  "app goes from start through connect to a server folder",
  async () => {
    const askedPaths: string[] = [];
    const standIn = useCore(null, {
      load_window: () => ({
        answer: {
          ...windowStart(null),
          recent_folder_list: [{ path: "/home/folio/notes", host: "web-01" }],
        },
        payload: null,
      }),
      list_hosts: () => ({ answer: ["web-01"], payload: null }),
      list_remote_folders: () => ({
        answer: { path: "/home/folio/notes", folder_list: [], is_cut: false },
        payload: null,
      }),
      open_remote_folder: ({ path }) => {
        askedPaths.push(path);
        return { answer: REMOTE_FOLDER, payload: null };
      },
    });
    await drawApp();
    await page.getByRole("button", { name: "Connect to a server" }).click();
    await expect
      .element(page.getByRole("button", { name: "web-01" }), {
        message: "the host step should list the hosts",
      })
      .toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: /web-01/ }).click();
    await expect
      .poll(() => standIn.core.streamArgs("log_in"), {
        message: "the login should start by itself",
      })
      .toEqual([{ address: "web-01" }]);
    standIn.core.send("log_in", {
      kind: "started",
      machine_list: ["web-01"],
    });
    standIn.core.send("log_in", { kind: "connected" });
    await expectTree();
    await expect
      .element(page.getByText("web-01 · Connected"), {
        message: "the status bar should name the server",
      })
      .toBeVisible();
    expect(askedPaths, "the recent folder opens by itself").toEqual([
      "/home/folio/notes",
    ]);

    logger.info("server_folder_opened", { askedPaths });
  },
  TEST_MS,
);

/**
 * - Runs Open Folder… of the menu on the Connect screen
 *
 * @example
 * Input: Connect to a server, then the menu's Open Folder… that answers notes
 * Output: the tree of notes takes the place of Connect
 */
test(
  "app opens a folder from the menu on the connect screen",
  async () => {
    const standIn = useCore(null, {
      list_hosts: () => ({ answer: [], payload: null }),
      pick_folder: () => ({ answer: TEST_FOLDER, payload: null }),
    });
    await drawApp();
    await page.getByRole("button", { name: "Connect to a server" }).click();
    await expect
      .element(page.getByLabelText("Server"), {
        message: "the host step should show",
      })
      .toBeVisible();
    await sendNotice(standIn, { kind: "menu_command", command: "open_folder" });
    await expectTree();
    expect(
      page.getByLabelText("Server").elements().length,
      "the folder should take the place of Connect",
    ).toBe(0);
    logger.info("calls_seen", { callList: standIn.callList });
  },
  TEST_MS,
);

/**
 * - Starts a window whose server is gone as lost, logs in again from the
 *   panel, and saves the edit that waited; no menu command runs behind the panel
 *
 * @example
 * Input: load_window with a lost connection, "x" typed, Reconnect, then connected
 * Output: "1 file waits for web-01", then the file on the server holds the edit
 */
test(
  "app reconnects a lost server and saves the waiting edit",
  async () => {
    const standIn = useCore(REMOTE_FOLDER, {
      load_window: () => ({
        answer: {
          ...windowStart(REMOTE_FOLDER),
          connection: { host: "web-01", state: "lost" },
        },
        payload: null,
      }),
    });
    standIn.refusals.set("save_file a.py", { kind: "connection_lost" });
    await drawApp();
    await expectTree();
    const lostText =
      "The connection to web-01 is lost. Your edits are kept here.";
    await expect
      .element(page.getByText(lostText), { message: "the bar should show" })
      .toBeVisible();
    await page.getByRole("treeitem", { name: "a.py" }).click();
    await expect
      .element(page.getByText("a = 1"), { message: "the text should show" })
      .toBeVisible();
    await userEvent.keyboard("x");
    await expect
      .element(page.getByText("1 file waits for web-01"), {
        message: "the edit should wait",
      })
      .toBeVisible();

    await page.getByRole("button", { name: "Reconnect" }).click();
    const panel = page.getByRole("dialog", { name: "Reconnect to web-01" });
    await expect
      .element(panel, { message: "the panel should open" })
      .toBeVisible();
    await sendNotice(standIn, {
      kind: "menu_command",
      command: "toggle_sidebar",
    });
    await expect
      .element(page.getByRole("tree", { name: "notes" }), {
        message: "no command should run behind the panel",
      })
      .toBeInTheDocument();
    await expect
      .poll(() => standIn.core.countStreams("log_in"), {
        message: "the panel should log in",
      })
      .toBe(1);
    standIn.refusals.clear();
    standIn.core.send("log_in", {
      kind: "started",
      machine_list: ["web-01"],
    });
    await sendNotice(standIn, {
      kind: "connection_changed",
      host: "web-01",
      state: "connected",
    });
    standIn.core.send("log_in", { kind: "connected" });
    await expect
      .element(page.getByText("Saved", { exact: true }), {
        message: "the waiting edit should be saved",
      })
      .toBeVisible();
    await expect
      .poll(() => panel.elements().length, {
        message: "the panel should close",
      })
      .toBe(0);
    expect(page.getByText(lostText).elements().length, "the bar is gone").toBe(
      0,
    );
    expect(standIn.files.get("a.py"), "the edit is on the server").toBe(
      "xa = 1\n",
    );
    await userEvent.keyboard("y");
    await expect
      .poll(() => standIn.files.get("a.py"), {
        message: "the cursor should be back in the text",
        timeout: 5000,
      })
      .toBe("xya = 1\n");
    logger.info("reconnected", { callList: standIn.callList });
  },
  TEST_MS,
);

/**
 * - Keeps the news that a folder is not watched when it comes before the
 *   workspace is made, so a change of tab still looks for outside changes
 *
 * @example
 * Input: folder_not_watched, then the folder shows, a.py and notes.md open, and a.py shows again
 * Output: check_file for a.py
 */
test(
  "app keeps the news that a folder is not watched",
  async () => {
    const standIn = useCore(null);
    const session = new WindowSession({
      workspaceOptions: { framePlace: framePlace() },
    });
    session.applyNotice({
      kind: "folder_not_watched",
      folder_number: TEST_FOLDER.folder_number,
    });
    await session.showFolder(TEST_FOLDER);
    const { state } = session.getSnapshot();
    const workspace = state.status === "workspace" ? state.workspace : null;
    await workspace?.openFile("a.py");
    await workspace?.openFile("notes.md");
    await workspace?.openFile("a.py");
    logger.info("calls_seen", { callList: standIn.callList });
    await expect
      .poll(() => standIn.count("check_file", "a.py"), {
        message: "the shown file should be checked",
      })
      .toBeGreaterThan(0);
  },
  TEST_MS,
);

/**
 * - Sends the menu commands of the terminal, Search, and Go to File, and each reaches the workspace
 *
 * @example
 * Input: toggle_terminal, search_in_folder, and go_to_file with notes open
 * Output: the terminal tab, the Search view with its field, and the quick open box
 */
test(
  "app routes the terminal, search, and quick open commands to the workspace",
  async () => {
    const { handlers } = panelHandlers(Object.keys(FILES));
    const standIn = useCore(TEST_FOLDER, handlers);
    await drawApp();
    await expectTree();
    await sendNotice(standIn, {
      kind: "menu_command",
      command: "toggle_terminal",
    });
    await expect
      .element(page.getByRole("region", { name: "Terminal: This computer" }), {
        message: "the terminal tab should show",
        timeout: 10_000,
      })
      .toBeVisible();
    await sendNotice(standIn, {
      kind: "menu_command",
      command: "search_in_folder",
    });
    await expect
      .element(page.getByRole("textbox", { name: "Search in the folder" }), {
        message: "the Search view should show with its field",
      })
      .toBeVisible();
    await sendNotice(standIn, { kind: "menu_command", command: "go_to_file" });
    await expect
      .element(page.getByRole("combobox", { name: "Go to file" }), {
        message: "the quick open box should show",
      })
      .toBeVisible();
  },
  TEST_MS,
);

/**
 * - Keeps the folder of a window: Open Folder… and Connect to Server… ask for
 *   new windows, and a failure shows the notice bar
 *
 * @example
 * Input: a.py open, then Open Folder… refused, Open Folder… answered, and Connect to Server… twice, once refused
 * Output: pick_folder_in_new_window twice and open_window with "connect", the tab still open, and both failures named
 */
test(
  "app opens new windows from a window that has a folder",
  async () => {
    let pickCount = 0;
    const askedScreens: string[] = [];
    let isRefused = false;
    const standIn = useCore(TEST_FOLDER, {
      pick_folder_in_new_window: () => {
        pickCount += 1;
        if (pickCount === 1) {
          throw new CoreError({ kind: "no_permission" });
        }
        return { answer: true, payload: null };
      },
      open_window: ({ first_screen }) => {
        askedScreens.push(first_screen);
        if (isRefused) {
          throw new CoreError({ kind: "failed", reason: "no display" });
        }
        return { answer: null, payload: null };
      },
    });
    await drawApp();
    await expectTree();
    await page.getByRole("treeitem", { name: "a.py" }).click();
    const tab = page.getByRole("tab", { name: /^a\.py/ });
    await expect.element(tab).toBeVisible();

    await sendNotice(standIn, { kind: "menu_command", command: "open_folder" });
    await expect
      .element(page.getByRole("alert"), {
        message: "the failure should be named",
      })
      .toHaveTextContent("This account cannot open that folder.");
    await sendNotice(standIn, { kind: "menu_command", command: "open_folder" });
    await expect
      .poll(() => page.getByRole("alert").elements().length, {
        message: "a window that opened takes the notice away",
      })
      .toBe(0);
    await sendNotice(standIn, {
      kind: "menu_command",
      command: "connect_to_server",
    });
    await expect.poll(() => askedScreens).toEqual(["connect"]);
    isRefused = true;
    await sendNotice(standIn, {
      kind: "menu_command",
      command: "connect_to_server",
    });
    await expect
      .element(page.getByRole("alert"), {
        message: "a window that did not open is told",
      })
      .toHaveTextContent("Folio could not open a new window.");

    await expectTree();
    await expect.element(tab, { message: "the tab stays" }).toBeVisible();
    logger.info("windows_asked", { pickCount, askedScreens });
    expect(standIn.callList, "nothing of this window closes").not.toContain(
      "close_window",
    );
  },
  TEST_MS,
);

/**
 * - Shows Connect first in a window that was opened for it, and Start after Cancel
 *
 * @example
 * Input: load_window with first_screen "connect", then Cancel
 * Output: the host step, then Start
 */
test(
  "app starts a window on the connect screen",
  async () => {
    useCore(null, {
      load_window: () => ({
        answer: { ...windowStart(null), first_screen: "connect" },
        payload: null,
      }),
      list_hosts: () => ({ answer: [], payload: null }),
    });
    await drawApp();
    await expect
      .element(page.getByLabelText("Server"), {
        message: "the host step should show",
      })
      .toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect
      .element(page.getByRole("button", { name: "Connect to a server" }), {
        message: "Cancel goes to Start",
      })
      .toBeVisible();
    logger.info("connect_shown_first");
  },
  TEST_MS,
);

/**
 * - Opens Settings over Start and over the workspace, gives the page the font
 *   of a notice, and keeps menu commands away from the screen behind
 *
 * @example
 * Input: Settings… on Start, then in notes with a.py open, a toggle_sidebar, and Menlo at 20 px
 * Output: the panel both times, the sidebar stays, and the text of a.py is 20 px in Menlo
 */
test(
  "app shows Settings and gives the window the chosen font",
  async () => {
    const fontHandlers: StandInHandlers = {
      list_fonts: () => ({
        answer: ["JetBrains Mono", "Menlo"],
        payload: null,
      }),
    };
    const startCore = useCore(null, fontHandlers);
    const session = await drawApp();
    const panel = page.getByRole("dialog", { name: "Settings" });
    await sendNotice(startCore, {
      kind: "menu_command",
      command: "open_settings",
    });
    await expect
      .element(panel, { message: "Settings opens over Start" })
      .toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();
    await expect.poll(() => panel.elements().length).toBe(0);

    await session.showFolder(TEST_FOLDER);
    await expectTree();
    await page.getByRole("treeitem", { name: "a.py" }).click();
    const text = page.getByRole("textbox", { name: "Text of a.py" });
    await expect.element(text).toBeVisible();
    await sendNotice(startCore, {
      kind: "menu_command",
      command: "open_settings",
    });
    await expect
      .element(panel, { message: "Settings opens over the workspace" })
      .toBeVisible();
    await sendNotice(startCore, {
      kind: "menu_command",
      command: "toggle_sidebar",
    });
    await sendNotice(startCore, {
      kind: "settings_changed",
      font: "Menlo",
      font_size: 20,
      page_light: false,
      contents_shown: true,
      recent_folder_list: [],
    });
    await expect
      .poll(() => getComputedStyle(text.element()).fontSize, {
        message: "the open text should follow the size",
      })
      .toBe("20px");
    expect(getComputedStyle(text.element()).fontFamily, "and the font").toMatch(
      /^Menlo/,
    );
    await expect
      .element(page.getByRole("textbox", { name: "Font size" }), {
        message: "the panel shows the saved size",
      })
      .toHaveValue("20");
    expect(
      page.getByRole("complementary", { name: "Sidebar" }).elements().length,
      "no command reaches the workspace behind the panel",
    ).toBe(1);
    logger.info("settings_shown", { font: session.getSnapshot().font });
  },
  TEST_MS,
);

/**
 * - Follows the notice of the settings into an open Markdown tab, so the light
 *   page that the switch of one tab set reaches every tab
 *
 * @example
 * Input: notes.md open, then settings_changed with page_light true
 * Output: the switch of the tab is on, and the session keeps the light page
 */
test(
  "app passes the light page of the settings to the tabs",
  async () => {
    const standIn = useCore(null);
    const session = await drawApp();
    await session.showFolder(TEST_FOLDER);
    await expectTree();
    await page.getByRole("treeitem", { name: "notes.md" }).click();
    const lightSwitch = page.getByRole("switch", { name: "Light page" });
    await expect
      .element(lightSwitch, { message: "the tab shows the dark page" })
      .toHaveAttribute("aria-checked", "false");
    standIn.core.send("notices", {
      kind: "settings_changed",
      font: "",
      font_size: 14,
      page_light: true,
      contents_shown: true,
      recent_folder_list: [],
    });
    await expect
      .element(lightSwitch, { message: "the notice turns the tab light" })
      .toHaveAttribute("aria-checked", "true");
    expect(session.getSnapshot().isPageLight, "the session keeps it").toBe(
      true,
    );
    logger.info("light_page_passed", { isPageLight: true });
  },
  TEST_MS,
);

/**
 * - Shows the recent list of each settings notice on Start, so a folder taken off in another
 *   window, or opened there, shows here at once
 *
 * @example
 * Input: Start with the rows of the answer, then a notice with one row, then an empty one
 * Output: the rows follow each notice, and the empty card shows
 */
test(
  "app shows the recent folders of each settings notice on Start",
  async () => {
    const standIn = useCore(null);
    await drawApp();
    await sendNotice(standIn, {
      kind: "settings_changed",
      font: "",
      font_size: 14,
      page_light: false,
      contents_shown: true,
      recent_folder_list: [{ path: "/home/an/site", host: null }],
    });
    await expect
      .element(page.getByRole("button", { name: /site/ }), {
        message: "the folder of the notice shows",
      })
      .toBeVisible();
    standIn.core.send("notices", {
      kind: "settings_changed",
      font: "",
      font_size: 14,
      page_light: false,
      contents_shown: true,
      recent_folder_list: [],
    });
    await expect
      .element(page.getByText("Folders you open appear here"), {
        message: "an empty list shows its card",
      })
      .toBeVisible();
  },
  TEST_MS,
);

/**
 * - Runs a key of Ubuntu whose line the menu bar does not show, and leaves it
 *   alone behind Settings, as a command of the menu bar is
 *
 * @example
 * Input: Ctrl+Shift+F on a page that runs on Linux, then again with Settings open
 * Output: the Search view, then no change
 */
test("app runs the keys of Ubuntu that have no line in the menu bar", async () => {
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", {
    configurable: true,
    value: "Linux x86_64",
  });
  try {
    useCore(null);
    const session = await drawApp();
    await session.showFolder(TEST_FOLDER);
    await expectTree();
    await userEvent.keyboard("{Control>}{Shift>}F{/Shift}{/Control}");
    const isShown = (name: string): boolean =>
      [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].some(
        (tab) => tab.textContent.includes(name),
      );
    await expect
      .poll(() => isShown("Search"), { message: "the Search view opens" })
      .toBe(true);
    session.openSettings();
    expect(session.runKeyCommand("show_files"), "Settings keeps the key").toBe(
      false,
    );
    session.closeSettings();
    await userEvent.keyboard("{Control>}{Shift>}E{/Shift}{/Control}");
    await expect
      .poll(() => isShown("Files"), { message: "the Files view opens" })
      .toBe(true);
  } finally {
    if (platform === undefined) {
      Reflect.deleteProperty(navigator, "platform");
    } else {
      Object.defineProperty(navigator, "platform", platform);
    }
  }
});
