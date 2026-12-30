//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { MarkdownSnapshot, MarkdownTab } from "./markdown_tab";

//////////////////////////////////////////////////////////////////////
// USE MARKDOWN TAB HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the mode, the find bar, and the notice of a tab, and
 *   draws it again when one changes
 *
 * @param tab - the tab
 * @returns the snapshot of the tab
 * @example
 * Input: useMarkdownTab(tab) after tab.setMode("source")
 * Output: { mode: "source", find, notice: null }
 */
export function useMarkdownTab(tab: MarkdownTab): MarkdownSnapshot {
  return useSyncExternalStore(tab.subscribe, tab.getSnapshot);
}
