//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CallError } from "./contract";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A call that the core refused or could not finish, with its named error. */
export class CoreError extends Error {
  readonly failure: CallError;

  constructor(failure: CallError) {
    super(`the core answered ${failure.kind}`);
    this.name = "CoreError";
    this.failure = failure;
  }
}

//////////////////////////////////////////////////////////////////////
// TO CALL FAILURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Turns what Tauri rejected a call with into an error
 * - The core rejects with a named error; a plain text comes from Tauri itself
 *   and means a bug
 *
 * @param rejection - the value of the rejected promise
 * @returns a `CoreError` for a named error, otherwise a plain `Error`
 * @example
 * Input: toCallFailure({ kind: "not_found" })
 * Output: a CoreError whose failure.kind is "not_found"
 */
export function toCallFailure(rejection: unknown): Error {
  const isNamed =
    typeof rejection === "object" &&
    rejection !== null &&
    "kind" in rejection &&
    typeof rejection.kind === "string";
  // The core and the page are built from one contract, so a kind is a CallError
  return isNamed
    ? new CoreError(rejection as CallError)
    : new Error(`the call failed outside the contract: ${String(rejection)}`, {
        cause: rejection,
      });
}
