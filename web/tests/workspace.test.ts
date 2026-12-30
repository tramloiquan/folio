//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { afterEach, expect, test } from "vitest";

import { CoreError } from "../src/bridge_client";
import type { SaveState } from "../src/editor";
import { logger as rootLogger } from "../src/sysconf";
import { Workspace } from "../src/workspace";
import { RecentTabs, rememberPath } from "../src/workspace/recent_tabs";
import {
  describeRefusal,
  describeSaves,
  failureReason,
} from "../src/workspace/state_words";
import { fullPath, listNames, nameTabs } from "../src/workspace/tab_names";
import {
  findNewPlace,
  listClosable,
  movePinned,
} from "../src/workspace/tab_order";
import type { OpenTab } from "../src/workspace/workspace_types";

import { FolderStandIn, REMOTE_FOLDER, TEST_FOLDER } from "./folder_stand_in";
import { ManualClock } from "./manual_clock";
import { notebookTextOf } from "./notebook_samples";
import { panelHandlers } from "./panels_stand_in";

const logger = rootLogger.bind({ src: "tests/workspace.test.ts" });

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

let folder: FolderStandIn | null = null;

afterEach(() => {
  folder?.remove();
  folder = null;
});

/** A workspace over a made-up folder, with a clock that the test moves. */
function openFolder(
  files: Readonly<Record<string, string>>,
  keptEdits: Readonly<Record<string, string>> = {},
  opened = TEST_FOLDER,
): {
  readonly core: FolderStandIn;
  readonly workspace: Workspace;
  readonly clock: ManualClock;
} {
  const core = new FolderStandIn(files, {
    ...panelHandlers(Object.keys(files)).handlers,
    // A PDF file of these tests stays loading
    load_pdf: () => undefined,
  });
  folder = core;
  for (const [path, text] of Object.entries(keptEdits)) {
    core.keptEdits.set(path, text);
  }
  const clock = new ManualClock();
  return {
    core,
    clock,
    workspace: new Workspace({ folder: opened, clock }),
  };
}

/** The tab of a file, which must be open. */
function tabOf(workspace: Workspace, path: string): OpenTab {
  const tab = workspace.getSnapshot().tabList.find((one) => one.path === path);
  if (tab === undefined) {
    throw new Error(`${path} should be open`);
  }
  return tab;
}

/** The paths of the open tabs, in their order, with null for the terminal. */
function pathsOf(workspace: Workspace): (string | null)[] {
  return workspace.getSnapshot().tabList.map((tab) => tab.path);
}

/** The path of the tab on the screen, null for the terminal. */
function activePath(workspace: Workspace): string | null | undefined {
  const { tabList, activeId } = workspace.getSnapshot();
  return tabList.find((tab) => tab.id === activeId)?.path;
}

/** Waits until the question names these files. */
async function waitForQuestion(
  workspace: Workspace,
  pathList: readonly string[],
): Promise<void> {
  await expect
    .poll(() => workspace.getSnapshot().questionList, {
      message: "the question should name the files",
    })
    .toEqual(pathList);
}

/** Gives an entry a new name, as F2, typing, and Enter do in the tree. */
async function rename(
  workspace: Workspace,
  path: string,
  name: string,
): Promise<void> {
  await workspace.tree.startRename(path);
  workspace.tree.setName(name);
  await workspace.tree.commitName();
}

/** The text of an open tab, or null for any other content. */
function textIn(workspace: Workspace, path: string): string | null {
  const { content } = tabOf(workspace, path);
  return content.kind === "text" ? content.file.readText() : null;
}

/** Lets the calls that are under way end. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

//////////////////////////////////////////////////////////////////////
// WORKSPACE TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Brings edits of an earlier run back before the first file opens, as unsaved tabs
 * - Saves them by itself, and names a copy that cannot be read
 *
 * @example
 * Input: an edit of a.py "ý mới\n" and of b.py, a broken copy of c.py, and openFile("c.py") at once
 * Output: restore_edits comes first, both texts are right, and a.py holds "ý mới\n" one second later
 */
test("edits of an earlier run come back as unsaved tabs before a file opens", async () => {
  const { core, workspace, clock } = openFolder(
    { "a.py": "old\n", "b.py": "old\n", "c.py": "c\n" },
    { "a.py": "ý mới\n", "b.py": "b new\n" },
  );
  core.brokenCopies.push({ path: "c.py", copy_path: "/data/3.copy" });
  await Promise.all([
    workspace.start(),
    workspace.openFile("c.py"),
    workspace.start(),
  ]);
  logger.info("restored", { callList: core.callList });
  expect(core.callList, "the core should restore once, and first").toEqual([
    "restore_edits",
    "open_file c.py",
  ]);
  const restored = tabOf(workspace, "a.py");
  expect(restored.saveState?.status, "the edit is not saved yet").toBe(
    "waiting",
  );
  expect(
    restored.content.kind === "text" && restored.content.file.readText(),
    "the text should be whole",
  ).toBe("ý mới\n");
  expect(
    workspace.getSnapshot().recoveryNotice?.message,
    "the notice should say where the copy is",
  ).toContain("c.py in /data/3.copy");

  clock.advance(1_000);
  await expect
    .poll(() => core.files.get("a.py"), {
      message: "the edit is saved by itself",
    })
    .toBe("ý mới\n");
  expect(core.files.get("b.py"), "each edit goes to its own file").toBe(
    "b new\n",
  );
  expect(tabOf(workspace, "a.py").saveState?.status).toBe("saved");
});

/**
 * - Opens nothing while the core cannot restore, since a later restore would close the open files
 *
 * @example
 * Input: restore_edits fails once, with openFile("a.py") before and after
 * Output: a notice with Try again, then the edit and the file
 */
test("no file opens until the edits of an earlier run were looked for", async () => {
  const { core, workspace } = openFolder(
    { "a.py": "a\n", "b.py": "old\n" },
    { "b.py": "new\n" },
  );
  core.refusals.set("restore_edits", { kind: "failed", reason: "disk" });
  await workspace.openFile("a.py");
  expect(pathsOf(workspace), "nothing opens").toEqual([]);
  expect(workspace.getSnapshot().recoveryNotice?.isRetryable).toBe(true);
  core.refusals.clear();
  await workspace.openFile("a.py");
  expect(pathsOf(workspace), "the edit comes back first").toEqual([
    "b.py",
    "a.py",
  ]);
  expect(workspace.getSnapshot().recoveryNotice, "the notice goes").toBeNull();
});

/**
 * - Closes a tab whose edit waits, and one whose save fails, with both answers
 *
 * @example
 * Input: closeTab with a save that works, then one that has no permission
 * Output: the file holds the edit; the question comes, Go back keeps the text, and only the red answer gives it up
 */
