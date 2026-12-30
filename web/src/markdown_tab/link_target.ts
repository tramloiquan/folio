//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreError } from "../bridge_client";
import { MAX_ANCHOR_CHARS } from "../frame_link";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The only addresses that may leave Folio. */
const LEAVING_SCHEME_LIST = ["http", "https", "mailto"];

/** A scheme at the start of an address; a drive letter counts as one too. */
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):/i;

/** A run of percent-encoded bytes. */
const PERCENT_RUN_PATTERN = /(?:%[0-9a-f]{2})+/gi;

/** Characters that are invisible or turn the reading direction. */
const HIDDEN_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a click on a link asks for. */
export type LinkTarget =
  | { readonly kind: "heading"; readonly anchor: string }
  | { readonly kind: "web"; readonly address: string }
  | { readonly kind: "file"; readonly link: string }
  | { readonly kind: "none" };

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Decodes the percent signs of a path as UTF-8, and leaves a sequence that
 *   is not UTF-8 as replacement characters instead of failing
 *
 * @param path - a path as a link wrote it
 * @returns the path with its letters
 * @example
 * Input: decodePercent("ghi%20ch%C3%BA.md")
 * Output: "ghi chú.md"
 */
export function decodePercent(path: string): string {
  return path.replace(PERCENT_RUN_PATTERN, (run) => {
    const bytes = Uint8Array.from(run.slice(1).split("%"), (pair) =>
      Number.parseInt(pair, 16),
    );
    return new TextDecoder().decode(bytes);
  });
}

//////////////////////////////////////////////////////////////////////
// READ LINK TARGET FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads what a link of a file means: a heading of the same page, a web or
 *   mail address, a file of the folder, or nothing that Folio does
 * - A file link loses its `?` and `#` parts and its percent signs
 *
 * @param target - the `href` of the link, as the frame reported it
 * @returns the meaning
 * @example
 * Input: readLinkTarget("../ghi%20ch%C3%BA.md#muc")
 * Output: { kind: "file", link: "../ghi chú.md" }
 */
export function readLinkTarget(target: string): LinkTarget {
  let link: LinkTarget = { kind: "none" };
  const scheme = SCHEME_PATTERN.exec(target)?.[1]?.toLowerCase();
  if (target.startsWith("#")) {
    const anchor = target.slice(1);
    if (anchor !== "" && anchor.length <= MAX_ANCHOR_CHARS) {
      link = { kind: "heading", anchor };
    }
  } else if (scheme !== undefined) {
    if (LEAVING_SCHEME_LIST.includes(scheme)) {
      link = { kind: "web", address: target };
    }
  } else if (!target.startsWith("//")) {
    const path = decodePercent(target.replace(/[?#].*$/s, ""));
    if (path !== "") {
      link = { kind: "file", link: path };
    }
  }
  return link;
}

//////////////////////////////////////////////////////////////////////
// SHOW TARGET FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes a target for the status bar, with each hidden or direction-changing
 *   character as its percent code, so a target cannot read backwards
 *
 * @param target - the `href` of a link
 * @returns the text to show
 * @example
 * Input: showTarget("https://a.test/\u202Egnp.exe")
 * Output: "https://a.test/%E2%80%AEgnp.exe"
 */
export function showTarget(target: string): string {
  return target.replace(HIDDEN_PATTERN, (hidden) => encodeURIComponent(hidden));
}

//////////////////////////////////////////////////////////////////////
// DESCRIBE FAILURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes what a failed call means for the operator, as the end of a sentence
 *
 * @param error - what was thrown
 * @returns the words
 * @example
 * Input: describeFailure(new CoreError({ kind: "outside_folder" }))
 * Output: "it leads outside the open folder"
 */
export function describeFailure(error: unknown): string {
  let reason = error instanceof Error ? error.message : String(error);
  if (error instanceof CoreError) {
    const { failure } = error;
    if (failure.kind === "outside_folder" || failure.kind === "bad_path") {
      reason = "it leads outside the open folder";
    } else if (failure.kind === "too_large") {
      reason = "the page is too large";
    } else if (failure.kind === "failed") {
      reason = failure.reason;
    } else {
      reason = failure.kind.replaceAll("_", " ");
    }
  }
  return reason;
}
