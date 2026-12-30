//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { NotebookTab } from "./notebook_tab";
import type { NotebookSnapshot } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// USE NOTEBOOK TAB HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the cells, the chosen one, and the view of a tab, and
 *   draws it again when one changes
 *
 * @param tab - the tab
 * @returns the snapshot of the tab
 * @example
 * Input: useNotebookTab(tab) after tab.chooseCell("a1", "edit")
 * Output: { viewKind: "cells", chosenKey: "a1", mode: "edit", ... }
 */
export function useNotebookTab(tab: NotebookTab): NotebookSnapshot {
  return useSyncExternalStore(tab.subscribe, tab.getSnapshot);
}
