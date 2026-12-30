//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { SearchMessage, TextRange } from "../bridge_client";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One matching line of a file, as the page draws it. */
export interface ResultLine {
  readonly lineNumber: number;
  readonly lineText: string;
  readonly rangeList: readonly TextRange[];
  readonly isCutBefore: boolean;
  readonly isCutAfter: boolean;
}

/** The matching lines of one file, in the order the core found them. */
export interface ResultFile {
  readonly path: string;
  readonly lineList: readonly ResultLine[];
}

/** What the count line counts. */
export interface ResultTotals {
  readonly matchCount: number;
  readonly fileCount: number;
}

//////////////////////////////////////////////////////////////////////
// ADD FOUND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Adds the line of a `found` message to its file
 * - The core goes file by file, so the file is nearly always the last group
 *
 * @param fileList - the groups so far
 * @param found - the message of the core
 * @returns the groups with the new line, as a new list
 * @example
 * Input: addFound([], { kind: "found", path: "a.md", line_number: 3, line_text: "hi", range_list: [], is_cut_before: false, is_cut_after: false })
 * Output: [{ path: "a.md", lineList: [{ lineNumber: 3, lineText: "hi", ... }] }]
 */
export function addFound(
  fileList: readonly ResultFile[],
  found: Extract<SearchMessage, { kind: "found" }>,
): ResultFile[] {
  const line: ResultLine = {
    lineNumber: found.line_number,
    lineText: found.line_text,
    rangeList: found.range_list,
    isCutBefore: found.is_cut_before,
    isCutAfter: found.is_cut_after,
  };
  const index = fileList.findLastIndex((file) => file.path === found.path);
  const old = fileList[index];
  const grown: ResultFile = {
    path: found.path,
    lineList: [...(old?.lineList ?? []), line],
  };
  return old === undefined
    ? [...fileList, grown]
    : fileList.map((file, place) => (place === index ? grown : file));
}

//////////////////////////////////////////////////////////////////////
// TOTAL OF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Counts the places of the matches, and the files that hold them
 * - A line with no known place, such as one a server matched, counts as one
 *
 * @param fileList - the groups
 * @returns the two counts
 * @example
 * Input: totalOf([{ path: "a.md", lineList: [line with two ranges] }])
 * Output: { matchCount: 2, fileCount: 1 }
 */
export function totalOf(fileList: readonly ResultFile[]): ResultTotals {
  let matchCount = 0;
  for (const file of fileList) {
    for (const line of file.lineList) {
      matchCount += Math.max(1, line.rangeList.length);
    }
  }
  return { matchCount, fileCount: fileList.length };
}
