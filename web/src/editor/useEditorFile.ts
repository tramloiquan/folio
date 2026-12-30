//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useSyncExternalStore } from "react";

import type { EditorFile } from "./editor_file";
import type { EditorSnapshot } from "./editor_types";

//////////////////////////////////////////////////////////////////////
// USE EDITOR FILE HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a component the save state and the find bar of a file, and draws it again when one changes
 *
 * @param file - the open file
 * @returns the snapshot of the file
 * @example
 * Input: useEditorFile(file) after a key
 * Output: { saveState: { status: "waiting" }, isReadOnly: false, isTabLeaving: false, find }
 */
export function useEditorFile(file: EditorFile): EditorSnapshot {
  return useSyncExternalStore(file.subscribe, file.getSnapshot);
}