test("closing a tab saves it, and asks when it cannot be saved", async () => {
  const { core, workspace } = openFolder(
    { "a.py": "old\n", "b.py": "old\n" },
    { "a.py": "a new\n", "b.py": "b new\n" },
  );
  core.refusals.set("save_file b.py", { kind: "no_permission" });
  await workspace.start();
  await workspace.closeTab(tabOf(workspace, "a.py").id);
  expect(core.files.get("a.py"), "the edit is in the file").toBe("a new\n");
  expect(pathsOf(workspace), "the tab is closed").toEqual(["b.py"]);
  expect(activePath(workspace), "the other tab is open").toBe("b.py");

  const { id } = tabOf(workspace, "b.py");
  const firstClose = workspace.closeTab(id);
  await waitForQuestion(workspace, ["b.py"]);
  workspace.runCommand("close_tab");
  workspace.answerQuestion(false);
  await firstClose;
  const { content } = tabOf(workspace, "b.py");
  expect(
    content.kind === "text" && content.file.readText(),
    "going back keeps the edit",
  ).toBe("b new\n");
  expect(core.count("discard_file", "b.py"), "nothing is given up").toBe(0);

  const secondClose = workspace.closeTab(id);
  await waitForQuestion(workspace, ["b.py"]);
  workspace.answerQuestion(true);
  await secondClose;
  await settle();
  expect(pathsOf(workspace), "the tab is closed").toEqual([]);
  expect(core.callList.at(-1), "the core gives the edit up").toBe(
    "discard_file b.py",
  );
});

/**
 * - Leaves the window with every save working, and with two that fail
 *
 * @example
 * Input: leave() twice at once; then leave() with two failing saves, answered both ways
 * Output: true after both files are written; a question that names both files; false, then true
 */
test("closing the window saves all tabs, and asks once for those it cannot save", async () => {
  const { core, workspace } = openFolder(
    { "a.py": "old\n", "b.py": "old\n", "c.py": "old\n" },
    { "a.py": "a new\n", "b.py": "b new\n", "c.py": "c new\n" },
  );
  await workspace.start();
  core.refusals.set("save_file a.py", { kind: "no_permission" });
  core.refusals.set("save_file b.py", { kind: "failed", reason: "disk full" });
  const refused = workspace.leave();
  expect(workspace.leave(), "a second request asks nothing twice").toBe(
    refused,
  );
  expect(workspace.getSnapshot().isLocked, "no key falls in between").toBe(
    true,
  );
  await waitForQuestion(workspace, ["a.py", "b.py"]);
  expect(core.files.get("c.py"), "the other file is saved").toBe("c new\n");
  workspace.answerQuestion(false);
  expect(await refused, "the window stays").toBe(false);
  expect(workspace.getSnapshot().isLocked, "the screen is free").toBe(false);
  expect(pathsOf(workspace), "every tab is still there").toHaveLength(3);

  core.refusals.delete("save_file a.py");
  const granted = workspace.leave();
  await waitForQuestion(workspace, ["b.py"]);
  workspace.answerQuestion(true);
  expect(await granted, "the window may close").toBe(true);
  expect(core.files.get("a.py"), "what can be saved is saved").toBe("a new\n");
  expect(core.count("discard_file", "b.py"), "the edit is given up").toBe(1);
  expect(pathsOf(workspace)).toEqual(["a.py", "c.py"]);
  expect(workspace.getSnapshot().isLocked, "locked until it closes").toBe(true);
  workspace.stay();
  expect(workspace.getSnapshot().isLocked, "the folder stays").toBe(false);
  expect(await workspace.leave(), "a later request starts anew").toBe(true);
});

/**
 * - Starts to leave while the question of one tab is open
 *
 * @example
 * Input: closeTab with a failing save, then leave()
 * Output: the tab stays, and the question of the window follows
 */
test("the question of a tab gives way to the question of the window", async () => {
  const { core, workspace } = openFolder({ "a.py": "" }, { "a.py": "new\n" });
  core.refusals.set("save_file a.py", { kind: "no_permission" });
  await workspace.start();
  const closing = workspace.closeTab(tabOf(workspace, "a.py").id);
  await waitForQuestion(workspace, ["a.py"]);
  const leaving = workspace.leave();
  await closing;
  expect(pathsOf(workspace), "the tab is not closed").toEqual(["a.py"]);
  await waitForQuestion(workspace, ["a.py"]);
  workspace.answerQuestion(false);
  expect(await leaving).toBe(false);
});

/**
 * - Leaves while a save hangs, as on a disk that no longer answers
 *
 * @example
 * Input: save_file that never answers, and 10 seconds
 * Output: the question names the file, and the window closes after the red answer
 */
test("a save that hangs does not keep the window open for ever", async () => {
  const { core, workspace, clock } = openFolder(
    { "a.py": "old\n" },
    { "a.py": "new\n" },
  );
  const letGo = core.hold("save_file a.py");
  await workspace.start();
  const leaving = workspace.leave();
  await settle();
  clock.advance(9_999);
  await settle();
  expect(workspace.getSnapshot().questionList, "it waits first").toBeNull();
  clock.advance(1);
  await waitForQuestion(workspace, ["a.py"]);
  workspace.answerQuestion(true);
  await settle();
  clock.advance(10_000);
  expect(await leaving, "the window may close").toBe(true);
  letGo();
});

/**
 * - Closes a file and opens it again while the core still forgets it, and closes one that is still opening
 *
 * @example
 * Input: discard_file held back, then openFile of the same path; open_file held back, then closeTab
 * Output: open_file goes out after discard_file ended; the closed tab stays closed, and the core forgets it
 */
test("a late answer for a closed tab cannot touch the tab that follows", async () => {
  const { core, workspace } = openFolder({ "a.py": "a\n", "b.py": "b\n" });
  await workspace.openFile("a.py");
  const letDiscardGo = core.hold("discard_file a.py");
  await workspace.closeTab(tabOf(workspace, "a.py").id);
  const reopening = workspace.openFile("a.py");
  await settle();
  expect(core.count("open_file", "a.py"), "it waits its turn").toBe(1);
  letDiscardGo();
  await reopening;
  expect(core.callList.slice(-2)).toEqual([
    "discard_file a.py",
    "open_file a.py",
  ]);
  expect(tabOf(workspace, "a.py").content.kind).toBe("text");

  const letOpenGo = core.hold("open_file b.py");
  const opening = workspace.openFile("b.py");
  await settle();
  await workspace.closeTab(tabOf(workspace, "b.py").id);
  letOpenGo();
  await opening;
  expect(pathsOf(workspace), "the closed tab stays closed").toEqual(["a.py"]);
  expect(core.callList.at(-1)).toBe("discard_file b.py");
});

/**
 * - Changes files outside, and sends the notices of the core
 *
 * @example
 * Input: a notice of folder 8, one of "docs", one with no paths, and a deleted file
 * Output: only the touched files are checked, they show the new text, and the deleted one is not saved
 */
