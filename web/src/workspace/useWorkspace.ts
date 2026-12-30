//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { Workspace } from "./workspace";
import type { WorkspaceSnapshot } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// USE WORKSPACE HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the snapshot of a workspace, and draws it again when it changes
 *
 * @param workspace - the workspace
 * @returns the tabs, the panels, the question, and the news
 * @example
 * Input: useWorkspace(workspace) after workspace.openFile("a.md")
 * Output: a snapshot with one tab
 */
export function useWorkspace(workspace: Workspace): WorkspaceSnapshot {
  return useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
}
