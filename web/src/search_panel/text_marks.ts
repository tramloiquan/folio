//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { TextRange } from "../bridge_client";
import { splitHiddenMarks } from "../controls";
import type { ResultLine } from "./search_results";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One part of a text, drawn as one text node. */
export interface TextSegment {
  readonly text: string;
  readonly isMatch: boolean;
  /** True for the code that stands in for a hidden character. */
  readonly isCode: boolean;
}

/** A result line ready to draw. */
export interface LineView {
  readonly segmentList: readonly TextSegment[];
  readonly isCutBefore: boolean;
  readonly isCutAfter: boolean;
}

//////////////////////////////////////////////////////////////////////
// MARK TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Cuts each range to the text, drops the empty ones, sorts them, and joins
 *   those that touch or overlap, since a server's ranges are not trusted
 *
 * @param rangeList - the ranges
 * @param length - the length of the text
 * @returns the clean ranges, in order
 * @example
 * Input: mtClean([{ start: 4, end: 9 }, { start: 0, end: 2 }, { start: 8, end: 40 }], 12)
 * Output: [{ start: 0, end: 2 }, { start: 4, end: 12 }]
 */
function mtClean(rangeList: readonly TextRange[], length: number): TextRange[] {
  const cutList = rangeList
    .map((range) => ({
      start: Math.min(Math.max(range.start, 0), length),
      end: Math.min(Math.max(range.end, 0), length),
    }))
    .filter((range) => range.end > range.start)
    .sort((first, second) => first.start - second.start);
  const cleanList: TextRange[] = [];
  for (const range of cutList) {
    const last = cleanList[cleanList.length - 1];
    if (last !== undefined && range.start <= last.end) {
      cleanList[cleanList.length - 1] = {
        start: last.start,
        end: Math.max(last.end, range.end),
      };
    } else {
      cleanList.push(range);
    }
  }
  return cleanList;
}

/**
 * - Adds a piece of text to the parts, cut at each hidden character
 *
 * @param segmentList - the parts so far, which this adds to
 * @param piece - the text
 * @param isMatch - whether the piece is a match
 * @example
 * Input: mtPush([], "a\u202Eb", false)
 * Output: the list holds "a", "⟨U+202E⟩" as a code, and "b"
 */
function mtPush(
  segmentList: TextSegment[],
  piece: string,
  isMatch: boolean,
): void {
  splitHiddenMarks(piece).forEach((part, index) => {
    if (part !== "") {
      segmentList.push({ text: part, isMatch, isCode: index % 2 === 1 });
    }
  });
}

/**
 * - Cuts a text at the ends of its ranges, and each part at its hidden characters
 *
 * @param text - the text
 * @param rangeList - where the matches stand, as the page counts positions
 * @returns the parts in order, which join to the text with codes in place of hidden characters
 * @example
 * Input: markText("find the cat", [{ start: 9, end: 12 }])
 * Output: [{ text: "find the ", isMatch: false, ... }, { text: "cat", isMatch: true, ... }]
 */
export function markText(
  text: string,
  rangeList: readonly TextRange[],
): TextSegment[] {
  const segmentList: TextSegment[] = [];
  let position = 0;
  for (const range of mtClean(rangeList, text.length)) {
    mtPush(segmentList, text.slice(position, range.start), false);
    mtPush(segmentList, text.slice(range.start, range.end), true);
    position = range.end;
  }
  mtPush(segmentList, text.slice(position), false);
  return segmentList;
}

//////////////////////////////////////////////////////////////////////
// VIEW LINE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a result line without its leading space, with its ranges moved the same way
 *
 * @param line - the line of a result
 * @returns the parts, and whether the core cut the line at either end
 * @example
 * Input: viewLine({ lineText: "    let a = 1;", rangeList: [{ start: 8, end: 9 }], ... })
 * Output: parts "let ", "a" as a match, " = 1;"
 */
export function viewLine(line: ResultLine): LineView {
  const text = line.lineText.trimStart();
  const shift = line.lineText.length - text.length;
  const shiftedList = line.rangeList.map((range) => ({
    start: range.start - shift,
    end: range.end - shift,
  }));
  return {
    segmentList: markText(text, shiftedList),
    isCutBefore: line.isCutBefore,
    isCutAfter: line.isCutAfter,
  };
}