test("an outside change reaches only the files it names", async () => {
  const { core, workspace } = openFolder({
    "a.py": "a\n",
    "docs/b.py": "b\n",
  });
  await workspace.openFile("a.py");
  await workspace.openFile("docs/b.py");
  const notify = (pathList: string[] | null, folderNumber = 7): void => {
    workspace.applyNotice({
      kind: "folder_changed",
      folder_number: folderNumber,
      path_list: pathList,
    });
  };
  core.files.set("docs/b.py", "b outside\n");
  notify(["docs/b.py"], 8);
  await settle();
  expect(core.count("check_file", "docs/b.py"), "another folder").toBe(0);
  notify(["docs"]);
  await settle();
  expect(core.count("check_file", "a.py"), "a.py is not touched").toBe(0);
  const { content } = tabOf(workspace, "docs/b.py");
  expect(
    content.kind === "text" && content.file.readText(),
    "with no edit waiting the new text shows",
  ).toBe("b outside\n");

  core.files.delete("a.py");
  notify(null);
  await settle();
  expect(tabOf(workspace, "a.py").saveState, "the text is only here").toEqual({
    status: "conflict",
    change: "deleted",
    isOtherShown: false,
  });
  const closing = workspace.closeTab(tabOf(workspace, "a.py").id);
  await waitForQuestion(workspace, ["a.py"]);
  workspace.answerQuestion(false);
  await closing;
  await workspace.keepMyVersion(tabOf(workspace, "a.py").id);
  expect(core.files.get("a.py"), "Keep my version writes it again").toBe("a\n");
});

/**
 * - Changes a file while an edit of it waits, and answers in both ways
 *
 * @example
 * Input: "mine" waits, the file holds "theirs"; a failing load, then Keep my version pressed twice
 * Output: "theirs" is not overwritten before the answer, news say why the load failed, and one keep_my_version goes out
 */
test("an edit never overwrites an outside change without an answer", async () => {
  const { core, workspace, clock } = openFolder(
    { "a.py": "old\n", "b.py": "old\n" },
    { "a.py": "mine\n", "b.py": "b new\n" },
  );
  await workspace.start();
  core.files.set("a.py", "theirs\n");
  clock.advance(1_000);
  await settle();
  const { id, saveState } = tabOf(workspace, "a.py");
  expect(saveState?.status, "the operator is asked").toBe("conflict");
  expect(core.files.get("a.py"), "nothing is overwritten").toBe("theirs\n");
  expect(core.files.get("b.py"), "the other tab keeps saving").toBe("b new\n");

  core.refusals.set("load_other_version a.py", { kind: "no_permission" });
  await workspace.loadOtherVersion(id);
  expect(workspace.getSnapshot().news?.text, "news say why").toContain(
    "no permission",
  );
  clock.advance(6_000);
  expect(workspace.getSnapshot().news, "news go by themselves").toBeNull();

  await Promise.all([workspace.keepMyVersion(id), workspace.keepMyVersion(id)]);
  expect(core.count("keep_my_version", "a.py"), "one press counts").toBe(1);
  expect(core.files.get("a.py")).toBe("mine\n");
  expect(tabOf(workspace, "a.py").saveState?.status).toBe("saved");
});

/**
 * - Opens files that Folio cannot show, a slow one, and one that needs a second try
 *
 * @example
 * Input: a file of 12 MB, a slow file, and a file that appears later
 * Output: one sentence each, "opening" after a second, and the text on the second try
 */
test("a file that does not open says why in its tab", async () => {
  const { core, workspace, clock } = openFolder({ "slow.py": "s\n" });
  core.refusals.set("open_file big.csv", {
    kind: "too_large",
    byte_count: 12 * 1024 * 1024 + 1,
    max_byte_count: 10 * 1024 * 1024,
  });
  await workspace.openFile("big.csv");
  expect(tabOf(workspace, "big.csv").content).toEqual({
    kind: "refused",
    message: "This file is 12.1 MB. Folio opens text files up to 10 MB.",
    isRetryable: false,
  });
  expect(
    describeRefusal(new CoreError({ kind: "not_text" })).message,
    "the words of the design",
  ).toBe("Folio cannot show this kind of file.");

  const letGo = core.hold("open_file slow.py");
  const opening = workspace.openFile("slow.py");
  await settle();
  clock.advance(1_000);
  expect(tabOf(workspace, "slow.py").content).toEqual({
    kind: "opening",
    isSlow: true,
  });
  letGo();
  await opening;
  expect(tabOf(workspace, "slow.py").content.kind).toBe("text");

  await workspace.openFile("late.py");
  expect(tabOf(workspace, "late.py").content.kind).toBe("refused");
  core.files.set("late.py", "now\n");
  await workspace.openFile("late.py");
  expect(tabOf(workspace, "late.py").content.kind, "a second try").toBe("text");
  expect(pathsOf(workspace), "each file has one tab").toHaveLength(3);
});

/**
 * - Opens a file that is not UTF-8, and hides the bar that says so
 *
 * @example
 * Input: a read-only a.py, dismissReadOnly, then a check of the file
 * Output: the bar shows, then stays away, and closing asks nothing
 */
test("a large JSON Lines file shows its start, which nothing saves", async () => {
  const { core, workspace } = openFolder({ "trace.jsonl": '{"id": 1}\n' });
  const tooLarge = {
    kind: "too_large",
    byte_count: 100 * 1024 * 1024,
    max_byte_count: 10 * 1024 * 1024,
  } as const;
  core.refusals.set("open_file trace.jsonl", tooLarge);
  await workspace.openFile("trace.jsonl");
  const { content } = tabOf(workspace, "trace.jsonl");
  if (content.kind !== "excerpt") {
    throw new Error(`the tab shows ${content.kind}`);
  }
  logger.info("start_shown", { message: content.message });
  expect(content.message, "the words of the design").toBe(
    "This file is 100 MB, and Folio edits text files up to 10 MB. Its first 10 MB show here, and they cannot be changed.",
  );
  expect(content.file.readText(), "the text of the start").toBe('{"id": 1}\n');
  expect(content.file.getSnapshot().isReadOnly, "read only").toBe(true);
  expect(tabOf(workspace, "trace.jsonl").saveState, "no save").toBeNull();
  workspace.runCommand("find");
  expect(content.file.getSnapshot().find.isOpen, "Find works in it").toBe(true);
  expect(content.file.getSnapshot().find.isReplaceShown, "no Replace").toBe(
    false,
  );

  // Leaving the tab, an outside change, and closing it send the core nothing of the file
  await content.file.handOver();
  await workspace.closeTab(tabOf(workspace, "trace.jsonl").id);
  await settle();
  expect(core.callList, "only the two reads").toEqual(
    expect.not.arrayContaining(["save_file trace.jsonl"]),
  );
  expect(
    core.callList.filter((call) => call.endsWith("trace.jsonl")),
    "no check, save, or discard of the file",
  ).toEqual(["open_file trace.jsonl", "read_file_start trace.jsonl"]);
  expect(pathsOf(workspace), "the tab closed").toEqual([]);

  core.refusals.set("open_file big.csv", tooLarge);
  await workspace.openFile("big.csv");
  expect(
    tabOf(workspace, "big.csv").content.kind,
    "other large files say why they do not open",
  ).toBe("refused");

  core.refusals.set("open_file gone.ndjson", tooLarge);
  core.refusals.set("read_file_start gone.ndjson", { kind: "not_text" });
  await workspace.openFile("gone.ndjson");
  expect(
    tabOf(workspace, "gone.ndjson").content,
    "a start that cannot be read says why",
  ).toMatchObject({
    kind: "refused",
    message: "Folio cannot show this kind of file.",
  });
});

