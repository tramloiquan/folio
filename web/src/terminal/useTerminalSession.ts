//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { TerminalSession, TerminalSnapshot } from "./terminal_session";

//////////////////////////////////////////////////////////////////////
// USE TERMINAL SESSION HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the snapshot of a session, and draws it again when it changes
 *
 * @param session - the session
 * @returns the snapshot
 * @example
 * Input: useTerminalSession(session) after the shell started on web-01
 * Output: { status: "running", title: "Terminal: web-01", ... }
 */
export function useTerminalSession(session: TerminalSession): TerminalSnapshot {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
