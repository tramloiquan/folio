//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CallError } from "../bridge_client";
import { splitHiddenMarks } from "../controls";
import type { ResultTotals } from "./search_results";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** One short line fits the sidebar, and a server cannot fill it. */
const MAX_REASON_LENGTH = 120;

/** The reason for each failure that has plain words. */
const FAILURE_WORDS_MAP: Readonly<Partial<Record<CallError["kind"], string>>> =
  {
    connection_lost: "The connection to the server was lost",
    not_connected: "Folio is not connected to the server",
    folder_not_open: "The folder is no longer open",
    server_refused: "The server refused the search",
  };

const numberFormat = new Intl.NumberFormat("en");

//////////////////////////////////////////////////////////////////////
// COUNT WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says how many matches the files hold
 *
 * @param totals - the counts
 * @param isCut - whether the core stopped at its limit
 * @returns the sentence for the line under the field
 * @example
 * Input: countWords({ matchCount: 38, fileCount: 9 }, false)
 * Output: "38 matches in 9 files"
 */
export function countWords(totals: ResultTotals, isCut: boolean): string {
  const { matchCount, fileCount } = totals;
  const base =
    matchCount === 0
      ? "No matches"
      : `${numberFormat.format(matchCount)} ${matchCount === 1 ? "match" : "matches"} in ${numberFormat.format(fileCount)} ${fileCount === 1 ? "file" : "files"}`;
  return isCut ? `${base}, and more that are not shown` : base;
}

//////////////////////////////////////////////////////////////////////
// SEARCHING WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says that a server is working on the search
 *
 * @param machineName - the server
 * @returns the sentence
 * @example
 * Input: searchingWords("web-01")
 * Output: "Searching on web-01"
 */
export function searchingWords(machineName: string): string {
  return `Searching on ${machineName}`;
}

//////////////////////////////////////////////////////////////////////
// SIMPLER WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says that a server reads the pattern in a simpler form, so no match is outlined
 *
 * @param machineName - the server, or `null` for this computer
 * @returns the sentence
 * @example
 * Input: simplerWords("web-01")
 * Output: "web-01 reads this pattern in a simpler form, so matches are not outlined"
 */
export function simplerWords(machineName: string | null): string {
  return `${machineName ?? "The server"} reads this pattern in a simpler form, so matches are not outlined`;
}

//////////////////////////////////////////////////////////////////////
// MISSING WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says what is missing in a pattern, from the reason of the core
 * - Keeps one short line, since a server can send any text
 *
 * @param reason - the reason of the core, which can hold several lines
 * @returns the sentence for the line under the field
 * @example
 * Input: missingWords("regex parse error:\n    (ab\n    ^\nerror: unclosed group")
 * Output: "Unclosed group"
 */
export function missingWords(reason: string): string {
  const lineList = reason
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const errorLine = lineList.findLast((line) => line.startsWith("error:"));
  const line = (errorLine ?? lineList[lineList.length - 1] ?? "")
    .replace(/^error:\s*/, "")
    .trim();
  const shown = splitHiddenMarks(line).join("");
  const cut =
    shown.length > MAX_REASON_LENGTH
      ? `${shown.slice(0, MAX_REASON_LENGTH)}…`
      : shown;
  return cut === ""
    ? "The pattern is not finished"
    : `${cut.charAt(0).toUpperCase()}${cut.slice(1)}`;
}

//////////////////////////////////////////////////////////////////////
// FAILURE WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says why a search could not end
 *
 * @param error - the named error of the core
 * @returns the sentence
 * @example
 * Input: failureWords({ kind: "connection_lost" })
 * Output: "The connection to the server was lost"
 */
export function failureWords(error: CallError): string {
  return FAILURE_WORDS_MAP[error.kind] ?? "The search could not finish";
}
