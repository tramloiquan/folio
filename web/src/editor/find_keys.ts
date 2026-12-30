//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a key of Find asks for. */
export type FindKey = "next" | "previous" | "match_case" | "regex";

//////////////////////////////////////////////////////////////////////
// READ FIND KEY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells what a key press asks of Find, for a bar over a place that is no
 *   editor of a file, such as the cells of a notebook
 * - Reads a letter with `Option` by the place of its key, since macOS types a
 *   sign with it
 *
 * @param event - the key press
 * @param isMac - whether the keys are those of macOS
 * @returns what it asks for, or null
 * @example
 * Input: readFindKey(the press of Shift+F3, true)
 * Output: "previous"
 */
export function readFindKey(
  event: KeyboardEvent,
  isMac: boolean,
): FindKey | null {
  const { key, code, altKey, ctrlKey, metaKey, shiftKey } = event;
  const isMod = isMac ? metaKey && !ctrlKey : ctrlKey && !metaKey;
  const isPlain = !altKey && !ctrlKey && !metaKey;
  const isSwitch =
    altKey && !shiftKey && (isMac ? isMod : !ctrlKey && !metaKey);
  let asked: FindKey | null = null;
  if (
    (key === "F3" && isPlain) ||
    (key.toLowerCase() === "g" && isMod && !altKey)
  ) {
    asked = shiftKey ? "previous" : "next";
  } else if (isSwitch && code === "KeyC") {
    asked = "match_case";
  } else if (isSwitch && code === "KeyR") {
    asked = "regex";
  }
  return asked;
}
