//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { listElements, listMembers, skipSigns } from "./json_places";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The code of the bracket that opens a list of lines. */
const OPEN_BRACKET = 91;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The cell of a line of the file, and the letter of its source that starts the line; null for a line outside the source. */
export interface CellPlace {
  readonly index: number;
  readonly at: number | null;
}

//////////////////////////////////////////////////////////////////////
// FIND CELL PLACE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the place of a line in its text
 *
 * @param text - the text
 * @param line - the line, counted from 1
 * @returns the place of its first character, or the end of the text for a line past the last
 * @example
 * Input: fcpLineStart("a\nb", 2)
 * Output: 2
 */
function fcpLineStart(text: string, line: number): number {
  let from = 0;
  for (let number = 1; number < line && from < text.length; number += 1) {
    const end = text.indexOf("\n", from);
    from = end === -1 ? text.length : end + 1;
  }
  return from;
}

/**
 * - Gives the letter of the source at which a line of the file starts
 *
 * @param text - the text of the file, which JSON.parse has accepted
 * @param cellFrom - the place of the opening brace of the cell
 * @param lineEnd - the end of the line in the file
 * @returns the letter, or null when the line lies outside the source
 * @example
 * Input: fcpReadSource(text, 40, the end of the line `"b = 2"`) of the source ["a = 1\n", "b = 2"]
 * Output: 6
 */
function fcpReadSource(
  text: string,
  cellFrom: number,
  lineEnd: number,
): number | null {
  const source = listMembers(text, cellFrom).find(
    ({ name }) => name === "source",
  );
  let at: number | null = null;
  if (
    source !== undefined &&
    source.nameFrom < lineEnd &&
    text.lastIndexOf("\n", lineEnd - 1) < source.to
  ) {
    at = 0;
    if (text.charCodeAt(source.from) === OPEN_BRACKET) {
      const lineStart = text.lastIndexOf("\n", lineEnd - 1) + 1;
      for (const { from, to } of listElements(text, source.from)) {
        if (to <= lineStart) {
          // The text between two quotes is a JSON string, so the parse gives a string
          at += (JSON.parse(text.slice(from, to)) as string).length;
        }
      }
    }
  }
  return at;
}

/**
 * - Finds the cell that holds a line of the file, for a match of the folder
 *   search, which knows lines only
 *
 * @param text - the text of a file that `readNotebook` has read
 * @param line - the line, counted from 1
 * @returns the cell and the letter of its source, or null for a line of no cell
 * @example
 * Input: findCellPlace(a notebook whose 12th line is the second line of the first cell, 12)
 * Output: { index: 0, at: 6 }
 */
export function findCellPlace(text: string, line: number): CellPlace | null {
  const cells = listMembers(text, skipSigns(text, 0)).find(
    ({ name }) => name === "cells",
  );
  const lineStart = fcpLineStart(text, line);
  const newLine = text.indexOf("\n", lineStart);
  const lineEnd = newLine === -1 ? text.length : newLine;
  const placeList = cells === undefined ? [] : listElements(text, cells.from);
  const index = placeList.findIndex(
    ({ from, to }) => from < lineEnd && to > lineStart,
  );
  const place = placeList[index];
  return place === undefined
    ? null
    : { index, at: fcpReadSource(text, place.from, lineEnd) };
}
