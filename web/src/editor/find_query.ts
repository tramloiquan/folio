//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { SearchQuery } from "@codemirror/search";

import type { FindRequest } from "./editor_types";

//////////////////////////////////////////////////////////////////////
// BUILD QUERY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Turns what the find bar asks for into a query of CodeMirror
 * - A plain text becomes a regular expression that means exactly this text, because the browser runs one many times faster than CodeMirror searches a plain text
 *
 * @param request - the query, the replacement, and the two switches
 * @returns the query, which is not valid when it is empty or an unfinished expression
 * @example
 * Input: buildQuery({ query: "a.b", replacement: "$1", isMatchCase: false, isRegex: false })
 * Output: a query for the expression a\.b, whose replacement is the text "$1"
 */
export function buildQuery(request: FindRequest): SearchQuery {
  const { query, replacement, isMatchCase, isRegex } = request;
  return new SearchQuery({
    search: isRegex ? query : query.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"),
    replace: isRegex ? replacement : replacement.replaceAll("$", "$$$$"),
    caseSensitive: isMatchCase,
    literal: !isRegex,
    regexp: true,
  });
}

//////////////////////////////////////////////////////////////////////
// EXPLAIN PATTERN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says what is wrong with a regular expression, in the words of the browser
 *
 * @param pattern - what the operator typed
 * @returns the problem, or null when the expression works
 * @example
 * Input: explainPattern("(a")
 * Output: "Not finished: unterminated group"
 */
export function explainPattern(pattern: string): string | null {
  let problem: string | null = null;
  // Only building the expression tells whether it is one
  try {
    new RegExp(pattern, "gmu");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    problem = `Not finished: ${reason.slice(reason.lastIndexOf(": ") + 2).toLowerCase()}`;
  }
  return problem;
}
