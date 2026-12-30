//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CallError, Entry } from "../bridge_client";
import { splitHiddenMarks } from "../controls";
import type { TreeRemoval } from "./folder_tree";

//////////////////////////////////////////////////////////////////////
// EXPLAIN NAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says why a name cannot be used among the listed entries of a folder
 * - An empty name has no message, since the operator has not typed it yet
 *
 * @param name - the typed name
 * @param entries - the entries of the folder
 * @param ownName - the name of the entry that is renamed, or null for a new one
 * @returns the sentence, or an empty text when the name can be used
 * @example
 * Input: explainName("src", [the folder "src"], null)
 * Output: "A folder with this name exists"
 */
export function explainName(
  name: string,
  entries: readonly Entry[],
  ownName: string | null,
): string {
  const taken = entries.find((entry) => entry.name === name);
  let text = "";
  if (name.includes("/")) {
    text = "A name cannot hold /";
  } else if (name === "." || name === "..") {
    text = "This name is not allowed";
  } else if (taken !== undefined && name !== ownName) {
    const noun = taken.kind === "folder" ? "folder" : "file";
    text = `A ${noun} with this name exists`;
  }
  return text;
}

//////////////////////////////////////////////////////////////////////
// EXPLAIN FAILURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says what a named error of the core means for a file action
 *
 * @param failure - the named error
 * @returns the sentence, without its name of the entry
 * @example
 * Input: { kind: "no_permission" }
 * Output: "No permission to change this"
 */
export function explainFailure(failure: CallError): string {
  const textMap: Partial<Record<CallError["kind"], string>> = {
    already_exists: "A file or folder with this name exists",
    into_itself: "A folder cannot move into itself",
    bad_path: "This name is not allowed",
    not_found: "No longer there",
    no_permission: "No permission to change this",
    outside_folder: "Leads outside the folder",
    server_refused: "The server refused",
    connection_lost: "The connection is lost",
    not_connected: "The connection is lost",
  };
  let text = textMap[failure.kind] ?? "That did not work";
  if (failure.kind === "trash_failed") {
    text = `The trash refused it: ${failure.reason}`;
  } else if (failure.kind === "failed") {
    text = failure.reason;
  }
  return text;
}

//////////////////////////////////////////////////////////////////////
// REMOVAL WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the last name of a path, with each hidden character as its code
 *
 * @param path - a path inside the open folder
 * @returns the name, as a screen may show it
 * @example
 * Input: shownName("docs/a\u202Etxt.sh")
 * Output: "a⟨U+202E⟩txt.sh"
 */
export function shownName(path: string): string {
  return splitHiddenMarks(path.slice(path.lastIndexOf("/") + 1)).join("");
}

/**
 * - Gives the title and message of the delete question
 * - The title names the thing and its size, and the message says whether it can come back
 *
 * @param removal - what the delete would take
 * @returns the two texts
 * @example
 * Input: the local folder "drafts" with 14 items
 * Output: "Delete the folder drafts and the 14 items in it?" and "They go to the trash."
 */
export function removalWords(removal: TreeRemoval): {
  readonly title: string;
  readonly message: string;
} {
  const { kind, isLink, itemCount, isCut, isForGood } = removal;
  const name = shownName(removal.path);
  const count = itemCount.toLocaleString("en-US");
  const items = itemCount === 1 && !isCut ? "item" : "items";
  let title = `Delete the file ${name}?`;
  let isMany = false;
  if (isLink) {
    title = `Delete the link ${name}?`;
  } else if (kind === "folder" && itemCount === 0 && !isCut) {
    title = `Delete the empty folder ${name}?`;
  } else if (kind === "folder") {
    const more = isCut ? "more than " : "";
    title = `Delete the folder ${name} and the ${more}${count} ${items} in it?`;
    isMany = true;
  }
  const fate = isForGood
    ? `${isMany ? "They are" : "It is"} gone for good: a server has no trash.`
    : `${isMany ? "They go" : "It goes"} to the trash.`;
  const message = isLink ? `What the link points to stays. ${fate}` : fate;
  return { title, message };
}
