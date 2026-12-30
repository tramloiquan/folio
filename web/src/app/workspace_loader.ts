//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { createLaterPart } from "./later_part";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The screen of an open folder. */
export const LaterWorkspaceScreen = createLaterPart(() =>
  loadWorkspace().then((module) => module.WorkspaceScreen),
);

/** The question about unsaved files, which a broken screen still asks. */
export const LaterLeaveQuestion = createLaterPart(() =>
  loadWorkspace().then((module) => module.LeaveQuestion),
);

let workspaceModule: Promise<typeof import("../workspace")> | null = null;

//////////////////////////////////////////////////////////////////////
// LOAD WORKSPACE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Loads the workspace module once, so the editor and the Markdown parser
 *   stay out of the chunk that draws Start
 * - Called when a folder opens, and once Start stands on the screen, so the
 *   module is there before the operator has chosen a folder
 * - A failed load is tried again on the next call
 *
 * @returns the public interface of `web/workspace`
 * @throws Error when the chunk cannot be loaded
 * @example
 * Input: loadWorkspace() twice
 * Output: one request for the chunk, and its module both times
 */
export function loadWorkspace(): Promise<typeof import("../workspace")> {
  workspaceModule ??= import("../workspace").catch((error: unknown) => {
    workspaceModule = null;
    throw error;
  });
  return workspaceModule;
}
