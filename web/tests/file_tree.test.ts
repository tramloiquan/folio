//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  CoreError,
  type Entry,
  installCoreStandIn,
} from "../src/bridge_client";
import { FolderTree } from "../src/file_tree";
import { logger as rootLogger } from "../src/sysconf";
import { FolderStandIn } from "./folder_stand_in";

const logger = rootLogger.bind({ src: "tests/file_tree.test.ts" });

//////////////////////////////////////////////////////////////////////
// FILE TREE TESTS
//////////////////////////////////////////////////////////////////////

/** An entry of a made-up folder. */
function entry(name: string, kind: Entry["kind"] = "file"): Entry {
  return { name, kind, is_link: false };
}

/** A stand-in core that lists the folders of a map, and notes each request. */
function listingCore(folderMap: Map<string, Entry[]>): {
  readonly asked: string[];
  remove(): void;
} {
  const asked: string[] = [];
  const standIn = installCoreStandIn({
    list_folder: (args) => {
      asked.push(args.path);
      const entryList = folderMap.get(args.path);
      if (entryList === undefined) {
        throw new CoreError({ kind: "no_permission" });
      }
      return {
        answer: { entry_list: entryList, skipped_count: 0, is_cut: false },
        payload: null,
      };
    },
  });
  return {
    asked,
    remove: () => {
      standIn.remove();
    },
  };
}

/** The paths of the entry rows, and the sentences of the other rows. */
function shown(tree: FolderTree): string[] {
  return tree
    .getSnapshot()
    .rows.map((row) => (row.type === "note" ? row.text : row.path));
}

/**
 * - Lists folders first in name order, and a folder only once it is opened
 *
 * @example
 * Input: a top folder with b.md, a10, a2, and the folder src
 * Output: src, a2, a10, b.md, and src is asked for after toggle
 */
test("folder tree lists folders first and loads a folder when opened", async () => {
  const core = listingCore(
    new Map([
      ["", [entry("b.md"), entry("a10"), entry("src", "folder"), entry("a2")]],
      ["src", [entry("main.rs"), entry("deep", "folder")]],
      ["src/deep", [entry("x")]],
    ]),
  );
  try {
    const tree = new FolderTree(1);
    await tree.load();
    expect(shown(tree), "folders come first").toEqual([
      "src",
      "a2",
      "a10",
      "b.md",
    ]);
    expect(core.asked, "only the top is listed").toEqual([""]);
    await tree.toggle("src");
    await tree.toggle("src/deep");
    await tree.toggle("src");
    expect(shown(tree), "a closed folder hides its rows").toHaveLength(4);
    await tree.toggle("src");
    logger.info("tree_shown", { rows: shown(tree) });
    expect(shown(tree), "the folder inside stays open").toContain("src/deep/x");
  } finally {
    core.remove();
  }
});

/**
 * - Follows notices of its own folder, and ignores every other one
 *
 * @example
 * Input: a notice of folder 2, then of folder 1 for "src/new"
 * Output: nothing is asked, then src is listed again
 */
test("folder tree follows notices of its folder", async () => {
  const folderMap = new Map([
    ["", [entry("src", "folder")]],
    ["src", [entry("old")]],
  ]);
  const core = listingCore(folderMap);
  try {
    const tree = new FolderTree(1);
    await tree.load();
    await tree.toggle("src");
    core.asked.length = 0;
    await tree.applyNotice({
      kind: "folder_changed",
      folder_number: 2,
      path_list: null,
    });
    expect(core.asked, "another folder is ignored").toEqual([]);

    folderMap.set("src", [entry("new"), entry("old")]);
    await tree.applyNotice({
      kind: "folder_changed",
      folder_number: 1,
      path_list: ["src/new"],
    });
    expect(core.asked, "only the touched folder").toEqual(["src"]);
    expect(shown(tree), "the new file shows").toEqual([
      "src",
      "src/new",
      "src/old",
    ]);

    tree.focus("src/new");
    folderMap.set("", []);
    await tree.applyNotice({
      kind: "folder_changed",
      folder_number: 1,
      path_list: null,
    });
    expect(shown(tree), "a removed folder is gone").toEqual([
      "This folder is empty",
    ]);
    expect(
      tree.getSnapshot().focusPath,
      "the focus moves to a row that is there",
    ).toBe(tree.getSnapshot().rows[0]?.path);
  } finally {
    core.remove();
  }
});

/**
 * - Says under a folder why it cannot be listed
 *
 * @example
 * Input: opening a folder this account cannot read
 * Output: "No permission to read"
 */
test("folder tree says why a folder cannot be listed", async () => {
  const core = listingCore(new Map([["", [entry("locked", "folder")]]]));
  try {
    const tree = new FolderTree(1);
    await tree.load();
    await tree.toggle("locked");
    expect(shown(tree), "the sentence sits under the folder").toEqual([
      "locked",
      "No permission to read",
    ]);
    expect(tree.getSnapshot().errorText, "it is announced").toContain(
      "No permission",
    );
  } finally {
    core.remove();
  }
});

/**
 * - Creates, renames, moves, and deletes entries of a local and of a server folder,
 *   and refuses a taken name while it is typed
 *
 * @example
 * Input: a new file beside src/a.ts, then src renamed to lib, moved into docs, and deleted
 * Output: the core gets each call, the tree follows, and src's open folders stay open
 */
