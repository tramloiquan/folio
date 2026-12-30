//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type CallError,
  CoreError,
  CoreManager,
  type Entry,
  type EntryKind,
  type FolderListing,
  type Notice,
} from "../bridge_client";
import { logger as rootLogger } from "../sysconf";
import {
  buildRows,
  type DraftEntry,
  type FolderRecord,
  joinPath,
  parentPath,
  sortEntries,
  type TreeRow,
} from "./tree_rows";
import { explainFailure, explainName, shownName } from "./tree_words";

const logger = rootLogger.bind({ src: "src/file_tree/folder_tree.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The wait before a folder that is being listed says so. */
const LOADING_DELAY_MS = 1000;

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a component draws. */
export interface TreeSnapshot {
  readonly rows: readonly TreeRow[];
  readonly selectedPath: string | null;
  readonly focusPath: string | null;
  /** Whether the tree is to take the keyboard when it is drawn. */
  readonly isFocusAsked: boolean;
  /** The last failure, for a screen reader; empty when the last list worked. */
  readonly errorText: string;
  /** The field in which an entry gets its name, or null. */
  readonly naming: TreeNaming | null;
  /** The entry that Paste would move, or null. */
  readonly cutPath: string | null;
  /** The delete that waits for an answer, or null. */
  readonly removal: TreeRemoval | null;
  /** Whether an action runs, so no second one starts. */
  readonly isBusy: boolean;
}

/** The name that the operator types: of a new entry, or a new name of an entry. */
export type TreeNaming = {
  readonly text: string;
  readonly errorText: string;
} & (
  | ({ readonly type: "new" } & DraftEntry)
  | { readonly type: "rename"; readonly path: string }
);

/** What a delete would take, for the question before it. */
export interface TreeRemoval {
  readonly path: string;
  readonly kind: EntryKind;
  readonly isLink: boolean;
  readonly itemCount: number;
  readonly isCut: boolean;
  /** Whether no trash can give it back. */
  readonly isForGood: boolean;
}

/** A change that moves or removes an entry, handed to the holder of the tree. */
export interface TreeChange {
  readonly type: "move" | "delete";
  readonly path: string;
  /** Makes the change in the folder, and gives the new path, or null after a delete. */
  readonly run: () => Promise<string | null>;
}

/** What the holder of a tree tells it. */
export interface FolderTreeOptions {
  /** Whether the folder is on a server, where a delete cannot be undone. */
  readonly isRemote?: boolean;
  /** Runs a change with what is open below its path kept right; resolves false to call it off. */
  readonly applyChange?: (change: TreeChange) => Promise<boolean>;
  /** Shows the news of a failed action. */
  readonly onStatus?: (message: string) => void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Picks the sentence for a folder that could not be listed
 *
 * @param failure - the named error of the core
 * @returns the sentence
 * @example
 * Input: { kind: "no_permission" }
 * Output: "No permission to read"
 */
function failureText(failure: CallError): string {
  const textMap: Partial<Record<CallError["kind"], string>> = {
    not_found: "No longer there",
    no_permission: "No permission to read",
    outside_folder: "Leads outside the folder",
  };
  return textMap[failure.kind] ?? "Cannot read this folder";
}

/**
 * - Says why a file action failed, and notes it in the log
 *
 * @param error - what the call threw
 * @returns the sentence
 * @example
 * Input: a CoreError of { kind: "no_permission" }
 * Output: "No permission to change this"
 */
function actionFailureText(error: unknown): string {
  logger.warn("file_action_failed", {
    reason: error instanceof Error ? error.message : String(error),
  });
  return error instanceof CoreError
    ? explainFailure(error.failure)
    : "That did not work";
}

/**
 * - Gives a path its place after the entry at `oldPath` went to `newPath`
 *
 * @param path - any path
 * @param oldPath - where the entry was
 * @param newPath - where it is now, or null when it is gone
 * @returns the same path when it is not the entry or below it; null when it is gone
 * @example
 * Input: movedPath("src/a.ts", "src", "lib")
 * Output: "lib/a.ts"
 */
function movedPath(
  path: string | null,
  oldPath: string,
  newPath: string | null,
): string | null {
  if (path !== oldPath && path?.startsWith(`${oldPath}/`) !== true) {
    return path;
  }
  return newPath === null ? null : `${newPath}${path.slice(oldPath.length)}`;
}

/**
 * - Runs a change of a tree that has nothing open to keep right
 *
 * @param change - the change
 * @returns true once it is done
 * @throws CoreError when the change is refused
 * @example
 * Input: a delete of "a.md"
 * Output: true, and the file is gone
 */
async function runChange(change: TreeChange): Promise<boolean> {
  await change.run();
  return true;
}

//////////////////////////////////////////////////////////////////////
// FOLDER TREE CLASS
//////////////////////////////////////////////////////////////////////

/** The tree of one open folder, which lives longer than the component that draws it. */
export class FolderTree {
  readonly #folderNumber: number;
  /** The folders that are open and on the screen, the top one included. */
  readonly #records = new Map<string, FolderRecord>();
  /** The folders the operator opened, also those inside a closed one. */
  readonly #openPaths = new Set<string>();
  readonly #listeners = new Set<() => void>();
  readonly #options: FolderTreeOptions;
  /** The row that was focused or chosen last, which a command of the menu means. */
  #target: string | null = null;
  /** What the core said about the typed name. */
  #nameFailure = "";
  #snapshot: TreeSnapshot = {
    rows: [],
    selectedPath: null,
    focusPath: null,
    isFocusAsked: false,
    errorText: "",
    naming: null,
    cutPath: null,
    removal: null,
    isBusy: false,
  };

  /**
   * - Starts with nothing listed
   *
   * @param folderNumber - the number of the open folder
   * @param options - whether it is on a server, and what keeps the open files right
   * @example
   * Input: new FolderTree(1, { isRemote: true })
   * Output: a tree with no rows, whose deletes are for good
   */
  constructor(folderNumber: number, options: FolderTreeOptions = {}) {
    this.#folderNumber = folderNumber;
    this.#options = options;
  }

  /**
   * - Calls back after each change
   *
   * @param listener - what to call
   * @returns what stops the calls
   * @example
   * Input: tree.subscribe(draw)
   * Output: draw runs after each change until the returned function runs
   */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * - Gives what is to be drawn, the same object until something changes
   *
   * @returns the snapshot
   * @example
   * Input: tree.getSnapshot() after load()
   * Output: the rows of the top folder
   */
  getSnapshot = (): TreeSnapshot => this.#snapshot;

  /**
   * - Lists the top folder, unless it is listed or being listed already
   *
   * @returns when the list and the open folders below it are in
   * @example
   * Input: await tree.load()
   * Output: the snapshot holds the top entries
   */
  async load(): Promise<void> {
    const record = this.#records.get("");
    await (record === undefined ? this.#list("") : record.pending);
  }

  /**
   * - Opens a closed folder, or closes an open one and forgets what is inside
   *
   * @param path - the folder
   * @returns when an opened folder is listed
   * @example
   * Input: await tree.toggle("src")
   * Output: the entries of src follow its row
   */
  async toggle(path: string): Promise<void> {
    if (this.#openPaths.delete(path)) {
      for (const known of [...this.#records.keys()]) {
        if (known === path || known.startsWith(`${path}/`)) {
          this.#records.delete(known);
        }
      }
      this.#publish();
    } else {
      this.#openPaths.add(path);
      const listed = this.#list(path);
      this.#publish();
      await listed;
    }
  }

  /**
   * - Marks the chosen row, which may not be on the screen
   *
   * @param path - the chosen entry, or null for none
   * @example
   * Input: tree.select("docs/a.md")
   * Output: that row is drawn as chosen
   */
  select(path: string | null): void {
    this.#target = path ?? this.#target;
    this.#change({ selectedPath: path });
  }

  /**
   * - Remembers the row that the keyboard is on
   *
   * @param path - the row
   * @example
   * Input: tree.focus("src")
   * Output: Tab into the tree lands on src
   */
  focus(path: string): void {
    this.#target = path;
    if (path !== this.#snapshot.focusPath) {
      this.#change({ focusPath: path });
    }
  }

  /**
   * - Asks the component to take the keyboard, now or when it is next drawn
   *
   * @example
   * Input: tree.requestFocus()
   * Output: the focused row of the tree has the keyboard
   */
  requestFocus(): void {
    this.#change({ isFocusAsked: true });
  }

  /**
   * - Notes that the component took the keyboard, so a later drawing does not
   *
   * @example
   * Input: tree.focusTaken() after tree.requestFocus()
   * Output: isFocusAsked is false
   */
  focusTaken(): void {
    this.#change({ isFocusAsked: false });
  }

  /**
   * - Lists again the folders that a change of this folder touches
   * - Ignores every other notice, and a notice of another folder
   *
   * @param notice - any notice of the window
   * @returns when the lists are in
   * @example
   * Input: { kind: "folder_changed", folder_number: 1, path_list: ["src/a.ts"] }
   * Output: src is listed again, if it is open
   */
  async applyNotice(notice: Notice): Promise<void> {
    if (
      notice.kind !== "folder_changed" ||
      notice.folder_number !== this.#folderNumber
    ) {
      return;
    }
    if (notice.path_list === null) {
      await this.refresh();
      return;
    }
    // A path names what changed: its folder shows it, and it may be a folder itself
    const touched = new Set(
      notice.path_list.flatMap((path) => [path, parentPath(path)]),
    );
    await Promise.all(
      [...touched]
        .filter((path) => this.#records.has(path))
        .map((path) => this.#list(path)),
    );
  }

  /**
   * - Lists every folder on the screen again
   *
   * @returns when the lists are in
   * @example
   * Input: await tree.refresh() after a file was added outside
   * Output: the file has a row
   */
  async refresh(): Promise<void> {
    await Promise.all(
      [...this.#records.keys()].map((path) => this.#list(path)),
    );
  }

  /**
   * - Opens the field of a new entry, first in its folder, which is opened for it
   * - Without a folder, the chosen folder takes it, or the folder of the chosen file
   *
   * @param kind - a file or a folder
   * @param folderPath - the folder, empty for the top
   * @returns once the field is drawn
   * @example
   * Input: startNew("file") with the row "src/a.ts" chosen
   * Output: an empty field in src
   */
  async startNew(kind: "file" | "folder", folderPath?: string): Promise<void> {
    if (this.#snapshot.isBusy) {
      return;
    }
    const folder = folderPath ?? (await this.#targetFolder());
    await this.#openFolder(folder);
    this.#nameFailure = "";
    this.#change({
      naming: {
        type: "new",
        folderPath: folder,
        kind,
        text: "",
        errorText: "",
      },
    });
    this.#publish();
  }

  /**
   * - Opens the field with the name of an entry, whose folders are opened for it
   *
   * @param path - the entry; the chosen one when left out
   * @returns once the field is drawn, or at once when there is no such entry
   * @example
   * Input: startRename("docs/a.md")
   * Output: the row of a.md holds a field with "a.md"
   */
  async startRename(path?: string): Promise<void> {
    const wanted = path ?? this.#target;
    if (this.#snapshot.isBusy || wanted === null) {
      return;
    }
    await this.#openFolder(parentPath(wanted));
    const entry = this.#entryAt(wanted);
    if (entry === undefined) {
      return;
    }
    this.#nameFailure = "";
    this.focus(wanted);
    this.#change({
      naming: {
        type: "rename",
        path: wanted,
        text: entry.name,
        errorText: "",
      },
    });
    this.#publish();
  }

  /**
   * - Takes the typed name, and says at once when it cannot be used
   *
   * @param text - the typed name
   * @example
   * Input: setName("src") in a folder that holds "src"
   * Output: the field says "A folder with this name exists"
   */
  setName(text: string): void {
    const { naming } = this.#snapshot;
    if (naming !== null && !this.#snapshot.isBusy) {
      this.#nameFailure = "";
      this.#change({ naming: { ...naming, text } });
      this.#publish();
    }
  }

  /**
   * - Makes the new entry, or renames the entry, with the typed name
   * - An empty or unusable name keeps the field; the old name closes it
   *
   * @returns the path of a new file, which is to be opened, or null
   * @example
   * Input: commitName() with "b.md" in the field of a new file at the top
   * Output: "b.md", and the tree has its row
   */
  async commitName(): Promise<string | null> {
    const { naming, isBusy } = this.#snapshot;
    let made: string | null = null;
    if (
      naming !== null &&
      !isBusy &&
      naming.text !== "" &&
      naming.errorText === ""
    ) {
      if (naming.type === "new") {
        made = await this.#create(naming);
      } else if (naming.text === this.#entryAt(naming.path)?.name) {
        this.cancelName();
        this.requestFocus();
      } else {
        await this.#relocate(naming.path, async () => {
          const { answer } = await coreManager.request("rename_entry", {
            folder_number: this.#folderNumber,
            path: naming.path,
            new_name: naming.text,
          });
          return answer;
        });
      }
    }
    return made;
  }

  /**
   * - Closes the field and changes nothing; while an action runs, the field stays
   *
   * @example
   * Input: cancelName() while a new name is typed
   * Output: the field is gone
   */
  cancelName(): void {
    if (this.#snapshot.naming !== null && !this.#snapshot.isBusy) {
      this.#change({ naming: null });
      this.#publish();
    }
  }

  /**
   * - Marks an entry to be moved by Paste
   *
   * @param path - the entry, or null to mark nothing
   * @example
   * Input: cut("docs/a.md")
   * Output: that row is dimmed
   */
  cut(path: string | null): void {
    this.#change({ cutPath: path });
  }

  /**
   * - Tells whether an entry can move into a folder
   *
   * @param path - the entry, or null
   * @param folderPath - the folder, empty for the top
   * @returns false for its own folder, itself, and a folder of its own
   * @example
   * Input: canMove("src", "src/core")
   * Output: false
   */
  canMove(path: string | null, folderPath: string): boolean {
    return (
      path !== null &&
      parentPath(path) !== folderPath &&
      folderPath !== path &&
      !folderPath.startsWith(`${path}/`)
    );
  }

  /**
   * - Moves an entry into a folder; a taken name there stops it
   *
   * @param path - the entry
   * @param folderPath - the folder, empty for the top
   * @returns once the tree shows the answer
   * @example
   * Input: move("a.md", "docs")
   * Output: the entry is docs/a.md
   */
  async move(path: string, folderPath: string): Promise<void> {
    if (this.#snapshot.isBusy || !this.canMove(path, folderPath)) {
      return;
    }
    await this.#relocate(path, async () => {
      const { answer } = await coreManager.request("move_entry", {
        folder_number: this.#folderNumber,
        path,
        target_path: folderPath,
      });
      return answer;
    });
  }

  /**
   * - Moves the cut entry into a folder
   *
   * @param folderPath - the folder, empty for the top
   * @returns once the move is done, or at once with nothing cut
   * @example
   * Input: cut("a.md"), then paste("docs")
   * Output: the entry is docs/a.md, and nothing is cut
   */
  async paste(folderPath: string): Promise<void> {
    const { cutPath } = this.#snapshot;
    if (cutPath !== null) {
      await this.move(cutPath, folderPath);
    }
  }

  /**
   * - Measures an entry, and puts the question before its delete
   *
   * @param path - the entry; the chosen one when left out
   * @returns once the question is there, or the failure is told
   * @example
   * Input: askDelete("drafts"), a folder with 14 items
   * Output: the snapshot holds a removal with itemCount 14
   */
  async askDelete(path?: string): Promise<void> {
    const wanted = path ?? this.#target;
    // A sentence about a folder is no entry; its path holds a zero byte
    if (
      this.#snapshot.isBusy ||
      wanted === null ||
      wanted === "" ||
      wanted.includes("\0")
    ) {
      return;
    }
    this.#change({ isBusy: true });
    try {
      const { answer } = await coreManager.request("measure_entry", {
        folder_number: this.#folderNumber,
        path: wanted,
      });
      this.#change({
        removal: {
          path: wanted,
          kind: answer.kind,
          isLink: answer.is_link,
          itemCount: answer.item_count,
          isCut: answer.is_cut,
          isForGood: this.#options.isRemote === true,
        },
      });
    } catch (error) {
      this.#options.onStatus?.(
        `Cannot delete ${shownName(wanted)}: ${actionFailureText(error)}`,
      );
    } finally {
      this.#change({ isBusy: false });
    }
  }

  /**
   * - Deletes what the question names
   *
   * @returns once the tree shows the answer
   * @example
   * Input: confirmDelete() with a question about "a.md"
   * Output: a.md is gone, and the tree has no row for it
   */
  async confirmDelete(): Promise<void> {
    const { removal, isBusy } = this.#snapshot;
    if (removal === null || isBusy) {
      return;
    }
    const { path } = removal;
    const openBelow = this.#openBelow(path);
    this.#change({ removal: null, isBusy: true });
    try {
      const applyChange = this.#options.applyChange ?? runChange;
      const isDone = await applyChange({
        type: "delete",
        path,
        run: async () => {
          await coreManager.request("delete_entry", {
            folder_number: this.#folderNumber,
            path,
          });
          return null;
        },
      });
      if (isDone) {
        await this.#follow(path, null, openBelow);
      }
      this.requestFocus();
    } catch (error) {
      this.#options.onStatus?.(
        `Cannot delete ${shownName(path)}: ${actionFailureText(error)}`,
      );
      await this.#relist([parentPath(path)]);
    } finally {
      this.#change({ isBusy: false });
    }
  }

  /**
   * - Drops the question, and deletes nothing
   *
   * @example
   * Input: cancelDelete()
   * Output: the question is gone
   */
  cancelDelete(): void {
    this.#change({ removal: null });
  }

  /**
   * - Gives the folder that a new entry of the chosen row goes into
   *
   * @returns a chosen folder itself, the folder of a chosen file, or the top
   * @example
   * Input: #targetFolder() with "src/a.ts" chosen
   * Output: "src"
   */
  async #targetFolder(): Promise<string> {
    const target = this.#target;
    if (target === null) {
      return "";
    }
    // A sentence about a folder stands for that folder
    const [noteFolder, note] = target.split("\0");
    if (note !== undefined) {
      return noteFolder ?? "";
    }
    await this.#openFolder(parentPath(target));
    return this.#entryAt(target)?.kind === "folder"
      ? target
      : parentPath(target);
  }

  /**
   * - Opens a folder and every folder that holds it, and lists those not listed yet
   *
   * @param folderPath - the folder, empty for the top
   * @returns once its entries are in
   * @example
   * Input: #openFolder("docs/notes") with both closed
   * Output: both are open
   */
  async #openFolder(folderPath: string): Promise<void> {
    await this.load();
    const nameList = folderPath === "" ? [] : folderPath.split("/");
    for (let count = 1; count <= nameList.length; count += 1) {
      const path = nameList.slice(0, count).join("/");
      this.#openPaths.add(path);
      await (this.#records.get(path)?.pending ??
        (this.#records.has(path) ? null : this.#list(path)));
    }
    this.#publish();
  }

  /**
   * - Gives the listed entry at a path
   *
   * @param path - the entry
   * @returns the entry, or undefined when its folder lists none of that name
   * @example
   * Input: #entryAt("docs/a.md") with docs open
   * Output: { name: "a.md", kind: "file", is_link: false }
   */
  #entryAt(path: string): Entry | undefined {
    const name = path.slice(path.lastIndexOf("/") + 1);
    return this.#records
      .get(parentPath(path))
      ?.entries?.find((entry) => entry.name === name);
  }

  /**
   * - Gives the open folders at a path and below it, before a change makes them vanish
   *
   * @param path - the entry
   * @returns their paths
   * @example
   * Input: #openBelow("src") with src and src/core open
   * Output: ["src", "src/core"]
   */
  #openBelow(path: string): string[] {
    return [...this.#openPaths].filter(
      (open) => open === path || open.startsWith(`${path}/`),
    );
  }

  /**
   * - Makes the new entry, and gives it the focus
   * - Is the entry point of the call, so a refusal ends here as a sentence under the field
   *
   * @param naming - the field of the new entry
   * @returns the path of a new file, or null
   * @example
   * Input: a new folder "drafts" at the top
   * Output: null, and the tree has the row "drafts"
   */
  async #create(
    naming: Extract<TreeNaming, { readonly type: "new" }>,
  ): Promise<string | null> {
    const { folderPath, kind, text } = naming;
    const path = joinPath(folderPath, text);
    let made: string | null = null;
    this.#change({ isBusy: true });
    try {
      await coreManager.request(
        kind === "file" ? "create_file" : "create_folder",
        { folder_number: this.#folderNumber, path },
      );
      this.#change({ naming: null });
      await this.#relist([folderPath]);
      this.select(path);
      this.focus(path);
      this.requestFocus();
      made = kind === "file" ? path : null;
    } catch (error) {
      this.#nameFailure = actionFailureText(error);
    } finally {
      this.#change({ isBusy: false });
      this.#publish();
    }
    return made;
  }

  /**
   * - Renames or moves an entry: the holder of the tree wraps the call, and the tree follows
   * - Is the entry point of the change, so a refusal ends here: under the field of
   *   a rename, or as news
   *
   * @param path - the entry
   * @param call - the request, which gives the new path
   * @returns once the tree shows the answer
   * @example
   * Input: a rename of "src" to "lib"
   * Output: lib is open as src was, and the focus is on it
   */
  async #relocate(path: string, call: () => Promise<string>): Promise<void> {
    const openBelow = this.#openBelow(path);
    const isNamed = this.#snapshot.naming !== null;
    this.#change({ isBusy: true });
    try {
      let newPath = path;
      const applyChange = this.#options.applyChange ?? runChange;
      const isDone = await applyChange({
        type: "move",
        path,
        run: async () => {
          newPath = await call();
          return newPath;
        },
      });
      this.#change({ naming: null });
      if (isDone) {
        await this.#follow(path, newPath, openBelow);
      }
      this.focus(isDone ? newPath : path);
      this.requestFocus();
    } catch (error) {
      const text = actionFailureText(error);
      if (isNamed) {
        this.#nameFailure = text;
      } else {
        this.#options.onStatus?.(`Cannot move ${shownName(path)}: ${text}`);
      }
      await this.#relist([parentPath(path)]);
    } finally {
      this.#change({ isBusy: false });
      this.#publish();
    }
  }

  /**
   * - Gives the open folders, the chosen row, and the cut mark their new place after a change
   * - Then lists the folders that the change touched, since a server reports none
   *
   * @param oldPath - where the entry was
   * @param newPath - where it is now, or null when it is gone
   * @param openBelow - the folders that were open at it, from before the change
   * @returns once the lists are in
   * @example
   * Input: #follow("src", "lib", ["src"])
   * Output: lib is open, and the top is listed again
   */
  async #follow(
    oldPath: string,
    newPath: string | null,
    openBelow: readonly string[],
  ): Promise<void> {
    for (const open of openBelow) {
      this.#openPaths.delete(open);
      const next = movedPath(open, oldPath, newPath);
      if (next !== null) {
        this.#openPaths.add(next);
      }
    }
    for (const known of [...this.#records.keys()]) {
      if (movedPath(known, oldPath, newPath) !== known) {
        this.#records.delete(known);
      }
    }
    const { selectedPath, cutPath } = this.#snapshot;
    this.#target = movedPath(this.#target, oldPath, newPath);
    this.#change({
      selectedPath: movedPath(selectedPath, oldPath, newPath),
      // The entry that was cut has had its move
      cutPath:
        cutPath === oldPath ? null : movedPath(cutPath, oldPath, newPath),
    });
    await this.#relist([
      parentPath(oldPath),
      ...(newPath === null ? [] : [parentPath(newPath)]),
    ]);
  }

  /**
   * - Lists again the folders among these that are on the screen
   *
   * @param folderList - the folders, which may repeat
   * @returns once the lists are in
   * @example
   * Input: #relist(["", ""])
   * Output: the top is listed once
   */
  async #relist(folderList: readonly string[]): Promise<void> {
    await Promise.all(
      [...new Set(folderList)]
        .filter((folder) => this.#records.has(folder))
        .map((folder) => this.#list(folder)),
    );
    this.#publish();
  }

  /**
   * - Lists one folder, never twice at the same time
   * - A call that arrives while the folder is being listed lists it once more
   *
   * @param path - the folder
   * @returns when the folder and the open folders new below it are listed
   * @example
   * Input: #list("src") twice in a row
   * Output: two requests, one after the other
   */
  #list(path: string): Promise<void> {
    let record = this.#records.get(path);
    if (record === undefined) {
      record = {
        entries: null,
        errorText: null,
        skippedCount: 0,
        isCut: false,
        isSlow: false,
        isAgain: false,
        pending: null,
      };
      this.#records.set(path, record);
    }
    if (record.pending === null) {
      record.pending = this.#request(path, record);
    } else {
      record.isAgain = true;
    }
    return record.pending;
  }

  /**
   * - Asks the core for a folder until no newer change waits, and draws each answer
   * - Drops the answer of a folder that was closed or removed meanwhile
   *
   * @param path - the folder
   * @param record - its record
   * @returns when done
   * @example
   * Input: a folder this account cannot read
   * Output: the record holds "No permission to read"
   */
  async #request(path: string, record: FolderRecord): Promise<void> {
    const timer = setTimeout(() => {
      record.isSlow = true;
      this.#publish();
    }, LOADING_DELAY_MS);
    try {
      do {
        record.isAgain = false;
        let listing: FolderListing | null = null;
        let errorText: string | null = null;
        try {
          const reply = await coreManager.request("list_folder", {
            folder_number: this.#folderNumber,
            path,
          });
          listing = reply.answer;
        } catch (error) {
          logger.warn("folder_not_listed", {
            reason: error instanceof Error ? error.message : String(error),
          });
          errorText =
            error instanceof CoreError
              ? failureText(error.failure)
              : "Cannot read this folder";
        }
        if (this.#records.get(path) !== record) {
          return;
        }
        record.errorText = errorText;
        record.entries =
          listing === null ? null : sortEntries(listing.entry_list);
        record.skippedCount = listing?.skipped_count ?? 0;
        record.isCut = listing?.is_cut ?? false;
        this.#prune(path, record);
        this.#publish(errorText ?? "");
        // Its pending flag is read again, since a change may have set it meanwhile
      } while (this.#isAgain(record));
    } finally {
      clearTimeout(timer);
      record.pending = null;
    }
    await Promise.all(
      (record.entries ?? [])
        .map((entry) => joinPath(path, entry.name))
        .filter(
          (child) => this.#openPaths.has(child) && !this.#records.has(child),
        )
        .map((child) => this.#list(child)),
    );
  }

  /**
   * - Tells whether a change arrived while a folder was being listed
   *
   * @param record - the record of the folder
   * @returns true when it is to be listed once more
   * @example
   * Input: a record with isAgain true
   * Output: true
   */
  #isAgain(record: FolderRecord): boolean {
    return record.isAgain;
  }

  /**
   * - Forgets the folders below a listed one that are no folders of it any more
   *
   * @param path - the listed folder
   * @param record - its new list; a failed list forgets nothing
   * @example
   * Input: "src" was open, and the new top list has no "src"
   * Output: "src" and everything below it is forgotten
   */
  #prune(path: string, record: FolderRecord): void {
    if (record.entries === null) {
      return;
    }
    const folderNames = new Set(
      record.entries
        .filter((entry) => entry.kind === "folder")
        .map((entry) => entry.name),
    );
    const prefix = path === "" ? "" : `${path}/`;
    for (const known of [...this.#openPaths, ...this.#records.keys()]) {
      if (known !== path && known.startsWith(prefix)) {
        const [name = ""] = known.slice(prefix.length).split("/");
        if (!folderNames.has(name)) {
          this.#openPaths.delete(known);
          this.#records.delete(known);
        }
      }
    }
  }

  /**
   * - Lays the rows out again, and keeps the keyboard at its place when its row is gone
   *
   * @param errorText - the failure to announce; the last one stays when left out
   * @example
   * Input: the focused third row was deleted outside
   * Output: the row that is third now has the focus path
   */
  #publish(errorText: string = this.#snapshot.errorText): void {
    const naming = this.#checkNaming();
    const rows = buildRows(
      this.#records,
      this.#openPaths,
      naming?.type === "new" ? naming : null,
    );
    let { focusPath } = this.#snapshot;
    if (focusPath !== null && !rows.some((row) => row.path === focusPath)) {
      const oldIndex = this.#snapshot.rows.findIndex(
        (row) => row.path === focusPath,
      );
      // A list in flight empties nothing, so an empty tree keeps the path
      focusPath =
        rows[Math.min(oldIndex, rows.length - 1)]?.path ??
        (rows.length === 0 ? focusPath : (rows[0]?.path ?? null));
    }
    this.#change({ rows, focusPath, errorText, naming });
  }

  /**
   * - Gives the field as the folders now stand: gone with its folder or entry,
   *   and with the sentence that fits its name
   *
   * @returns the field, or null
   * @example
   * Input: #checkNaming() after the renamed file was deleted outside
   * Output: null
   */
  #checkNaming(): TreeNaming | null {
    const { naming } = this.#snapshot;
    if (naming === null) {
      return null;
    }
    const isRename = naming.type === "rename";
    const folder = isRename ? parentPath(naming.path) : naming.folderPath;
    const record = this.#records.get(folder);
    const entries = record?.entries ?? null;
    const ownName = isRename
      ? naming.path.slice(naming.path.lastIndexOf("/") + 1)
      : null;
    const isGone =
      record === undefined ||
      (ownName !== null &&
        entries !== null &&
        !entries.some((entry) => entry.name === ownName));
    const errorText =
      explainName(naming.text, entries ?? [], ownName) || this.#nameFailure;
    return isGone ? null : { ...naming, errorText };
  }

  /**
   * - Makes a new snapshot and tells the listeners
   *
   * @param part - the fields that change
   * @example
   * Input: #change({ selectedPath: "a.md" })
   * Output: getSnapshot() holds it
   */
  #change(part: Partial<TreeSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...part };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