test("a read-only file says so until the bar is dismissed", async () => {
  const { core, workspace } = openFolder({ "a.py": "a\n" });
  core.readOnlyPaths.add("a.py");
  await workspace.openFile("a.py");
  const { id, isReadOnlyNoted } = tabOf(workspace, "a.py");
  expect(isReadOnlyNoted, "the bar shows").toBe(true);
  workspace.dismissReadOnly(id);
  core.files.set("a.py", "a outside\n");
  workspace.checkAll();
  await settle();
  expect(core.count("open_file", "a.py"), "the text loads again").toBe(2);
  expect(tabOf(workspace, "a.py").isReadOnlyNoted, "it stays away").toBe(false);
  await workspace.closeTab(id);
  expect(pathsOf(workspace), "there is nothing to lose").toEqual([]);
});

/**
 * - Walks through the recent tabs, and closes the open one
 *
 * @example
 * Input: a, b, c used in this order; two steps back, Ctrl let go, one step
 * Output: b, a, then c, and closing goes back to the tab used before
 */
test("the recent tabs are walked in the order of their use", async () => {
  const recent = new RecentTabs();
  expect(recent.step(1), "no tab to step to").toBeNull();
  const { workspace } = openFolder({ a: "", b: "", c: "" });
  for (const path of ["a", "b", "c"]) {
    await workspace.openFile(path);
  }
  workspace.stepRecent("next_tab");
  expect(activePath(workspace)).toBe("b");
  workspace.stepRecent("next_tab");
  expect(activePath(workspace)).toBe("a");
  workspace.endSteps();
  workspace.stepRecent("next_tab");
  expect(activePath(workspace), "the last tab before the walk").toBe("c");
  workspace.stepRecent("previous_tab");
  expect(activePath(workspace), "a step back").toBe("a");
  workspace.endSteps();
  await workspace.closeTab(tabOf(workspace, "a").id);
  expect(activePath(workspace), "the tab used before").toBe("c");
});

/**
 * - Lists the folder again on a tab change once the system cannot watch it
 *
 * @example
 * Input: folder_not_watched, then a change of tab after an outside change
 * Output: the shown file is checked and holds the new text
 */
test("a folder that is not watched is checked by hand", async () => {
  const { core, workspace } = openFolder({ "a.py": "a\n", "b.py": "b\n" });
  await workspace.openFile("a.py");
  await workspace.openFile("b.py");
  workspace.applyNotice({ kind: "folder_not_watched", folder_number: 7 });
  core.files.set("a.py", "a outside\n");
  workspace.activateTab(tabOf(workspace, "a.py").id, "text");
  await settle();
  const { content } = tabOf(workspace, "a.py");
  expect(content.kind === "text" && content.file.readText()).toBe(
    "a outside\n",
  );
  expect(core.count("check_file", "b.py"), "only the shown file").toBe(0);
  workspace.checkAll();
  await settle();
  expect(core.count("check_file", "b.py"), "every file on focus").toBe(1);
});

/**
 * - Keeps the edits through a lost connection, and saves them after a new login
 * - Checks nothing while the server is gone, and every open file afterwards
 *
 * @example
 * Input: two edits that fail with connection_lost, the notice lost, then connected
 * Output: "2 files wait for web-01", then both files hold their edits
 */
test("a lost connection keeps edits and saves them after a new login", async () => {
  const { core, workspace, clock } = openFolder(
    { "a.py": "old\n", "b.py": "old\n" },
    { "a.py": "a new\n", "b.py": "b new\n" },
    REMOTE_FOLDER,
  );
  for (const path of ["a.py", "b.py"]) {
    core.refusals.set(`save_file ${path}`, { kind: "connection_lost" });
  }
  await workspace.start();
  const notice = (host: string, state: "lost" | "connected"): void => {
    workspace.applyNotice({ kind: "connection_changed", host, state });
  };
  notice("db-01", "lost");
  expect(workspace.getSnapshot().isConnectionLost, "another host").toBe(false);
  notice("web-01", "lost");
  clock.advance(1_000);
  await settle();
  const { tabList, activeId } = workspace.getSnapshot();
  const words = describeSaves(tabList, activeId, "web-01");
  logger.info("waiting", { words });
  expect(words).toEqual({ text: "2 files wait for web-01", tone: "waiting" });
  const checkCount = core.count("check_file", "a.py");
  workspace.activateTab(tabOf(workspace, "a.py").id, "text");
  workspace.checkAll();
  await settle();
  expect(core.count("check_file", "a.py"), "nothing is checked").toBe(
    checkCount,
  );

  core.refusals.clear();
  notice("web-01", "connected");
  await expect
    .poll(() => workspace.getSnapshot().isConnectionLost, {
      message: "the bar should go away by itself",
    })
    .toBe(false);
  expect(core.files.get("a.py"), "the edit of a.py").toBe("a new\n");
  expect(core.files.get("b.py"), "the edit of b.py").toBe("b new\n");
  expect(tabOf(workspace, "a.py").saveState?.status).toBe("saved");
  await settle();
  expect(core.count("check_file", "a.py"), "every file is checked").toBe(
    checkCount + 1,
  );
});

/**
 * - Leaves the bar when the connection is lost again while the edits go out, and
 *   does not write over a file that changed while the server was gone
 *
 * @example
 * Input: a.py changed on the server, the connection lost, connected, and lost again during the save
 * Output: the bar stays; after the next login the tab asks which version to keep
 */
test("a reconnect never writes over a change on the server", async () => {
  const { core, workspace, clock } = openFolder(
    { "a.py": "old\n" },
    { "a.py": "mine\n" },
    REMOTE_FOLDER,
  );
  core.refusals.set("save_file a.py", { kind: "connection_lost" });
  await workspace.start();
  const notice = (state: "lost" | "not_connected" | "connected"): void => {
    workspace.applyNotice({
      kind: "connection_changed",
      host: "web-01",
      state,
    });
  };
  notice("lost");
  clock.advance(1_000);
  await settle();
  core.refusals.clear();
  core.files.set("a.py", "theirs\n");
  const letGo = core.hold("save_file a.py");
  notice("connected");
  await settle();
  notice("not_connected");
  letGo();
  await settle();
  expect(workspace.getSnapshot().isConnectionLost, "lost again").toBe(true);
  await workspace.noteConnected();
  expect(workspace.getSnapshot().isConnectionLost).toBe(false);
  expect(tabOf(workspace, "a.py").saveState?.status).toBe("conflict");
  expect(core.files.get("a.py"), "their text stays").toBe("theirs\n");
  await workspace.keepMyVersion(tabOf(workspace, "a.py").id);
  expect(core.files.get("a.py"), "my text on request").toBe("mine\n");
});

/**
 * - Looks for outside changes of a server folder, which reports none
 *
 * @example
 * Input: a.py written on the server, then a change of tab, and b.py written, then the focus
 * Output: each tab holds the new text
 */
test("a server folder is checked on a tab change and on focus", async () => {
  const { core, workspace } = openFolder(
    { "a.py": "a\n", "b.py": "b\n" },
    {},
    REMOTE_FOLDER,
  );
  await workspace.openFile("a.py");
  await workspace.openFile("b.py");
  const readText = (path: string): string => {
    const { content } = tabOf(workspace, path);
    return content.kind === "text" ? content.file.readText() : "";
  };
  core.files.set("a.py", "a outside\n");
  workspace.activateTab(tabOf(workspace, "a.py").id, "text");
  await settle();
  expect(readText("a.py"), "checked on the tab change").toBe("a outside\n");
  core.files.set("b.py", "b outside\n");
  workspace.checkAll();
  await settle();
  expect(readText("b.py"), "checked on focus").toBe("b outside\n");
});

