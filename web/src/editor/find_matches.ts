//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { Text } from "@codemirror/state";

import type { FindRequest } from "./editor_types";
import { buildQuery } from "./find_query";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Where one match stands in its text. */
export interface TextMatch {
  readonly from: number;
  readonly to: number;
}

//////////////////////////////////////////////////////////////////////
// FIND MATCHES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds every match of what the find bar asks for in one short text, such as
 *   a cell of a notebook, with the query that the editor of a file uses
 * - Passes over a match with no letter, which no mark can show
 *
 * @param text - the text, with `\n` between its lines
 * @param request - the query and the two switches
 * @param maxCount - the most matches to give
 * @returns the matches in their order; none for a query that does not work
 * @example
 * Input: findMatches("a b A", { query: "a", replacement: "", isMatchCase: false, isRegex: false }, 100)
 * Output: [{ from: 0, to: 1 }, { from: 4, to: 5 }]
 */
export function findMatches(
  text: string,
  request: FindRequest,
  maxCount: number,
): TextMatch[] {
  const query = buildQuery(request);
  const matchList: TextMatch[] = [];
  if (query.valid) {
    const cursor = query.getCursor(Text.of(text.split("\n")));
    let step = cursor.next();
    while (step.done !== true && matchList.length < maxCount) {
      const { from, to } = step.value;
      if (to > from) {
        matchList.push({ from, to });
      }
      step = cursor.next();
    }
  }
  return matchList;
}
