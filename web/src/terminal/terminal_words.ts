//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreError } from "../bridge_client";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The reason for each failure of a start that has plain words. */
const FAILURE_REASON_MAP: Readonly<Record<string, string>> = {
  connection_lost: "the connection to the server is lost",
  not_connected: "Folio is not connected to the server",
  terminal_busy: "the last terminal is still closing",
  folder_not_open: "the folder of this window is no longer open",
  server_refused: "the server refused it",
};

//////////////////////////////////////////////////////////////////////
// TERMINAL TITLE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the title of the terminal tab, which names the machine that runs the shell
 *
 * @param host - the server, or `null` for this computer
 * @returns the title
 * @example
 * Input: terminalTitle("web-01")
 * Output: "Terminal: web-01"
 */
export function terminalTitle(host: string | null): string {
  return `Terminal: ${host ?? "This computer"}`;
}

//////////////////////////////////////////////////////////////////////
// ENDED WORDS FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Says that the shell ended, with its exit code when it has one
 *
 * @param exitCode - the code of the shell, or `null` when a signal ended it
 * @returns a sentence with a full stop
 * @example
 * Input: endedWords(0)
 * Output: "The shell ended with exit code 0."
 */
export function endedWords(exitCode: number | null): string {
  return exitCode === null
    ? "The shell ended."
    : `The shell ended with exit code ${String(exitCode)}.`;
}

//////////////////////////////////////////////////////////////////////
// LOST WORDS FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Says that the connection to the server was lost
 *
 * @param host - the server, or `null` when the name is not known
 * @returns a sentence with a full stop
 * @example
 * Input: lostWords("web-01")
 * Output: "The connection to web-01 was lost."
 */
export function lostWords(host: string | null): string {
  return host === null
    ? "The connection to the server was lost."
    : `The connection to ${host} was lost.`;
}

//////////////////////////////////////////////////////////////////////
// FAILURE WORDS FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Says why the shell could not start, from the kind of the failure
 *
 * @param error - what the call threw
 * @returns a sentence with a full stop
 * @example
 * Input: failureWords(new CoreError({ kind: "not_connected" }))
 * Output: "The terminal could not start: Folio is not connected to the server."
 */
export function failureWords(error: unknown): string {
  const failure = error instanceof CoreError ? error.failure : null;
  let reason: string;
  if (failure === null) {
    reason = error instanceof Error ? error.message : String(error);
  } else if (failure.kind === "failed") {
    reason = failure.reason;
  } else {
    reason =
      FAILURE_REASON_MAP[failure.kind] ?? failure.kind.replaceAll("_", " ");
  }
  return `The terminal could not start: ${reason.replace(/\.$/, "")}.`;
}
