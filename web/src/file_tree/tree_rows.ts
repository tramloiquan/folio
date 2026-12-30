//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Entry, EntryKind } from "../bridge_client";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The still rows that hold the place of a folder that is slow to list. */
const PLACEHOLDER_COUNT = 4;

/** Names sort without regard to case, and their numbers by value. */
const NAME_ORDER = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the tree knows about one folder that is open and on the screen. */
export interface FolderRecord {
  entries: readonly Entry[] | null;
  errorText: string | null;
  skippedCount: number;
  isCut: boolean;
  isSlow: boolean;
  isAgain: boolean;
  pending: Promise<void> | null;
}

/** One row of the tree: an entry, or a sentence about a folder. */
export type TreeRow =
  | {
      readonly type: "entry";
      readonly path: string;
      readonly name: string;
      readonly kind: EntryKind;
      readonly isLink: boolean;
      readonly isOpen: boolean;
      readonly level: number;
      readonly position: number;
      readonly setSize: number;
    }
  | {
      readonly type: "note";
      readonly path: string;
      readonly folderPath: string;
      readonly text: string;
      readonly isError: boolean;
      readonly level: number;
      /** A still bar under **Loading**, which holds the place of an entry. */
      readonly isPlaceholder?: boolean;
    }
  | {
      readonly type: "draft";
      readonly path: string;
      readonly folderPath: string;
      readonly kind: "file" | "folder";
      readonly level: number;
    };

/** The entry that is about to be made, which has a row of its own. */
export interface DraftEntry {
  readonly folderPath: string;
  readonly kind: "file" | "folder";
}

/** What the rows are laid out from. */
interface RowSource {
  readonly records: ReadonlyMap<string, FolderRecord>;
  readonly openPaths: ReadonlySet<string>;
  readonly draft: DraftEntry | null;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the path of a name inside a folder
 *
 * @param folderPath - the folder, empty for the top
 * @param name - a name in it
 * @returns the path with `/` between its names
 * @example
 * Input: joinPath("docs", "a.md")
 * Output: "docs/a.md"
 */
export function joinPath(folderPath: string, name: string): string {
  return folderPath === "" ? name : `${folderPath}/${name}`;
}

/**
 * - Gives the folder that holds a path
 *
 * @param path - a path inside the open folder
 * @returns the path of its folder, empty for the top
 * @example
 * Input: parentPath("docs/a.md")
 * Output: "docs"
 */
export function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

//////////////////////////////////////////////////////////////////////
// SORT ENTRIES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts folders first, then the rest, each in the order of their names
 *
 * @param entries - the entries as the core lists them
 * @returns a new sorted list
 * @example
 * Input: [file "b", folder "src", file "a10", file "a2"]
 * Output: [src, a2, a10, b]
 */
export function sortEntries(entries: readonly Entry[]): Entry[] {
  return [...entries].sort(
    (left, right) =>
      Number(right.kind === "folder") - Number(left.kind === "folder") ||
      NAME_ORDER.compare(left.name, right.name),
  );
}

//////////////////////////////////////////////////////////////////////
// BUILD ROWS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the sentences about a folder: loading, failed, empty, left out, or cut
 * - Loading stands over four still placeholder rows, which hold the place of
 *   the entries to come
 * - A path of a note holds a zero byte, which no name holds
 *
 * @param folderPath - the folder
 * @param record - what is known about it
 * @param level - the level of its entries
 * @returns the note rows, often none
 * @example
 * Input: a record with skippedCount 2 at level 1
 * Output: one row "Cannot show 2 names"
 */
function brNotes(
  folderPath: string,
  record: FolderRecord,
  level: number,
): TreeRow[] {
  const texts: string[] = [];
  if (record.errorText !== null) {
    texts.push(record.errorText);
  } else if (record.entries === null) {
    if (record.isSlow) {
      texts.push("Loading");
    }
  } else {
    if (record.entries.length === 0 && record.skippedCount === 0) {
      texts.push("This folder is empty");
    }
    if (record.skippedCount > 0) {
      texts.push(
        record.skippedCount === 1
          ? "Cannot show 1 name"
          : `Cannot show ${String(record.skippedCount)} names`,
      );
    }
    if (record.isCut) {
      texts.push(
        `Showing the first ${record.entries.length.toLocaleString("en-US")} only`,
      );
    }
  }
  const notes: TreeRow[] = texts.map((text, index) => ({
    type: "note",
    path: `${folderPath}\0${String(index)}`,
    folderPath,
    text,
    isError: record.errorText !== null,
    level,
  }));
  if (record.errorText === null && record.entries === null && record.isSlow) {
    for (let index = 0; index < PLACEHOLDER_COUNT; index += 1) {
      notes.push({
        type: "note",
        path: `${folderPath}\0wait${String(index)}`,
        folderPath,
        text: "",
        isError: false,
        level,
        isPlaceholder: true,
      });
    }
  }
  return notes;
}

/**
 * - Adds the rows of one folder, and of each open folder inside it
 * - The row of a new entry comes first in its folder, also while the folder is being listed
 *
 * @param rows - the list that grows
 * @param tree - the listed folders, the open ones, and the new entry
 * @param folderPath - the folder to add
 * @param level - the level of its entries, 1 at the top
 * @example
 * Input: the top folder with "src" open
 * Output: src, then the entries of src at level 2, then the rest
 */
function brAddFolder(
  rows: TreeRow[],
  tree: RowSource,
  folderPath: string,
  level: number,
): void {
  const { records, openPaths, draft } = tree;
  if (draft?.folderPath === folderPath) {
    // A path with a zero byte is the name of no entry
    rows.push({
      type: "draft",
      path: `${folderPath}\0new`,
      folderPath,
      kind: draft.kind,
      level,
    });
  }
  const record = records.get(folderPath);
  if (record === undefined) {
    return;
  }
  const entries = record.errorText === null ? (record.entries ?? []) : [];
  for (const [index, entry] of entries.entries()) {
    const path = joinPath(folderPath, entry.name);
    const isOpen = entry.kind === "folder" && openPaths.has(path);
    rows.push({
      type: "entry",
      path,
      name: entry.name,
      kind: entry.kind,
      isLink: entry.is_link,
      isOpen,
      level,
      position: index + 1,
      setSize: entries.length,
    });
    if (isOpen) {
      brAddFolder(rows, tree, path, level + 1);
    }
  }
  // One push per note, since a folder has at most a few
  rows.push(...brNotes(folderPath, record, level));
}

/**
 * - Lays out the whole tree from the top folder down
 *
 * @param records - the listed folders, by path
 * @param openPaths - the folders the operator opened
 * @param draft - the entry that is about to be made, or null
 * @returns the rows in the order of the screen
 * @example
 * Input: a top folder with one file "a.md"
 * Output: one entry row at level 1
 */
export function buildRows(
  records: ReadonlyMap<string, FolderRecord>,
  openPaths: ReadonlySet<string>,
  draft: DraftEntry | null = null,
): TreeRow[] {
  const rows: TreeRow[] = [];
  brAddFolder(rows, { records, openPaths, draft }, "", 1);
  return rows;
}
