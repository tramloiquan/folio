//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Control and direction characters, which would hide what a name says. */
const HIDDEN_MARK =
  // eslint-disable-next-line no-control-regex -- the control characters are what it finds
  /([\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff])/;

//////////////////////////////////////////////////////////////////////
// SPLIT HIDDEN MARKS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Cuts a name or a path at each character that hides what it says, so a
 *   screen can draw that character as its code
 *
 * @param text - the name or path
 * @returns the parts in order; those at odd places are the codes
 * @example
 * Input: splitHiddenMarks("a\u202Etxt.sh")
 * Output: ["a", "⟨U+202E⟩", "txt.sh"]
 */
export function splitHiddenMarks(text: string): string[] {
  // The pattern captures, so the odd parts are the hidden characters
  return text
    .split(HIDDEN_MARK)
    .map((part, index) =>
      index % 2 === 0
        ? part
        : `⟨U+${part.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`,
    );
}
