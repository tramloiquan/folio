//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { MenuItem } from "../controls";
import { parentPath, type TreeRow } from "./tree_rows";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Where the menu was opened: a row, or the empty space of the tree. */
export interface MenuPlace {
  readonly rows: readonly TreeRow[];
  readonly row: TreeRow | null;
  readonly canPaste: (folderPath: string) => boolean;
}

//////////////////////////////////////////////////////////////////////
// TREE MENU ITEMS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the path that Copy Path of a row puts on the clipboard
 *
 * @param row - the row, or null for the empty space
 * @returns the path of an entry, and the folder of any other row, where "" is
 *   the open folder
 * @example
 * Input: the row of the file "src/a.ts"
 * Output: "src/a.ts"
 */
export function pathOfRow(row: TreeRow | null): string {
  return row?.type === "entry" ? row.path : folderOfRow(row);
}

/**
 * - Gives the folder that a new or pasted entry of a row goes into
 *
 * @param row - the row, or null for the empty space
 * @returns a folder row itself, the folder that holds any other row, or the top
 * @example
 * Input: the row of the file "src/a.ts"
 * Output: "src"
 */
export function folderOfRow(row: TreeRow | null): string {
  let folderPath = "";
  if (row !== null && row.type !== "entry") {
    folderPath = row.folderPath;
  } else if (row !== null) {
    folderPath = row.kind === "folder" ? row.path : parentPath(row.path);
  }
  return folderPath;
}

/**
 * - Adds the items of the top level, when the top holds folders only and the menu is of one
 * - Without them the keyboard could not reach the top, since every row there stands for a folder
 *
 * @param place - where the menu was opened
 * @returns the items, often none
 * @example
 * Input: the menu of the folder "src" in a top that holds folders only
 * Output: New File at Top Level, New Folder at Top Level, Paste at Top Level
 */
function tmiTopItems(place: MenuPlace): MenuItem[] {
  const { rows, row, canPaste } = place;
  const isTopFolder =
    row?.type === "entry" && row.kind === "folder" && row.level === 1;
  const hasTopFile = rows.some(
    (other) =>
      other.type === "entry" && other.level === 1 && other.kind !== "folder",
  );
  return isTopFolder && !hasTopFile
    ? [
        { id: "new_file_top", label: "New File at Top Level" },
        { id: "new_folder_top", label: "New Folder at Top Level" },
        {
          id: "paste_top",
          label: "Paste at Top Level",
          isDisabled: !canPaste(""),
        },
      ]
    : [];
}

/**
 * - Lists the items of the menu; Rename, Cut, and Delete only for an entry
 * - Copy Path ends every menu, under a line: of the entry, or of the open
 *   folder on the empty space
 *
 * @param place - where the menu was opened
 * @returns the items in their order
 * @example
 * Input: the empty space of the tree, with nothing cut
 * Output: New File, New Folder, a disabled Paste, and Copy Path
 */
export function treeMenuItems(place: MenuPlace): MenuItem[] {
  const { row, canPaste } = place;
  const isEntry = row?.type === "entry";
  const paste: MenuItem = {
    id: "paste",
    label: "Paste",
    isDisabled: !canPaste(folderOfRow(row)),
  };
  const itemList: MenuItem[] = [
    { id: "new_file", label: "New File" },
    { id: "new_folder", label: "New Folder" },
    ...(isEntry
      ? [
          { id: "rename", label: "Rename" },
          { id: "cut", label: "Cut" },
        ]
      : []),
    paste,
    ...(isEntry ? [{ id: "delete", label: "Delete", isDanger: true }] : []),
  ];
  return [
    ...itemList,
    ...tmiTopItems(place),
    { id: "copy_path", label: "Copy Path", isSeparated: true },
  ];
}
