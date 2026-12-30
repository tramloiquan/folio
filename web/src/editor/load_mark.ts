//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { invertedEffects } from "@codemirror/commands";
import { type Extension, StateEffect, StateField } from "@codemirror/state";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Says that the text now grows from the load with this number. */
export const setLoad = StateEffect.define<number>();

/** The number of the load that the text grew from. */
export const loadMark = StateField.define<number>({
  create: () => 0,
  update: (loadNumber, transaction) =>
    transaction.effects.findLast((effect) => effect.is(setLoad))?.value ??
    loadNumber,
});

/** Stores the number before each new load, so undo brings it back with the text. */
const LOAD_UNDO = invertedEffects.of((transaction) =>
  transaction.effects.some((effect) => effect.is(setLoad))
    ? [setLoad.of(transaction.startState.field(loadMark))]
    : [],
);

//////////////////////////////////////////////////////////////////////
// TRACK LOAD FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Starts a text at a load, and lets undo and redo carry the number along
 *
 * @param loadNumber - the load that the first text comes from
 * @returns the extension of the editor state
 * @example
 * Input: trackLoad(1), then a change with setLoad.of(2), then undo
 * Output: the field loadMark holds 1, then 2, then 1
 */
export function trackLoad(loadNumber: number): Extension {
  return [loadMark.init(() => loadNumber), LOAD_UNDO];
}
