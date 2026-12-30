//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CallError, SecretAsker } from "../bridge_client";
import { splitHiddenMarks } from "../controls";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The three lines of a machine, in the order the login passes them. */
export const LINE_WORDS: readonly string[] = [
  "Reaching the server",
  "Checking its host key",
  "Logging in",
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a password field says about who asks. */
export interface SecretWords {
  /** The label of the field. */
  readonly label: string;
  /** The words of a server or of the SSH program, with who wrote them; null for a key or an account. */
  readonly quote: {
    readonly caption: string;
    readonly text: string;
  } | null;
  /** The message under the field when the answer before was refused. */
  readonly retryMessage: string;
}

/** What a failed login says. */
export interface FailureWords {
  readonly message: string;
  /** A text in the words of the SSH program or a server, shown apart; null when there is none. */
  readonly detail: string | null;
}

/** What the red step of a changed host key says. */
export interface ChangedKeyWords {
  readonly message: string;
  readonly newFingerprint: string;
  /** Missing when the SSH program could not read the recorded one. */
  readonly recordedFingerprint: string | null;
  /** The known hosts file and its line, or null when the SSH program did not name them. */
  readonly recordedPlace: string | null;
}

//////////////////////////////////////////////////////////////////////
// SHOWN TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the hidden and direction characters of a text as codes, so a
 *   machine, a key file, or a server cannot hide what it says
 *
 * @param text - a text from a server, the SSH program, or the operator's files
 * @returns the text, with each hidden character written as its code
 * @example
 * Input: shownText("web\u202E-01")
 * Output: "web⟨U+202E⟩-01"
 */
export function shownText(text: string): string {
  return splitHiddenMarks(text).join("");
}

//////////////////////////////////////////////////////////////////////
// SECRET WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says who asks for a password or passphrase, so a jump host cannot
 *   collect the password of the next server
 * - Marks the text of a server or of the SSH program as theirs
 *
 * @param asker - who asks, as the core read it
 * @returns the label of the field, the quote of the asker's words, and the message of a refused answer
 * @example
 * Input: secretWords({ kind: "account", machine: "web-01", user: "folio", host: "web-01" })
 * Output: { label: "Password for folio@web-01", quote: null, retryMessage: "web-01 did not accept that password." }
 */
export function secretWords(asker: SecretAsker): SecretWords {
  let words: SecretWords;
  switch (asker.kind) {
    case "key_file":
      words = {
        label: `Passphrase for ${shownText(asker.path)}`,
        quote: null,
        retryMessage: "That passphrase did not unlock the key.",
      };
      break;
    case "account":
      words = {
        label: `Password for ${shownText(asker.user)}@${shownText(asker.host)}`,
        quote: null,
        retryMessage: `${shownText(asker.machine)} did not accept that password.`,
      };
      break;
    case "server":
      words = {
        label: `Your answer to ${shownText(asker.user)}@${shownText(asker.host)}`,
        quote: {
          caption: `The server ${shownText(asker.machine)} says`,
          text: shownText(asker.text),
        },
        retryMessage: `${shownText(asker.machine)} did not accept that answer.`,
      };
      break;
    case "program":
      words = {
        label: "Your answer to the SSH program",
        quote: { caption: "The SSH program says", text: shownText(asker.text) },
        retryMessage: "That answer was not accepted.",
      };
      break;
  }
  return words;
}

/**
 * - Says what a text that the core refused before it was tried looks like
 *
 * @param maxByteCount - the longest password the SSH program reads
 * @returns one sentence
 * @example
 * Input: refusedSecretText(8192)
 * Output: "A password holds no line break and is at most 8192 bytes long."
 */
export function refusedSecretText(maxByteCount: number): string {
  return `A password holds no line break and is at most ${String(maxByteCount)} bytes long.`;
}

//////////////////////////////////////////////////////////////////////
// LOGIN FAILURE WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says what a failed login means for its machine
 * - Puts the words of the SSH program or a server apart, as `detail`; an
 *   error the core has sorted reads in Folio's own words, with no detail
 *
 * @param error - the named error of the login
 * @param host - the address the operator wrote, for an error that names no machine
 * @returns the message and the detail
 * @example
 * Input: loginFailureWords({ kind: "no_answer", machine: "web-01", port: 22, reason: "timed out" }, "web-01")
 * Output: { message: "web-01 did not answer on port 22.", detail: "timed out" }
 */
export function loginFailureWords(
  error: CallError,
  host: string,
): FailureWords {
  const shownHost = shownText(host);
  let words: FailureWords = {
    message: `Folio could not log in to ${shownHost}.`,
    detail: null,
  };
  if (error.kind === "host_not_found") {
    words = {
      message: `Folio could not find ${shownText(error.machine)}. Check the name.`,
      detail: null,
    };
  } else if (error.kind === "local_network_blocked") {
    words = {
      message: `macOS may have kept Folio off the local network, so Folio could not reach ${shownText(error.machine)} on port ${String(error.port)}. To allow it, open System Settings, Privacy & Security, Local Network, Folio.`,
      detail: null,
    };
  } else if (error.kind === "machine_away") {
    words = {
      message: `${shownText(error.machine)} did not answer on port ${String(error.port)}. It may be switched off, or not on this network.`,
      detail: null,
    };
  } else if (error.kind === "no_ssh_server") {
    words = {
      message: `${shownText(error.machine)} is on, but runs no SSH server on port ${String(error.port)}.`,
      detail: null,
    };
  } else if (error.kind === "no_answer") {
    words = {
      message: `${shownText(error.machine)} did not answer on port ${String(error.port)}.`,
      detail: error.reason === "" ? null : shownText(error.reason),
    };
  } else if (error.kind === "login_refused") {
    words = {
      message:
        error.user === ""
          ? `${shownText(error.machine)} did not accept this login.`
          : `${shownText(error.machine)} did not accept the login of ${shownText(error.user)}.`,
      detail: null,
    };
  } else if (error.kind === "login_failed") {
    words = {
      message: `Logging in to ${shownText(error.machine)} failed.`,
      detail: error.message === "" ? null : shownText(error.message),
    };
  } else if (error.kind === "bad_settings") {
    words = {
      message: "The SSH program cannot use your SSH settings.",
      detail: error.message === "" ? null : shownText(error.message),
    };
  } else if (error.kind === "server_refused") {
    words = {
      message: `${shownHost} does not offer ${shownText(error.action)}, which Folio needs.`,
      detail: null,
    };
  } else if (error.kind === "login_cancelled") {
    words = { message: "The login was cancelled.", detail: null };
  } else if (error.kind === "failed") {
    words = {
      message: `Folio could not log in to ${shownHost}.`,
      detail: error.reason === "" ? null : shownText(error.reason),
    };
  }
  return words;
}

/**
 * - Says what a changed host key means, with both fingerprints and the line
 *   of the known hosts file that holds the recorded one
 *
 * @param error - the named error of the login
 * @returns the words, or null when the error is not a changed host key
 * @example
 * Input: changedKeyWords({ kind: "host_key_changed", machine: "web-01", sent_fingerprint: "SHA256:new", recorded_file: "/home/an/.ssh/known_hosts", recorded_line_number: 4, recorded_fingerprint: "SHA256:old" })
 * Output: { message: "…", newFingerprint: "SHA256:new", recordedFingerprint: "SHA256:old", recordedPlace: "/home/an/.ssh/known_hosts, line 4" }
 */
export function changedKeyWords(error: CallError): ChangedKeyWords | null {
  let words: ChangedKeyWords | null = null;
  if (error.kind === "host_key_changed") {
    let place: string | null = null;
    if (error.recorded_file !== null) {
      place =
        error.recorded_line_number === null
          ? shownText(error.recorded_file)
          : `${shownText(error.recorded_file)}, line ${String(error.recorded_line_number)}`;
    }
    words = {
      message: `The host key of ${shownText(error.machine)} is not the one recorded on this computer. Another machine may be posing as the server.`,
      newFingerprint: shownText(error.sent_fingerprint),
      recordedFingerprint:
        error.recorded_fingerprint === null
          ? null
          : shownText(error.recorded_fingerprint),
      recordedPlace: place,
    };
  }
  return words;
}

//////////////////////////////////////////////////////////////////////
// FOLDER FAILURE TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says why a folder did not list or open, naming the server
 *
 * @param failure - the named error of the core, or `null` for any other failure
 * @param path - the folder as the operator typed it; empty for the home folder
 * @param host - the address of the server
 * @returns one sentence
 * @example
 * Input: folderFailureText({ kind: "no_permission" }, "/srv/data", "web-01")
 * Output: "This account cannot open /srv/data."
 */
export function folderFailureText(
  failure: CallError | null,
  path: string,
  host: string,
): string {
  const place = path === "" ? "the home folder" : shownText(path);
  const server = shownText(host);
  let text = `Folio could not open ${place} on ${server}.`;
  if (failure?.kind === "no_permission") {
    text = `This account cannot open ${place}.`;
  } else if (failure?.kind === "not_found") {
    text = `${server} has no folder ${place}.`;
  } else if (failure?.kind === "not_a_folder") {
    text = `${place} is not a folder.`;
  } else if (failure?.kind === "bad_path") {
    text = `${place} is not a path that Folio can open.`;
  } else if (
    failure?.kind === "connection_lost" ||
    failure?.kind === "not_connected"
  ) {
    text = `The connection to ${server} is lost.`;
  } else if (failure?.kind === "server_refused") {
    text = `${server} does not offer ${shownText(failure.action)}, which Folio needs.`;
  }
  return text;
}
