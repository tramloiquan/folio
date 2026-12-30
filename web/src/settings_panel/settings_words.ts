//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreError, MAX_FONT_SIZE, MIN_FONT_SIZE } from "../bridge_client";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Shown while the core reads the fonts, which takes up to a second. */
export const LOADING_FONTS_SENTENCE = "Reading the fonts of this computer…";

/** Shown when the fonts cannot be read. */
export const FONT_LIST_FAILURE =
  "Folio could not read the fonts of this computer.";

/** Shown under the size field for a text that is no size. */
export const SIZE_RANGE_SENTENCE = `Type ${String(MIN_FONT_SIZE)} to ${String(MAX_FONT_SIZE)}.`;

//////////////////////////////////////////////////////////////////////
// READ FONT SIZE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads a typed text as a font size
 *
 * @param text - what stands in the field
 * @returns the size in px, or `null` when the text is no whole number within
 *   the limits
 * @example
 * Input: readFontSize("16"), then readFontSize("1")
 * Output: 16, then null
 */
export function readFontSize(text: string): number | null {
  const size = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  return size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE ? size : null;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE SAVE FAILURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes what a failed change means for the operator, with the reason
 *
 * @param error - what was thrown
 * @returns the sentence
 * @example
 * Input: describeSaveFailure(new CoreError({ kind: "failed", reason: "disk full" }))
 * Output: "Folio could not save this setting: disk full."
 */
export function describeSaveFailure(error: unknown): string {
  let reason = error instanceof Error ? error.message : String(error);
  if (error instanceof CoreError) {
    const { failure } = error;
    if (failure.kind === "failed") {
      reason = failure.reason;
    } else if (failure.kind === "bad_settings") {
      reason = failure.message;
    } else {
      reason = failure.kind.replaceAll("_", " ");
    }
  }
  return `Folio could not save this setting: ${reason}.`;
}
