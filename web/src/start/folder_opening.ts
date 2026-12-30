//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CallError } from "../bridge_client";
import { splitHiddenMarks } from "../controls";

//////////////////////////////////////////////////////////////////////
// FOLDER NAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the last name of a folder path
 *
 * @param path - the full path of a folder
 * @returns the name, or the path itself when it holds none, as for `/`
 * @example
 * Input: folderName("/home/an/notes")
 * Output: "notes"
 */
export function folderName(path: string): string {
  return path.split("/").findLast((name) => name !== "") ?? path;
}

//////////////////////////////////////////////////////////////////////
// OPENING FAILURE TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says why a folder did not open
 *
 * @param path - the folder of the recent list, or `null` for a choice of the folder dialog
 * @param failure - the named error of the core, or `null` for any other failure
 * @returns one sentence, with hidden characters of the path shown as codes
 * @example
 * Input: openingFailureText("/home/an/old", { kind: "not_found" })
 * Output: "/home/an/old is no longer there."
 */
export function openingFailureText(
  path: string | null,
  failure: CallError | null,
): string {
  const subject =
    path === null ? "That folder" : splitHiddenMarks(path).join("");
  const textMap: Partial<Record<CallError["kind"], string>> = {
    not_found: `${subject} is no longer there.`,
    no_permission: `This account cannot open ${path === null ? "that folder" : subject}.`,
    not_a_folder: `${subject} is not a folder.`,
    not_a_recent_folder: `${subject} is no longer in the recent folders.`,
  };
  return (
    (failure === null ? undefined : textMap[failure.kind]) ??
    `Folio could not open ${path === null ? "that folder" : subject}.`
  );
}
