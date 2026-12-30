//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { SearchSession, SearchSnapshot } from "./search_session";

//////////////////////////////////////////////////////////////////////
// USE SEARCH SESSION HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the snapshot of a search, and draws it again when it changes
 *
 * @param session - the search
 * @returns the snapshot
 * @example
 * Input: useSearchSession(session) after the pattern "todo" found 3 lines
 * Output: { pattern: "todo", status: "done", totals: { matchCount: 3, ... }, ... }
 */
export function useSearchSession(session: SearchSession): SearchSnapshot {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
