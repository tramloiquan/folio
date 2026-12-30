//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type CallError,
  CoreError,
  type OpenedFolder,
  type UnreadableCopy,
} from "../bridge_client";
import type { SaveState } from "../editor";

import { isFileTab } from "./tab_content";
import { lastName, showName } from "./tab_names";
import type { OpenTab } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const BYTES_PER_MB = 1024 * 1024;

/** Failures that another try cannot change. */
const FINAL_KIND_LIST: readonly CallError["kind"][] = [
  "not_text",
  "not_a_file",
  "too_large",
  "outside_folder",
  "bad_path",
  "edit_waiting",
  "folder_not_open",
];

/** Failures that a new login cures. */
const CONNECTION_KIND_LIST: readonly CallError["kind"][] = [
  "connection_lost",
  "not_connected",
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** How the save state of the window reads: as usual, waiting for the server, or in need of the operator. */
export type SaveTone = "calm" | "waiting" | "problem";

/** The save state of the whole window in words. */
export interface SaveWords {
  readonly text: string;
  readonly tone: SaveTone;
}

//////////////////////////////////////////////////////////////////////
// PLACE NAME FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Names the machine that holds the folder
 *
 * @param folder - the open folder
 * @returns the server, or "this computer"
 * @example
 * Input: placeName({ folder_number: 1, path: "/home/an/notes", host: null })
 * Output: "this computer"
 */
export function placeName(folder: OpenedFolder): string {
  return folder.host === null ? "this computer" : showName(folder.host);
}

//////////////////////////////////////////////////////////////////////
// FAILURE REASON FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Says why a call failed, as the end of a sentence
 *
 * @param error - what was thrown
 * @returns the reason, with no full stop
 * @example
 * Input: failureReason(new CoreError({ kind: "no_permission" }))
 * Output: "this account has no permission for it"
 */
export function failureReason(error: unknown): string {
  const failure = error instanceof CoreError ? error.failure : null;
  const textMap: Partial<Record<CallError["kind"], string>> = {
    no_permission: "this account has no permission for it",
    not_found: "it is no longer there",
    not_a_file: "it is not a file",
    not_text: "it is no longer a text",
    outside_folder: "it leads outside the open folder",
    bad_path: "it leads outside the open folder",
    folder_not_open: "its folder is no longer open",
    file_not_open: "Folio no longer has it open",
    too_large: "it is too large",
    read_only: "it is not UTF-8 text",
    connection_lost: "the connection to the server is lost",
    not_connected: "Folio is not connected to the server",
    server_refused: "the server refused it",
  };
  let reason: string;
  if (failure === null) {
    reason = error instanceof Error ? error.message : String(error);
  } else if (failure.kind === "failed") {
    reason = failure.reason;
  } else {
    reason = textMap[failure.kind] ?? failure.kind.replaceAll("_", " ");
  }
  return showName(reason).replace(/\.$/, "");
}

//////////////////////////////////////////////////////////////////////
// IS CONNECTION FAILURE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether a save failed only because the server cannot be reached
 *
 * @param saveState - the save state of a tab
 * @returns whether a new login lets the save go on
 * @example
 * Input: isConnectionFailure({ status: "failed", failure: { kind: "connection_lost" } })
 * Output: true
 */
export function isConnectionFailure(saveState: SaveState | null): boolean {
  return (
    saveState?.status === "failed" &&
    CONNECTION_KIND_LIST.includes(saveState.failure.kind)
  );
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE REFUSAL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes a size in MB, rounded up, so a file over the limit never seems to be at it
 *
 * @param byteCount - the size
 * @returns the size with at most one decimal
 * @example
 * Input: drSize(10_485_761)
 * Output: "10.1 MB"
 */
function drSize(byteCount: number): string {
  return `${String(Math.ceil((byteCount / BYTES_PER_MB) * 10) / 10)} MB`;
}

/**
 * - Says why a file did not open, and whether another try can help
 *
 * @param error - what `open_file` was rejected with
 * @param kindName - the kind of file, whose limit the sentence names
 * @returns one or two sentences
 * @example
 * Input: describeRefusal(new CoreError({ kind: "not_text" }))
 * Output: { message: "Folio cannot show this kind of file.", isRetryable: false }
 */
export function describeRefusal(
  error: unknown,
  kindName: "text files" | "notebooks" = "text files",
): {
  readonly message: string;
  readonly isRetryable: boolean;
} {
  const failure = error instanceof CoreError ? error.failure : null;
  let message = `This file could not be opened: ${failureReason(error)}.`;
  if (failure?.kind === "too_large") {
    message = `This file is ${drSize(failure.byte_count)}. Folio opens ${kindName} up to ${drSize(failure.max_byte_count)}.`;
  } else if (failure?.kind === "not_text" || failure?.kind === "not_a_file") {
    message = "Folio cannot show this kind of file.";
  } else if (failure?.kind === "edit_waiting") {
    message =
      "Folio still keeps an edit of this file that is not saved. Open the folder again to get it back.";
  }
  return {
    message,
    isRetryable: failure === null || !FINAL_KIND_LIST.includes(failure.kind),
  };
}

/**
 * - Says why only the start of a file shows
 *
 * @param byteCount - the size of the file
 * @param maxByteCount - the most that its text holds
 * @returns two sentences
 * @example
 * Input: describeExcerpt(106_325_606, 10_485_760)
 * Output: "This file is 101.4 MB, and Folio edits text files up to 10 MB. Its first 10 MB show here, and they cannot be changed."
 */
export function describeExcerpt(
  byteCount: number,
  maxByteCount: number,
): string {
  const limit = drSize(maxByteCount);
  return `This file is ${drSize(byteCount)}, and Folio edits text files up to ${limit}. Its first ${limit} show here, and they cannot be changed.`;
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE SAVES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Says what is wrong with one file
 *
 * @param saveState - the save state of a tab
 * @returns the reason, or null when nothing is wrong
 * @example
 * Input: dsProblem({ status: "conflict", change: "deleted", isOtherShown: false })
 * Output: "the file was deleted outside Folio"
 */
function dsProblem(saveState: SaveState | null): string | null {
  let problem: string | null = null;
  if (saveState?.status === "conflict") {
    problem = `the file was ${saveState.change} outside Folio`;
  } else if (saveState?.status === "failed") {
    problem = failureReason(new CoreError(saveState.failure));
  }
  return problem;
}

/**
 * - Says how the saves of all tabs stand: a problem of the open tab first, then
 *   those of the others, then what waits for a lost server, then whether
 *   anything is still on its way
 *
 * @param tabList - the open tabs
 * @param activeId - the open tab on the screen
 * @param lostHost - the server whose connection is gone, or null
 * @returns the words, empty when no text is open
 * @example
 * Input: two tabs that could not be saved for want of the connection, with the lost host "web-01"
 * Output: { text: "2 files wait for web-01", tone: "waiting" }
 */
export function describeSaves(
  tabList: readonly OpenTab[],
  activeId: number | null,
  lostHost: string | null = null,
): SaveWords {
  const isWaiting = (saveState: SaveState | null): boolean =>
    lostHost !== null && isConnectionFailure(saveState);
  const problemList = tabList.filter(isFileTab).flatMap((tab) => {
    const reason = isWaiting(tab.saveState) ? null : dsProblem(tab.saveState);
    return reason === null ? [] : [{ tab, reason }];
  });
  const own = problemList.find(({ tab }) => tab.id === activeId);
  const [first] = problemList;
  const statusList = tabList.flatMap((tab) => tab.saveState?.status ?? []);
  const waitCount = tabList.filter(
    ({ saveState }) =>
      lostHost !== null &&
      (isWaiting(saveState) ||
        saveState?.status === "waiting" ||
        saveState?.status === "saving"),
  ).length;
  let text = "";
  let tone: SaveTone = "calm";
  if (own !== undefined) {
    const otherCount = problemList.length - 1;
    const rest =
      otherCount === 0
        ? ""
        : ` (and ${String(otherCount)} more ${otherCount === 1 ? "file" : "files"})`;
    text = `Not saved: ${own.reason}${rest}`;
    tone = "problem";
  } else if (first !== undefined) {
    text =
      problemList.length === 1
        ? `${showName(lastName(first.tab.path))} is not saved: ${first.reason}`
        : `${String(problemList.length)} files are not saved`;
    tone = "problem";
  } else if (lostHost !== null && waitCount > 0) {
    const subject = waitCount === 1 ? "file waits" : "files wait";
    text = `${String(waitCount)} ${subject} for ${showName(lostHost)}`;
    tone = "waiting";
  } else if (statusList.some((status) => status !== "saved")) {
    text = "Saving…";
  } else if (statusList.length > 0) {
    text = "Saved";
  }
  return { text, tone };
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE UNREADABLE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Names the recovery copies that cannot be read, with their places
 *
 * @param copyList - what `restore_edits` could not read
 * @returns two sentences
 * @example
 * Input: [{ path: "a.md", copy_path: "/data/1.copy" }]
 * Output: "Folio could not read every edit it kept from an earlier run. The copies are still there: a.md in /data/1.copy."
 */
export function describeUnreadable(
  copyList: readonly UnreadableCopy[],
): string {
  const placeList = copyList.map(({ path, copy_path }) =>
    path === null
      ? showName(copy_path)
      : `${showName(path)} in ${showName(copy_path)}`,
  );
  return `Folio could not read every edit it kept from an earlier run. The copies are still there: ${placeList.join("; ")}.`;
}
