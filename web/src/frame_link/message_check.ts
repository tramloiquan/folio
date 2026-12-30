//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { z } from "zod";

import { logger as rootLogger } from "../sysconf";

import {
  type Direction,
  isArrayBuffer,
  type KindSchemaMap,
  TOO_LARGE_ISSUE,
  type ViewerMessage,
  type ViewerName,
  VIEWER_SCHEMAS,
} from "./frame_messages";

const logger = rootLogger.bind({ src: "src/frame_link/message_check.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A frame that floods stops filling the log after this many lines; the counters go on. */
const MAX_LOGGED_REFUSALS = 20;

/** Every reason that a message is dropped, which a test and a reader can list. */
export const REFUSAL_LIST = [
  "not_an_object",
  "unlisted_kind",
  "bad_shape",
  "too_large",
  "foreign_source",
  "foreign_origin",
  "too_many_messages",
] as const;

/** How many messages each refusal has dropped since the page loaded. */
const refusalCountMap: Record<Refusal, number> = {
  not_an_object: 0,
  unlisted_kind: 0,
  bad_shape: 0,
  too_large: 0,
  foreign_source: 0,
  foreign_origin: 0,
  too_many_messages: 0,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The reason that a message was dropped. */
export type Refusal = (typeof REFUSAL_LIST)[number];

/** The answer of the gate: the message that passed, or the reason it did not. */
export type CheckResult<M> =
  | { readonly status: "accepted"; readonly message: M }
  | { readonly status: "refused"; readonly refusal: Refusal };

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** Counts messages in a span and tells when there are too many. */
export class RateLimit {
  readonly #maxCount: number;
  readonly #spanMs: number;
  #count = 0;
  #spanStartMs = Number.NEGATIVE_INFINITY;

  /**
   * - Allows this many messages in each span of this many milliseconds
   *
   * @param maxCount - the messages one span lets through
   * @param spanMs - the length of a span
   * @example
   * Input: new RateLimit(500, 1000)
   * Output: a limit of 500 messages in each second
   */
  constructor(maxCount: number, spanMs: number) {
    this.#maxCount = maxCount;
    this.#spanMs = spanMs;
  }

  /**
   * - Counts a message at this time, and tells whether it is within the limit
   * - A span starts at the first message after the last span ended
   *
   * @param nowMs - the time of the message, in milliseconds
   * @returns `true` when the message is within the limit
   * @example
   * Input: limit.allow(0) three times on a limit of 2 in 1000
   * Output: true, true, false
   */
  allow(nowMs: number): boolean {
    if (nowMs - this.#spanStartMs >= this.#spanMs) {
      this.#spanStartMs = nowMs;
      this.#count = 0;
    }
    this.#count += 1;
    return this.#count <= this.#maxCount;
  }
}

//////////////////////////////////////////////////////////////////////
// NOTE REFUSAL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Adds a refusal to its counter, and logs the first ones by name
 * - The log line never holds the content of the message, since it is
 *   untrusted text
 *
 * @param refusal - the reason the message was dropped
 * @param viewer - the viewer whose channel dropped it, or `null` when no
 *   frame of the page sent it
 * @param direction - the direction the message was going
 * @example
 * Input: noteRefusal("unlisted_kind", "markdown", "fromFrame")
 * Output: the counter of unlisted_kind goes up by one, and a warn line names it
 */
export function noteRefusal(
  refusal: Refusal,
  viewer: ViewerName | null,
  direction: Direction,
): void {
  refusalCountMap[refusal] += 1;
  const total = Object.values(refusalCountMap).reduce(
    (sum, count) => sum + count,
    0,
  );
  if (total <= MAX_LOGGED_REFUSALS) {
    logger.warn("frame_message_refused", { refusal, viewer, direction });
  }
}

//////////////////////////////////////////////////////////////////////
// COUNT REFUSALS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives how many messages each refusal has dropped since the page loaded
 *
 * @returns a copy of the counters, by refusal
 * @example
 * Input: countRefusals()
 * Output: { not_an_object: 0, unlisted_kind: 1, bad_shape: 0, ... }
 */
export function countRefusals(): Readonly<Record<Refusal, number>> {
  return { ...refusalCountMap };
}

//////////////////////////////////////////////////////////////////////
// TRANSFER LIST OF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Collects the buffers of a message, which a send moves instead of copying
 *
 * @param message - the message about to be sent
 * @returns the `ArrayBuffer` fields, in field order
 * @example
 * Input: transferListOf({ kind: "show_image", id: 1, bytes: buffer })
 * Output: [buffer]
 */
export function transferListOf(message: object): ArrayBuffer[] {
  return Object.values(message).filter(isArrayBuffer);
}

//////////////////////////////////////////////////////////////////////
// CHECK MESSAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the kind of a value
 *
 * @param data - a value that came through `postMessage`
 * @returns its `kind`, or `null` when it is no object or has no text kind
 * @example
 * Input: cmKindOf({ kind: "ready" })
 * Output: "ready"
 */
function cmKindOf(data: unknown): string | null {
  const kind =
    typeof data === "object" && data !== null && "kind" in data
      ? data.kind
      : null;
  return typeof kind === "string" ? kind : null;
}

/**
 * - Tells a size refusal from a shape refusal
 *
 * @param issues - the issues of a failed parse
 * @returns `too_large` when any issue is a passed size limit, else `bad_shape`
 * @example
 * Input: the issues of a text of 11 MiB where 10 MiB is the limit
 * Output: "too_large"
 */
function cmRefusalOf(issues: readonly z.core.$ZodIssue[]): Refusal {
  const isTooLarge = issues.some(
    (issue) => issue.code === "too_big" || issue.message === TOO_LARGE_ISSUE,
  );
  return isTooLarge ? "too_large" : "bad_shape";
}

/**
 * - Checks a value against the schemas of a viewer and a direction
 * - The gate that every message passes, on its way in and on its way out
 *
 * @param viewer - the viewer whose channel the message belongs to
 * @param direction - `toFrame` or `fromFrame`
 * @param data - the value to check, which may be anything
 * @returns the message when it passed, else the reason it did not
 * @example
 * Input: checkMessage("markdown", "fromFrame", { kind: "ready" })
 * Output: { status: "accepted", message: { kind: "ready" } }
 */
export function checkMessage<V extends ViewerName, D extends Direction>(
  viewer: V,
  direction: D,
  data: unknown,
): CheckResult<ViewerMessage<V, D>> {
  const kind = cmKindOf(data);
  const schemaMap: KindSchemaMap = VIEWER_SCHEMAS[viewer][direction];
  const schema =
    kind !== null && Object.hasOwn(schemaMap, kind) ? schemaMap[kind] : null;
  let result: CheckResult<ViewerMessage<V, D>>;
  if (kind === null) {
    result = { status: "refused", refusal: "not_an_object" };
  } else if (schema === null || schema === undefined) {
    result = { status: "refused", refusal: "unlisted_kind" };
  } else {
    const parsed = schema.safeParse(data);
    result = parsed.success
      ? // The schema of this kind parsed the data, so it is the message type of this viewer
        { status: "accepted", message: parsed.data as ViewerMessage<V, D> }
      : { status: "refused", refusal: cmRefusalOf(parsed.error.issues) };
  }
  return result;
}