/**
 * - Writes the names and the words of the screen
 *
 * @example
 * Input: twelve paths, two files of one name, and tabs in each state
 * Output: "… and 2 more", the folder beside the name, and one sentence for the status bar
 */
test("names and states read well", () => {
  expect(listNames(["a.md", "docs/b\u202Emd"])).toBe(
    "a.md and docs/b⟨U+202E⟩md",
  );
  expect(
    listNames(Array.from({ length: 12 }, (_, index) => String(index))),
  ).toMatch(/9, and 2 more$/);
  expect(nameTabs(["a.md", "docs/a.md", "b.md"])).toEqual([
    { name: "a.md", folder: "./" },
    { name: "a.md", folder: "docs" },
    { name: "b.md", folder: null },
  ]);
  expect(
    failureReason(new CoreError({ kind: "failed", reason: "disk full." })),
  ).toBe("disk full");
  expect(failureReason(new CoreError({ kind: "connection_lost" }))).toBe(
    "the connection to the server is lost",
  );

  const tab = (id: number, path: string, saveState: SaveState): OpenTab => ({
    id,
    path,
    saveState,
    content: { kind: "opening", isSlow: false },
    isReadOnlyNoted: false,
    isPinned: false,
  });
  const saved = tab(1, "a.md", { status: "saved" });
  const saving = tab(2, "b.md", { status: "saving" });
  const failed = tab(3, "docs/c.md", {
    status: "failed",
    failure: { kind: "no_permission" },
  });
  const changed = tab(4, "d.md", {
    status: "conflict",
    change: "changed",
    isOtherShown: false,
  });
  const words = (tabList: OpenTab[], activeId: number): string =>
    describeSaves(tabList, activeId).text;
  expect(words([], 0), "no file, no words").toBe("");
  expect(words([saved], 1)).toBe("Saved");
  expect(words([saved, saving], 1)).toBe("Saving…");
  expect(words([saved, failed], 3)).toBe(
    "Not saved: this account has no permission for it",
  );
  expect(words([saved, failed], 1), "a problem of another tab").toBe(
    "c.md is not saved: this account has no permission for it",
  );
  expect(words([saved, failed, changed], 4)).toBe(
    "Not saved: the file was changed outside Folio (and 1 more file)",
  );
  expect(words([saved, failed, changed], 1)).toBe("2 files are not saved");
});

/**
 * - Remembers the files shown last, once each, newest first, up to 20
 *
 * @example
 * Input: rememberPath of "b.py" on ["a.py", "b.py"], then 25 different paths
 * Output: ["b.py", "a.py"], then 20 paths with the newest first
 */
test("the files opened last are listed once, newest first", () => {
  expect(rememberPath(["a.py", "b.py"], "b.py")).toEqual(["b.py", "a.py"]);
  let list: readonly string[] = [];
  for (let index = 0; index < 25; index += 1) {
    list = rememberPath(list, `f${String(index)}.py`);
  }
  expect(list.length, "the list stops at 20").toBe(20);
  expect(list[0], "the newest is first").toBe("f24.py");
});

/**
 * - Opens quick open with the files shown last, blocks the other commands while it is open, and closes it
 *
 * @example
 * Input: a.py, b.py, a.py shown, then go_to_file and toggle_sidebar
 * Output: the box lists a.py, b.py; the sidebar stays; closeQuickOpen ends it
 */
test("go to file lists the files shown last and holds the other commands", async () => {
  const { workspace } = openFolder({ "a.py": "a\n", "b.py": "b\n" });
  await workspace.openFile("a.py");
  await workspace.openFile("b.py");
  await workspace.openFile("a.py");
  workspace.runCommand("go_to_file");
  const { isQuickOpenShown } = workspace.getSnapshot();
  const rows = workspace.quickOpen.getSnapshot().rowList.map((row) => row.path);
  logger.info("quick_open_rows", { rows });
  expect(isQuickOpenShown, "the box shows").toBe(true);
  expect(rows, "the files shown last, newest first").toEqual(["a.py", "b.py"]);
  workspace.runCommand("toggle_sidebar");
  expect(
    workspace.getSnapshot().isSidebarShown,
    "a command waits while the box is over the window",
  ).toBe(true);
  workspace.closeQuickOpen();
  expect(workspace.getSnapshot().isQuickOpenShown, "the box is gone").toBe(
    false,
  );
  workspace.runCommand("toggle_sidebar");
  expect(workspace.getSnapshot().isSidebarShown, "commands run again").toBe(
    false,
  );
});

/**
 * - Opens the terminal as a tab to the right of the open tab, goes to it, and
 *   goes back to the tab used before; it is no file, so Go to File and the
 *   next start never hear of it
 *
 * @example
 * Input: a.py and b.py open, toggle_terminal, toggle_terminal, a.py shown, toggle_terminal twice, then a close
 * Output: the terminal tab after b.py, then b.py, then the same terminal tab, then a.py, and no terminal after the close
 */
test("the terminal command opens the tab, goes to it, and goes back", async () => {
  const { workspace } = openFolder({ "a.py": "a\n", "b.py": "b\n" });
  await workspace.openFile("a.py");
  await workspace.openFile("b.py");
  workspace.runCommand("toggle_terminal");
  const { focusRequest } = workspace.getSnapshot();
  logger.info("terminal_opened", { pathList: pathsOf(workspace) });
  expect(pathsOf(workspace), "the tab opens right of the open tab").toEqual([
    "a.py",
    "b.py",
    null,
  ]);
  expect(activePath(workspace), "the terminal tab shows").toBe(null);
  expect(focusRequest.place, "the keyboard goes to the shell").toBe("text");
  const session = workspace.terminal;
  expect(session, "the tab holds a shell").not.toBe(null);
  const terminalTab = workspace
    .getSnapshot()
    .tabList.find((tab) => tab.path === null);
  expect(terminalTab?.saveState, "the terminal has no save state").toBe(null);

  workspace.runCommand("toggle_terminal");
  expect(activePath(workspace), "the way out goes back to b.py").toBe("b.py");
  workspace.activateTab(tabOf(workspace, "a.py").id, "text");
  workspace.runCommand("toggle_terminal");
  expect(activePath(workspace), "the command goes to the terminal").toBe(null);
  expect(workspace.terminal, "no second shell is made").toBe(session);
  expect(pathsOf(workspace).length, "no second terminal tab").toBe(3);
  workspace.runCommand("toggle_terminal");
  expect(activePath(workspace), "back to the tab used before").toBe("a.py");

  workspace.runCommand("go_to_file");
  const rows = workspace.quickOpen.getSnapshot().rowList.map((row) => row.path);
  expect(rows, "Go to File lists the files only").toEqual(["a.py", "b.py"]);
  workspace.closeQuickOpen();

  if (terminalTab !== undefined) {
    await workspace.closeTab(terminalTab.id);
  }
  expect(workspace.terminal, "closing the tab ends its shell").toBe(null);
  expect(
    workspace.getSnapshot().programQuestion,
    "an idle shell closes with no question",
  ).toBe(null);
  expect(pathsOf(workspace), "only the files stay").toEqual(["a.py", "b.py"]);
});

