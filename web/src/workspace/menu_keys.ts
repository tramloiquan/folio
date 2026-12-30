//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { MenuCommand } from "../bridge_client";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The commands whose Ctrl key the Ubuntu menu takes from a shell, with the letter of that key. */
export const SHELL_KEY_LETTERS: Readonly<Partial<Record<MenuCommand, string>>> =
  {
    toggle_sidebar: "b",
    go_to_file: "p",
    close_tab: "w",
  };

//////////////////////////////////////////////////////////////////////
// RUN IN FIELD FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Undoes or redoes in the text field that has the focus, such as the one of a find bar
 *
 * @param command - what to do
 * @returns whether a text field has the focus
 * @example
 * Input: runInField("undo") with the focus in the editor
 * Output: false, and nothing changes
 */
export function runInField(command: "undo" | "redo"): boolean {
  const active =
    typeof document === "undefined" ? null : document.activeElement;
  const isField =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  if (isField) {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to reach the undo history of a field
    document.execCommand(command);
  }
  return isField;
}