test("folder tree creates, renames, moves, and deletes entries", async () => {
  const folder = new FolderStandIn({
    "docs/a.md": "# A\n",
    "src/core/a.ts": "",
    "readme.md": "",
  });
  try {
    const tree = new FolderTree(1);
    await tree.load();
    await tree.toggle("src");
    await tree.toggle("src/core");

    tree.select("src/core/a.ts");
    await tree.startNew("file");
    expect(shown(tree), "the field sits in the chosen file's folder").toContain(
      "src/core\0new",
    );
    tree.setName("a.ts");
    expect(tree.getSnapshot().naming?.errorText, "a taken name").toBe(
      "A file with this name exists",
    );
    expect(await tree.commitName(), "Enter does nothing with it").toBeNull();
    tree.setName("x/y");
    expect(tree.getSnapshot().naming?.errorText).toBe("A name cannot hold /");
    tree.setName("b.ts");
    expect(await tree.commitName(), "the new file is opened").toBe(
      "src/core/b.ts",
    );
    expect(folder.files.get("src/core/b.ts"), "it is made").toBe("");
    expect(tree.getSnapshot().focusPath).toBe("src/core/b.ts");

    await tree.startNew("folder", "");
    tree.setName("drafts");
    expect(await tree.commitName(), "a folder opens no tab").toBeNull();
    expect(shown(tree), "the empty folder has a row").toContain("drafts");

    tree.select("src/core/a.ts");
    await tree.startRename("src");
    expect(tree.getSnapshot().naming?.text, "the old name").toBe("src");
    tree.setName("docs");
    expect(tree.getSnapshot().naming?.errorText).toBe(
      "A folder with this name exists",
    );
    tree.setName("lib");
    await tree.commitName();
    expect(shown(tree), "the open folders stay open").toEqual(
      expect.arrayContaining(["lib", "lib/core", "lib/core/b.ts"]),
    );
    expect(tree.getSnapshot().selectedPath).toBe("lib/core/a.ts");

    expect(tree.canMove("lib", "lib/core"), "not into itself").toBe(false);
    expect(tree.canMove("lib/core", "lib"), "not where it is").toBe(false);
    tree.cut("lib");
    await tree.paste("docs");
    expect(folder.files.has("docs/lib/core/b.ts"), "moved").toBe(true);
    expect(tree.getSnapshot().cutPath, "the cut is spent").toBeNull();

    await tree.toggle("docs");
    expect(shown(tree)).toEqual(expect.arrayContaining(["docs/lib/core"]));

    await tree.askDelete("docs/lib");
    expect(tree.getSnapshot().removal, "what it takes").toEqual({
      path: "docs/lib",
      kind: "folder",
      isLink: false,
      itemCount: 2,
      isCut: false,
      isForGood: false,
    });
    tree.cancelDelete();
    expect(folder.count("delete_entry", "docs/lib"), "nothing yet").toBe(0);
    await tree.askDelete("docs/lib");
    await tree.confirmDelete();
    expect(folder.files.has("docs/lib/core/a.ts"), "deleted").toBe(false);
    logger.info("tree_after_actions", { rows: shown(tree) });
    expect(shown(tree)).not.toContain("docs/lib");
  } finally {
    folder.remove();
  }
});

/**
 * - Asks the holder before a move or delete, stops when told to, and words each refusal
 *
 * @example
 * Input: a holder that calls off, then a core that refuses
 * Output: nothing changes, and the news says why
 */
test("folder tree lets its holder stop a change and tells a refusal", async () => {
  const folder = new FolderStandIn({ "a.md": "", "docs/b.md": "" });
  const newsList: string[] = [];
  const changeList: string[] = [];
  let isAllowed = false;
  try {
    const tree = new FolderTree(1, {
      isRemote: true,
      onStatus: (message) => newsList.push(message),
      applyChange: async (change) => {
        changeList.push(`${change.type} ${change.path}`);
        if (isAllowed) {
          await change.run();
        }
        return isAllowed;
      },
    });
    await tree.load();
    await tree.move("a.md", "docs");
    await tree.askDelete("a.md");
    expect(tree.getSnapshot().removal?.isForGood, "a server has no trash").toBe(
      true,
    );
    await tree.confirmDelete();
    expect(changeList).toEqual(["move a.md", "delete a.md"]);
    expect(folder.files.has("a.md"), "the holder called both off").toBe(true);

    isAllowed = true;
    folder.files.set("docs/a.md", "");
    await tree.move("a.md", "docs");
    expect(newsList.at(-1), "a taken name stops the move").toBe(
      "Cannot move a.md: A file or folder with this name exists",
    );

    folder.refusals.set("rename_entry a.md", { kind: "no_permission" });
    await tree.startRename("a.md");
    tree.setName("c.md");
    await tree.commitName();
    expect(tree.getSnapshot().naming?.errorText, "under the field").toBe(
      "No permission to change this",
    );
    tree.cancelName();
    expect(tree.getSnapshot().naming).toBeNull();

    await tree.startRename("a.md");
    folder.files.delete("a.md");
    await tree.refresh();
    expect(
      tree.getSnapshot().naming,
      "the field goes with its file",
    ).toBeNull();
  } finally {
    folder.remove();
  }
});