/**
 * - Puts the keyboard on the terminal tab when the way out has no tab to go back to
 *
 * @example
 * Input: no file open, toggle_terminal twice
 * Output: the terminal tab stays, and the focus wish is "strip"
 */
test("the way out of a lone terminal goes to its tab", () => {
  const { workspace } = openFolder({ "a.py": "a\n" });
  workspace.runCommand("toggle_terminal");
  workspace.runCommand("toggle_terminal");
  const { focusRequest } = workspace.getSnapshot();
  expect(activePath(workspace), "the terminal tab stays").toBe(null);
  expect(focusRequest.place, "the keyboard goes to the tab").toBe("strip");
});

/**
 * - Shows the Search view with the sidebar, and keeps the pattern of the last search when nothing is selected
 *
 * @example
 * Input: the pattern "old", the sidebar hidden, then search_in_folder
 * Output: the sidebar shows its Search view, and the pattern is still "old"
 */
test("Search in Folder shows the Search view and keeps the pattern", () => {
  const { workspace } = openFolder({ "a.py": "a\n" });
  workspace.search.setPattern("old");
  workspace.runCommand("toggle_sidebar");
  workspace.runCommand("search_in_folder");
  const { isSidebarShown, sidebarView } = workspace.getSnapshot();
  expect(isSidebarShown, "the sidebar shows").toBe(true);
  expect(sidebarView, "the Search view is chosen").toBe("search");
  expect(workspace.search.getSnapshot().pattern, "the pattern stays").toBe(
    "old",
  );
  workspace.runCommand("show_files");
  expect(
    workspace.getSnapshot().sidebarView,
    "Show Files chooses the tree",
  ).toBe("files");
});

/**
 * - Opens a result at a line: a Markdown file in Source mode, a known tab without a second one, and a missing file with its reason
 *
 * @example
 * Input: openFileAtLine("notes.md", 3) twice, side by side kept, and openFileAtLine("gone.py", 1)
 * Output: one tab in Source mode; a tab that says why gone.py did not open
 */
test("a result opens at its line, a Markdown file in Source mode", async () => {
  const { workspace } = openFolder({
    "notes.md": "# Notes\n\nthree\n",
    "other.md": "# Other\n\ntwo\n",
  });
  await workspace.openFileAtLine("notes.md", 3);
  const modeOf = (path: string): string | undefined => {
    const { content } = tabOf(workspace, path);
    return content.kind === "text"
      ? content.markdown?.getSnapshot().mode
      : undefined;
  };
  expect(modeOf("notes.md"), "a Markdown result shows its source").toBe(
    "source",
  );
  await workspace.openFileAtLine("notes.md", 1);
  expect(pathsOf(workspace), "the same tab is used").toEqual(["notes.md"]);

  await workspace.openFile("other.md");
  const other = tabOf(workspace, "other.md").content;
  if (other.kind === "text") {
    other.markdown?.setMode("side_by_side");
  }
  await workspace.openFileAtLine("other.md", 2);
  expect(modeOf("other.md"), "a mode that shows the source stays").toBe(
    "side_by_side",
  );

  await workspace.openFileAtLine("gone.py", 1);
  const gone = tabOf(workspace, "gone.py").content;
  expect(gone.kind, "a file that is not there is refused").toBe("refused");
});

/**
 * - Ends the search and the shell of a folder that goes away, and never rejects
 *
 * @example
 * Input: dispose() twice
 * Output: both resolve
 */
test("dispose ends the folder's panels without failing", async () => {
  const { workspace } = openFolder({ "a.py": "a\n" });
  await workspace.dispose();
  await workspace.dispose();
  expect(workspace.terminal, "no terminal is left").toBe(null);
});

/**
 * - Saves the edits of a renamed or moved file before the change, and shows
 *   the file under its new path in the same tab
 *
 * @example
 * Input: a.md with an unsaved edit in Source mode, renamed to b.md, then the folder docs moved into old
 * Output: b.md holds the edit and its tab stays in Source mode; the tab of docs/x.py names old/docs/x.py
 */
test("a renamed or moved file keeps its tab, with no edit lost", async () => {
  const { core, workspace } = openFolder(
    { "a.md": "old\n", "docs/x.py": "x\n" },
    { "a.md": "# new\n" },
  );
  core.emptyFolders.add("old");
  await workspace.start();
  await workspace.openFile("docs/x.py");
  await workspace.openFile("a.md");
  const before = tabOf(workspace, "a.md");
  if (before.content.kind === "text") {
    before.content.markdown?.setMode("source");
  }

  await rename(workspace, "a.md", "b.md");
  expect(
    core.callList.indexOf("save_file a.md"),
    "the edit is saved before the rename",
  ).toBeLessThan(core.callList.indexOf("rename_entry a.md"));
  expect(core.files.get("b.md"), "the new name holds the edit").toBe("# new\n");
  expect(core.files.has("a.md"), "no file of the old name comes back").toBe(
    false,
  );
  await expect
    .poll(() => textIn(workspace, "b.md"), { message: "the tab loads b.md" })
    .toBe("# new\n");
  const after = tabOf(workspace, "b.md");
  expect(after.id, "it is the same tab").toBe(before.id);
  expect(
    after.content.kind === "text" && after.content.markdown?.getSnapshot().mode,
    "the tab stays in Source mode",
  ).toBe("source");
  expect(activePath(workspace)).toBe("b.md");
  expect(workspace.getSnapshot().isLocked, "the screen is open again").toBe(
    false,
  );

  await workspace.tree.move("docs", "old");
  await expect
    .poll(() => textIn(workspace, "old/docs/x.py"), {
      message: "a file below a moved folder follows it",
    })
    .toBe("x\n");
  expect(pathsOf(workspace), "the tabs keep their order").toEqual([
    "b.md",
    "old/docs/x.py",
  ]);
});

/**
 * - Calls a rename off when an edit has no file to go to, and asks before a
 *   delete gives it up
 *
 * @example
 * Input: a.py with an edit that no save can write; a rename, then a delete answered Go back and then Close
 * Output: the news says why the rename was not done; the file goes only with the second delete
 */
test("an edit that cannot be saved stops a rename and asks before a delete", async () => {
  const { core, workspace } = openFolder(
    { "a.py": "old\n" },
    { "a.py": "new" },
  );
  core.refusals.set("save_file a.py", { kind: "no_permission" });
  await workspace.start();

  await rename(workspace, "a.py", "b.py");
  expect(core.count("rename_entry", "a.py"), "the rename does not happen").toBe(
    0,
  );
  expect(workspace.getSnapshot().news?.text).toBe(
    "Not done: the edits in a.py are not saved.",
  );
  expect(textIn(workspace, "a.py"), "the edit is still in the tab").toBe("new");

  await workspace.tree.askDelete("a.py");
  const first = workspace.tree.confirmDelete();
  await waitForQuestion(workspace, ["a.py"]);
  workspace.answerQuestion(false);
  await first;
  expect(core.files.has("a.py"), "Go back keeps the file").toBe(true);
  expect(textIn(workspace, "a.py"), "and the edit").toBe("new");

  await workspace.tree.askDelete("a.py");
  const second = workspace.tree.confirmDelete();
  await waitForQuestion(workspace, ["a.py"]);
  workspace.answerQuestion(true);
  await second;
  expect(core.files.has("a.py"), "the file is deleted").toBe(false);
  expect(pathsOf(workspace), "its tab is closed").toEqual([]);
  expect(workspace.getSnapshot().isLocked).toBe(false);
});

