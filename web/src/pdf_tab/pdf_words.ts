//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreError } from "../bridge_client";
import { splitHiddenMarks } from "../controls";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The sentence for a PDF that a password locks. */
export const LOCKED_SENTENCE =
  "This PDF is locked with a password, so Folio cannot show it.";

/** The sentence for a file that holds no readable PDF. */
export const DAMAGED_SENTENCE =
  "Folio cannot read this file. It may be damaged.";

/** The sentence of the find bar for a scan that has no text. */
export const NO_TEXT_SENTENCE = "This PDF has no text to find";

/** The sentence for a file over the limit of the core. */
export const TOO_LARGE_SENTENCE =
  "This PDF is larger than 256 MiB, which Folio cannot show.";

/** The size of a unit, as Finder counts it. */
const UNIT_BYTES = 1_000;

/** The units, from the smallest. */
const UNIT_LIST = ["bytes", "KB", "MB", "GB"] as const;

/** A page number is digits only, and at most this many. */
const PAGE_DIGIT_PATTERN = /^\d{1,6}$/;

//////////////////////////////////////////////////////////////////////
// SHOW HIDDEN MARKS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes each control or direction character of a text as its code
 *
 * @param text - a text that a server or a file wrote
 * @returns the text, safe to read
 * @example
 * Input: showHiddenMarks("a\u202Etxt")
 * Output: "a⟨U+202E⟩txt"
 */
export function showHiddenMarks(text: string): string {
  return splitHiddenMarks(text).join("");
}

//////////////////////////////////////////////////////////////////////
// READ PAGE NUMBER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the text of the page field as a page number
 *
 * @param text - what the operator typed
 * @param pageCount - the pages of the file
 * @returns the page, or null when the text is no page of this file
 * @example
 * Input: readPageNumber(" 12 ", 24)
 * Output: 12
 */
export function readPageNumber(text: string, pageCount: number): number | null {
  const trimmed = text.trim();
  const page = PAGE_DIGIT_PATTERN.test(trimmed) ? Number(trimmed) : 0;
  return page >= 1 && page <= pageCount ? page : null;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE BYTE COUNT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes a size in decimal units, with one digit after the point
 *
 * @param byteCount - the size in bytes
 * @returns the words
 * @example
 * Input: describeByteCount(12_345_678)
 * Output: "12.3 MB"
 */
export function describeByteCount(byteCount: number): string {
  let value = Math.max(0, byteCount);
  let unit = 0;
  while (value >= UNIT_BYTES && unit < UNIT_LIST.length - 1) {
    value /= UNIT_BYTES;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : 1;
  const text = value.toLocaleString("en", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  const name = unit === 0 && value === 1 ? "byte" : UNIT_LIST[unit];
  return `${text} ${name ?? "bytes"}`;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE PROGRESS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes how far a load has come, in the size of the whole file
 *
 * @param readByteCount - the bytes read so far
 * @param byteCount - the size of the file
 * @returns the words
 * @example
 * Input: describeProgress(12_345_678, 40_100_000)
 * Output: "12.3 MB of 40.1 MB"
 */
export function describeProgress(
  readByteCount: number,
  byteCount: number,
): string {
  return `${describeByteCount(readByteCount)} of ${describeByteCount(byteCount)}`;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE FAILURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes why a call failed, as the end of a sentence
 * - Draws a control or direction character of the reason as its code, since a
 *   server or a file can write the reason
 *
 * @param error - what was thrown
 * @returns the words
 * @example
 * Input: describeReason(new CoreError({ kind: "not_found" }))
 * Output: "not found"
 */
export function describeReason(error: unknown): string {
  let reason = error instanceof Error ? error.message : String(error);
  if (error instanceof CoreError) {
    const { failure } = error;
    reason =
      failure.kind === "failed"
        ? failure.reason
        : failure.kind.replaceAll("_", " ");
  }
  return showHiddenMarks(reason);
}

/**
 * - Writes what a failed load means for the operator, as one sentence
 *
 * @param error - what was thrown
 * @returns the sentence
 * @example
 * Input: describeLoadFailure(new CoreError({ kind: "not_found" }))
 * Output: "Folio could not load this file: not found."
 */
export function describeLoadFailure(error: unknown): string {
  const isTooLarge =
    error instanceof CoreError && error.failure.kind === "too_large";
  return isTooLarge
    ? TOO_LARGE_SENTENCE
    : `Folio could not load this file: ${describeReason(error)}.`;
}

//////////////////////////////////////////////////////////////////////
// PICK FILE NAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the last part of a path
 *
 * @param path - the path in the folder, with `/` between the names
 * @returns the name of the file
 * @example
 * Input: pickFileName("docs/report.pdf")
 * Output: "report.pdf"
 */
export function pickFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
