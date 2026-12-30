//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { parentPath } from "./tree_rows";
import type { TreeRow } from "./tree_rows";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a key asks the tree to do. */
export type TreeAction =
  | { readonly type: "focus"; readonly index: number }
  | { readonly type: "toggle"; readonly path: string }
  | { readonly type: "open"; readonly path: string }
  | { readonly type: "reload" };

/** What a key asks to change. */
export type TreeCommand = "rename" | "delete" | "cut" | "paste" | "menu";

/** The part of a key press that counts for a command. */
export interface KeyPress {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

//////////////////////////////////////////////////////////////////////
// TREE KEY ACTION FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Right opens a closed folder, or steps into an open one
 * - Left closes an open folder, or steps out to the folder that holds the row
 *
 * @param rows - the rows of the tree
 * @param index - the focused row
 * @param isRight - true for the right arrow
 * @returns the action, or null when there is nothing to do
 * @example
 * Input: left on "src/a.ts"
 * Output: focus of the row "src"
 */
function tkaSideways(
  rows: readonly TreeRow[],
  index: number,
  isRight: boolean,
): TreeAction | null {
  const row = rows[index];
  if (row === undefined) {
    return null;
  }
  let action: TreeAction | null = null;
  const isFolder = row.type === "entry" && row.kind === "folder";
  if (isRight && isFolder) {
    if (!row.isOpen) {
      action = { type: "toggle", path: row.path };
    } else if ((rows[index + 1]?.level ?? 0) > row.level) {
      action = { type: "focus", index: index + 1 };
    }
  } else if (!isRight) {
    if (isFolder && row.isOpen) {
      action = { type: "toggle", path: row.path };
    } else {
      const holder =
        row.type === "entry" ? parentPath(row.path) : row.folderPath;
      const found = rows.findIndex((other) => other.path === holder);
      action = found === -1 ? null : { type: "focus", index: found };
    }
  }
  return action;
}

/**
 * - Says what a key does on the focused row, by the tree pattern of WAI-ARIA
 *
 * @param rows - the rows of the tree
 * @param index - the focused row
 * @param key - the key of the press
 * @param pageSize - the rows that fit the view
 * @returns the action, or null when the tree does not use the key
 * @example
 * Input: "ArrowDown" on row 0 of 3
 * Output: { type: "focus", index: 1 }
 */
export function treeKeyAction(
  rows: readonly TreeRow[],
  index: number,
  key: string,
  pageSize: number,
): TreeAction | null {
  const row = rows[index];
  const stepMap: Partial<Record<string, number>> = {
    ArrowDown: index + 1,
    ArrowUp: index - 1,
    PageDown: index + pageSize,
    PageUp: index - pageSize,
    Home: 0,
    End: rows.length - 1,
  };
  const target = stepMap[key];
  let action: TreeAction | null = null;
  if (row === undefined) {
    action = null;
  } else if (target !== undefined) {
    let focused = Math.max(0, Math.min(target, rows.length - 1));
    // A still placeholder row takes no focus, so the Loading row above it does
    while (focused > 0) {
      const shown = rows[focused];
      if (shown?.type !== "note" || shown.isPlaceholder !== true) {
        break;
      }
      focused -= 1;
    }
    action = { type: "focus", index: focused };
  } else if (key === "ArrowRight" || key === "ArrowLeft") {
    action = tkaSideways(rows, index, key === "ArrowRight");
  } else if (key === "Enter" || key === " ") {
    if (row.type === "note") {
      action = row.isError ? { type: "reload" } : null;
    } else {
      action = {
        type: row.kind === "folder" ? "toggle" : "open",
        path: row.path,
      };
    }
  }
  return action;
}

//////////////////////////////////////////////////////////////////////
// FIND BY PREFIX FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the next entry whose name starts with the typed letters, around the end
 * - One letter starts after the focused row, so pressing it again moves on
 *
 * @param rows - the rows of the tree
 * @param index - the focused row
 * @param prefix - the typed letters
 * @returns the found index, or -1
 * @example
 * Input: rows [apple, banana, avocado], index 0, "a"
 * Output: 2
 */
export function findByPrefix(
  rows: readonly TreeRow[],
  index: number,
  prefix: string,
): number {
  const wanted = prefix.toLowerCase();
  const start = index + (prefix.length === 1 ? 1 : 0);
  let found = -1;
  for (let step = 0; step < rows.length && found === -1; step += 1) {
    const at = (start + step) % rows.length;
    const row = rows[at];
    if (row?.type === "entry" && row.name.toLowerCase().startsWith(wanted)) {
      found = at;
    }
  }
  return found;
}

//////////////////////////////////////////////////////////////////////
// TREE KEY COMMAND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says which file action a key press means
 * - `Cmd` on macOS and `Ctrl` on Ubuntu both count, since neither has another use here
 *
 * @param press - the key press
 * @returns the command, or null when the press means none
 * @example
 * Input: treeKeyCommand({ key: "F10", shiftKey: true, metaKey: false, ctrlKey: false, altKey: false })
 * Output: "menu"
 */
export function treeKeyCommand(press: KeyPress): TreeCommand | null {
  const { key, metaKey, ctrlKey, altKey, shiftKey } = press;
  const isCommand = (metaKey || ctrlKey) && !altKey && !shiftKey;
  const isPlain = !metaKey && !ctrlKey && !altKey;
  let command: TreeCommand | null = null;
  if (isCommand && key.toLowerCase() === "x") {
    command = "cut";
  } else if (isCommand && key.toLowerCase() === "v") {
    command = "paste";
  } else if (isCommand && key === "Backspace") {
    command = "delete";
  } else if (
    isPlain &&
    (key === "ContextMenu" || (key === "F10" && shiftKey))
  ) {
    command = "menu";
  } else if (isPlain && !shiftKey && key === "F2") {
    command = "rename";
  } else if (isPlain && !shiftKey && key === "Delete") {
    command = "delete";
  }
  return command;
}
