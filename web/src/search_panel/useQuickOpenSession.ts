//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { QuickOpenSession, QuickOpenSnapshot } from "./quick_open_session";

//////////////////////////////////////////////////////////////////////
// USE QUICK OPEN SESSION HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the snapshot of quick open, and draws it again when it changes
 *
 * @param session - quick open
 * @returns the snapshot
 * @example
 * Input: useQuickOpenSession(session) after the text "tre" found two files
 * Output: { text: "tre", rowList: [two rows], ... }
 */
export function useQuickOpenSession(
  session: QuickOpenSession,
): QuickOpenSnapshot {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
