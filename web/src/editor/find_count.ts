//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { SearchQuery } from "@codemirror/search";
import type { EditorState } from "@codemirror/state";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** More matches than this are not counted, since nobody steps through them. */
export const MAX_MATCH_COUNT = 20_000;

/** How long one slice may hold the page, in ms: half of a frame. */
const SLICE_MS = 8;

/** How much text one step searches. */
const STEP_CHARS = 100_000;

/** How far a match over several lines may reach past the end of its step. */
const OVERLAP_CHARS = 5_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Where every match starts, in the order of the text. */
export interface MatchList {
  readonly startList: readonly number[];
  readonly isCut: boolean;
}

//////////////////////////////////////////////////////////////////////
// COUNT MATCHES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Adds the matches that start in one step of the text
 *
 * @param state - the text
 * @param query - a valid query
 * @param from - where the step starts
 * @param startList - gets the start of each match
 * @returns where the next step starts, which is past the text when this was the last one
 * @example
 * Input: cmStep(the text "a b a", a query for "a", 0, [])
 * Output: 6, and the list is [0, 4]
 */
function cmStep(
  state: EditorState,
  query: SearchQuery,
  from: number,
  startList: number[],
): number {
  const { doc } = state;
  // Whole lines, because an expression may ask for the end of a line
  const stepEnd = doc.lineAt(Math.min(from + STEP_CHARS, doc.length)).to;
  const reach = doc.lineAt(Math.min(stepEnd + OVERLAP_CHARS, doc.length)).to;
  const cursor = query.getCursor(state, from, reach);
  let next = stepEnd + 1;
  let step = cursor.next();
  while (
    step.done !== true &&
    step.value.from <= stepEnd &&
    startList.length < MAX_MATCH_COUNT
  ) {
    startList.push(step.value.from);
    next = Math.max(next, step.value.to);
    step = cursor.next();
  }
  return next;
}

/**
 * - Finds every match of a text in short slices, so typing goes on meanwhile
 *
 * @param state - the text as it is now
 * @param query - a valid query
 * @param onDone - gets the matches once, unless the count is stopped
 * @returns what stops the count
 * @example
 * Input: countMatches(the text "a b a", a query for "a", show)
 * Output: show gets { startList: [0, 4], isCut: false }
 */
export function countMatches(
  state: EditorState,
  query: SearchQuery,
  onDone: (matches: MatchList) => void,
): () => void {
  const startList: number[] = [];
  let position = 0;

  function cmSlice(): void {
    const sliceEnd = performance.now() + SLICE_MS;
    while (
      position <= state.doc.length &&
      startList.length < MAX_MATCH_COUNT &&
      performance.now() < sliceEnd
    ) {
      position = cmStep(state, query, position, startList);
    }
    const isCut = startList.length >= MAX_MATCH_COUNT;
    if (isCut || position > state.doc.length) {
      onDone({ startList, isCut });
    } else {
      timer = setTimeout(cmSlice, 0);
    }
  }

  let timer = setTimeout(cmSlice, 0);
  return () => {
    clearTimeout(timer);
  };
}