/**
 * - Leaves every tab as it is when the core refuses a change
 *
 * @example
 * Input: a rename of the open a.py that the core refuses
 * Output: the tab a.py with its text, and an open screen
 */
test("a change that the core refuses leaves the tab as it was", async () => {
  const { core, workspace } = openFolder({ "a.py": "a\n" });
  core.refusals.set("rename_entry a.py", { kind: "no_permission" });
  await workspace.openFile("a.py");
  await rename(workspace, "a.py", "b.py");
  expect(pathsOf(workspace)).toEqual(["a.py"]);
  expect(textIn(workspace, "a.py")).toBe("a\n");
  expect(workspace.getSnapshot().isLocked).toBe(false);
});

/**
 * - Opens a PDF file in the PDF tab, and lets it go on a rename and a delete
 *
 * @example
 * Input: openFile("Paper.PDF"), a rename to other.pdf, and a delete
 * Output: no open_file call; one PDF tab that follows the new name; no tab at the end
 */
test("a PDF file has its own tab, which follows its name", async () => {
  const { core, workspace } = openFolder({ "Paper.PDF": "%PDF" });
  await workspace.openFile("Paper.PDF");
  const { content, id } = tabOf(workspace, "Paper.PDF");
  expect(content.kind).toBe("pdf");
  expect(core.count("open_file", "Paper.PDF"), "no text is loaded").toBe(0);
  expect(
    content.kind === "pdf" && content.pdf.getSnapshot().load.status,
    "the tab loads at once",
  ).toBe("loading");

  await rename(workspace, "Paper.PDF", "other.pdf");
  const moved = tabOf(workspace, "other.pdf");
  expect(moved.id, "it is the same tab").toBe(id);
  expect(moved.content.kind === "pdf" && moved.content.pdf.path).toBe(
    "other.pdf",
  );

  workspace.runCommand("go_to_file");
  expect(
    workspace.quickOpen.getSnapshot().rowList.map((row) => row.path),
    "Go to File lists the new name",
  ).toEqual(["other.pdf"]);
  workspace.closeQuickOpen();

  await workspace.tree.askDelete("other.pdf");
  await workspace.tree.confirmDelete();
  expect(pathsOf(workspace)).toEqual([]);
  workspace.runCommand("go_to_file");
  expect(
    workspace.quickOpen.getSnapshot().rowList,
    "Go to File drops a deleted file",
  ).toEqual([]);
});

/**
 * - Runs the file actions of the tree on a file, with the tree where the menu of a row puts them
 * - No command of the menu bar starts them, so the Files command brings the keyboard back to the tree
 *
 * @example
 * Input: the Files command with a.py open, then rename, delete, and new file on a.py
 * Output: the Files view shows, a name field over a.py, then the delete question, then a field for a new file
 */
test("the file actions of the tree work from the Files view", async () => {
  const { workspace } = openFolder({ "a.py": "a\n" });
  await workspace.openFile("a.py");
  workspace.tree.select("a.py");
  workspace.runCommand("search_in_folder");
  workspace.runCommand("show_files");
  expect(workspace.getSnapshot().sidebarView).toBe("files");

  await workspace.tree.startRename("a.py");
  await expect
    .poll(() => workspace.tree.getSnapshot().naming?.type)
    .toBe("rename");
  workspace.tree.cancelName();

  await workspace.tree.askDelete("a.py");
  await expect
    .poll(() => workspace.tree.getSnapshot().removal?.path)
    .toBe("a.py");
  workspace.tree.cancelDelete();

  await workspace.tree.startNew("file", "");
  await expect
    .poll(() => workspace.tree.getSnapshot().naming?.type)
    .toBe("new");
});

/**
 * - Gives the font of the settings to the pages that are open and to those
 *   opened later
 *
 * @example
 * Input: a.md open, setFont of Menlo at 16 px, then b.md opened
 * Output: both Markdown tabs hold that font
 */
test("a new font reaches the open tabs and the later ones", async () => {
  const { workspace } = openFolder({ "a.md": "a\n", "b.md": "b\n" });
  await workspace.openFile("a.md");
  const font = { family: "Menlo", sizePx: 16 };
  workspace.setFont(font);
  await workspace.openFile("b.md");
  for (const path of ["a.md", "b.md"]) {
    const { content } = tabOf(workspace, path);
    expect(content.kind === "text" && content.markdown?.font, path).toEqual(
      font,
    );
  }
});

/**
 * - A notebook opens as cells over its file, saves like any text, follows its
 *   new name, and chooses the cell of the line that a search found
 * - News with a button stays while the button is in use
 *
 * @example
 * Input: prices.ipynb edited in a cell, renamed, a cell deleted, and a result at line 9
 * Output: logs notebook_opened with one save, the new path, and the chosen cell
 */
test("a notebook has its own tab over the text of its file", async () => {
  const text = notebookTextOf([
    { type: "code", id: "a", source: "x = 1" },
    { type: "markdown", id: "b", source: "# Hi" },
  ]);
  const { core, workspace, clock } = openFolder({
    "prices.ipynb": text,
    "broken.ipynb": "{",
  });
  await workspace.openFile("prices.ipynb");
  const notebookOf = (
    path: string,
  ): NonNullable<Extract<OpenTab["content"], { kind: "text" }>["notebook"]> => {
    const { content } = tabOf(workspace, path);
    const notebook = content.kind === "text" ? content.notebook : null;
    if (notebook === null) {
      throw new Error(`${path} should be a notebook tab`);
    }
    return notebook;
  };
  const notebook = notebookOf("prices.ipynb");
  expect(notebook.getSnapshot().viewKind, "it should show cells").toBe("cells");
  notebook.changeSource("a", "x = 2");
  clock.advance(1_000);
  await expect
    .poll(() => core.files.get("prices.ipynb"), {
      message: "the edit should reach the file by itself",
    })
    .toBe(text.replace("x = 1", "x = 2"));

  notebook.deleteCell("a");
  const news = workspace.getSnapshot().news;
  workspace.holdNews(true);
  clock.advance(60_000);
  expect(workspace.getSnapshot().news, "held news should stay").toBe(news);
  workspace.holdNews(false);
  news?.action?.run();
  expect(
    workspace.getSnapshot().news,
    "a used button ends its news",
  ).toBeNull();
  expect(notebook.getSnapshot().cellList.length, "the cell is back").toBe(2);
  await workspace.tree.refresh();
  await rename(workspace, "prices.ipynb", "spread.ipynb");
  await expect
    .poll(() => textIn(workspace, "spread.ipynb"), {
      message: "the tab should follow the new name",
    })
    .toContain("x = 2");
  const lines = (core.files.get("spread.ipynb") ?? "").split("\n");
  const lineNumber = lines.findIndex((line) => line.includes("# Hi")) + 1;
  await workspace.openFileAtLine("spread.ipynb", lineNumber);
  const { viewKind, chosenKey } = notebookOf("spread.ipynb").getSnapshot();
  await workspace.openFile("broken.ipynb");
  const broken = notebookOf("broken.ipynb").getSnapshot();
  logger.info("notebook_opened", {
    viewKind,
    chosenKey,
    broken: broken.textReason,
  });
  expect(
    [viewKind, chosenKey],
    "a line of the file should choose its cell",
  ).toEqual(["cells", "b"]);
  expect(broken.viewKind, "a broken file should open as text").toBe("text");
});

