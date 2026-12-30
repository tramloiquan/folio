//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { FolderTree, TreeSnapshot } from "./folder_tree";

//////////////////////////////////////////////////////////////////////
// USE FOLDER TREE HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the snapshot of a tree, and draws it again when it changes
 *
 * @param tree - the tree
 * @returns the snapshot
 * @example
 * Input: useFolderTree(tree) after await tree.load()
 * Output: { rows: [...], selectedPath: null, ... }
 */
export function useFolderTree(tree: FolderTree): TreeSnapshot {
  return useSyncExternalStore(tree.subscribe, tree.getSnapshot);
}
