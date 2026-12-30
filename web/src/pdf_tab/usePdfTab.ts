//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { PdfSnapshot, PdfTab } from "./pdf_tab";

//////////////////////////////////////////////////////////////////////
// USE PDF TAB HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the load, the place in the file, the find bar, and the
 *   notice of a tab, and draws it again when one changes
 *
 * @param tab - the tab
 * @returns the snapshot of the tab
 * @example
 * Input: usePdfTab(tab) after the frame reports page 3
 * Output: { load: { status: "ready" }, pageNumber: 3, ... }
 */
export function usePdfTab(tab: PdfTab): PdfSnapshot {
  return useSyncExternalStore(tab.subscribe, tab.getSnapshot);
}