/**
 * - Keeps the pinned tabs first: a pin and an unpin move a tab to the place
 *   right after them, and no other tab goes before them
 *
 * @example
 * Input: tabs 1, 2, and 3, with 3 pinned, then 2, then 3 unpinned
 * Output: 3 1 2, then 3 2 1, then 2 3 1
 */
test("the pinned tabs keep the left end of the strip", () => {
  const tab = (id: number): OpenTab => ({
    id,
    path: `${String(id)}.py`,
    saveState: null,
    content: { kind: "opening", isSlow: false },
    isReadOnlyNoted: false,
    isPinned: false,
  });
  const order = (tabList: readonly OpenTab[]): number[] =>
    tabList.map(({ id }) => id);
  const first = movePinned([tab(1), tab(2), tab(3)], 3, true);
  const second = movePinned(first, 2, true);
  const third = movePinned(second, 3, false);
  expect(order(first), "a pin moves to the left end").toEqual([3, 1, 2]);
  expect(order(second), "after the ones pinned before").toEqual([3, 2, 1]);
  expect(order(third), "an unpin goes right after the pinned").toEqual([
    2, 3, 1,
  ]);
  expect(
    order(movePinned(third, 2, true)),
    "a second pin moves nothing",
  ).toEqual([2, 3, 1]);
  expect(findNewPlace(second, 3), "never before a pinned tab").toBe(2);
  expect(findNewPlace(second, 1), "right of the open tab").toBe(3);
  expect(findNewPlace(second, null)).toBe(3);
  expect(order(listClosable(second, null))).toEqual([1]);
  expect(order(listClosable(second, 1)), "the kept one stays").toEqual([]);
  expect(fullPath("/home/an/notes", "docs/a.md")).toBe(
    "/home/an/notes/docs/a.md",
  );
  expect(fullPath("/", "a.md"), "no double slash at the root").toBe("/a.md");
});

/**
 * - Opens files and the terminal from a pinned tab, renames a pinned file, and
 *   presses the close command on a pinned tab
 *
 * @example
 * Input: a.py, b.py, c.py, a pin of c.py and a.py, d.py and the terminal opened from c.py, Cmd+W, a rename, and a delete
 * Output: the new tabs after the pinned ones, the pinned tab kept by the close command and the rename, and gone only with its file
 */
test("a pinned tab stays first, keeps its pin, and Cmd+W leaves it open", async () => {
  const { workspace } = openFolder({
    "a.py": "",
    "b.py": "",
    "c.py": "",
    "d.py": "",
  });
  await workspace.openFile("a.py");
  await workspace.openFile("b.py");
  await workspace.openFile("c.py");
  workspace.setPinned(tabOf(workspace, "c.py").id, true);
  workspace.setPinned(tabOf(workspace, "a.py").id, true);
  expect(pathsOf(workspace)).toEqual(["c.py", "a.py", "b.py"]);

  workspace.activateTab(tabOf(workspace, "c.py").id, "text");
  await workspace.openFile("d.py");
  expect(pathsOf(workspace), "a new file goes after the pinned").toEqual([
    "c.py",
    "a.py",
    "d.py",
    "b.py",
  ]);
  workspace.activateTab(tabOf(workspace, "c.py").id, "text");
  workspace.toggleTerminal();
  expect(pathsOf(workspace), "so does the terminal").toEqual([
    "c.py",
    "a.py",
    null,
    "d.py",
    "b.py",
  ]);

  workspace.activateTab(tabOf(workspace, "a.py").id, "text");
  workspace.runCommand("close_tab");
  await workspace.closeTab(tabOf(workspace, "a.py").id, "strip");
  await settle();
  expect(pathsOf(workspace), "a pinned tab does not close").toHaveLength(5);

  await workspace.tree.refresh();
  await rename(workspace, "a.py", "z.py");
  await expect.poll(() => textIn(workspace, "z.py")).toBe("");
  expect(tabOf(workspace, "z.py").isPinned, "a rename keeps the pin").toBe(
    true,
  );
  expect(pathsOf(workspace).slice(0, 2)).toEqual(["c.py", "z.py"]);

  workspace.setPinned(tabOf(workspace, "z.py").id, false);
  workspace.runCommand("close_tab");
  await expect
    .poll(() => pathsOf(workspace), { message: "unpinned, it closes" })
    .toEqual(["c.py", null, "d.py", "b.py"]);

  await workspace.tree.askDelete("c.py");
  await workspace.tree.confirmDelete();
  expect(pathsOf(workspace), "a deleted file takes its pinned tab").toEqual([
    null,
    "d.py",
    "b.py",
  ]);
});

/**
 * - Closes the other tabs and then all tabs, with pinned ones, edits that wait,
 *   and a save that fails
 *
 * @example
 * Input: edits of a.py, b.py, and c.py, b.py refused, d.py pinned; Close Others on c.py, then Close All
 * Output: a.py saved and closed, b.py and d.py kept with no question, then c.py closed too
 */
test("closing several tabs saves each, keeps the pinned and the unsaved, and asks nothing", async () => {
  const { core, workspace } = openFolder(
    { "a.py": "old\n", "b.py": "old\n", "c.py": "old\n", "d.py": "d\n" },
    { "a.py": "a new\n", "b.py": "b new\n", "c.py": "c new\n" },
  );
  core.refusals.set("save_file b.py", { kind: "no_permission" });
  await workspace.openFile("d.py");
  workspace.setPinned(tabOf(workspace, "d.py").id, true);
  await workspace.closeOtherTabs(tabOf(workspace, "c.py").id);
  await settle();
  expect(pathsOf(workspace)).toEqual(["d.py", "b.py", "c.py"]);
  expect(core.files.get("a.py"), "a.py is saved first").toBe("a new\n");
  expect(activePath(workspace), "the tab of the menu shows").toBe("c.py");
  expect(workspace.getSnapshot().questionList, "no question").toBeNull();
  expect(tabOf(workspace, "b.py").saveState?.status, "with its notice").toBe(
    "failed",
  );
  expect(textIn(workspace, "b.py"), "and its edit").toBe("b new\n");
  expect(workspace.getSnapshot().focusRequest.place).toBe("stays");

  await workspace.closeAllTabs();
  await settle();
  expect(pathsOf(workspace)).toEqual(["d.py", "b.py"]);
  expect(core.files.get("c.py")).toBe("c new\n");
  expect(core.count("discard_file", "b.py"), "no edit is given up").toBe(0);
  logger.info("tabs_closed", { left: pathsOf(workspace) });
});
