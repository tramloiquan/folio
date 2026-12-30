//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { Channel, invoke } from "@tauri-apps/api/core";

import {
  CHANNEL_HEADER,
  REQUEST_PAYLOAD,
  type RequestMap,
  SECRET_GLOBAL,
  SECRET_HEADER,
  type StreamMap,
} from "./contract";
import type {
  CoreReply,
  CoreStream,
  PayloadInput,
  RequestName,
  ReturnedPayload,
  StreamName,
} from "./core_types";
import { toCallFailure } from "./core_error";
import { decodePacket, decodeText, encodePacket } from "./packet";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/**
 * The calls that the core must get in the order they were made, by the lane
 * they share: it answers each call on a task of its own, so two calls sent at
 * once can overtake each other.
 */
const CALL_LANE_MAP: Readonly<
  Partial<Record<string, "terminal" | "search" | "settings">>
> = {
  send_terminal_keys: "terminal",
  resize_terminal: "terminal",
  search_text: "search",
  set_font: "settings",
  set_font_size: "settings",
  set_page_light: "settings",
  set_contents_shown: "settings",
};

/** Settles once the last call of a lane has ended, shared by every manager. */
const laneEndMap = new Map<string, Promise<unknown>>();

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** Calls the core of this window: one request at a time, or a stream of messages. */
export class CoreManager {
  /**
   * - Tells whether this page runs in a window of Folio, which gave it its
   *   secret before it loaded, and not in a test page
   *
   * @returns true in the window of the program
   * @example
   * Input: isInWindow() in a window that the core opened
   * Output: true
   */
  isInWindow(): boolean {
    return windowSecret !== null;
  }

  /**
   * - Sends a request and gives its answer
   * - Overwrites its own bytes of a `secret` payload once the call has ended,
   *   whether it worked or not
   *
   * @param name - the request of the contract
   * @param args - its arguments, `null` when it has none
   * @param input - its payload, only for a request that sends one
   * @returns the answer, and the payload that came with it
   * @throws CoreError with the named error of a failed call
   * @throws Error for a failure outside the contract, which is a bug
   * @example
   * Input: request("open_file", { folder_number: 1, path: "a.md" })
   * Output: { answer: { load_number: 1, is_read_only: false }, payload: "# A\n" }
   */
  async request<N extends RequestName>(
    name: N,
    args: RequestMap[N]["args"],
    ...input: PayloadInput<N>
  ): Promise<CoreReply<N>> {
    // The tuple holds one payload or nothing, which a generic name hides
    const [sent] = input as [(string | Uint8Array)?];
    const bytes =
      typeof sent === "string"
        ? new TextEncoder().encode(sent)
        : (sent ?? new Uint8Array());
    const packet = encodePacket(args, bytes);
    const isSecret = REQUEST_PAYLOAD[name].sends === "secret";
    let answerPacket: Uint8Array;
    try {
      answerPacket = await this.#call(name, packet);
    } finally {
      if (isSecret) {
        bytes.fill(0);
        packet.fill(0);
      }
    }
    const reply = decodePacket(answerPacket);
    const kind: "none" | "text" | "bytes" = REQUEST_PAYLOAD[name].returns;
    const payload =
      kind === "none"
        ? null
        : kind === "text"
          ? decodeText(reply.payload)
          : reply.payload;
    // The contract gives each name its head type and its payload kind
    return {
      answer: reply.head as RequestMap[N]["answer"],
      payload: payload as ReturnedPayload<N>,
    };
  }

  /**
   * - Opens a stream whose messages go to a function until it is closed
   * - A page sends `load_window` first, since that closes the open streams
   *
   * @param name - the stream of the contract
   * @param args - its arguments, `null` when it has none
   * @param onMessage - takes each message, in the order the core sent them
   * @returns the open stream, whose `close` ends it
   * @throws CoreError with the named error when the stream cannot open
   * @example
   * Input: openStream("notices", null, showNotice)
   * Output: a stream; showNotice gets { kind: "close_requested" }
   */
  async openStream<N extends StreamName>(
    name: N,
    args: StreamMap[N]["args"],
    onMessage: (message: StreamMap[N]["message"]) => void,
  ): Promise<CoreStream> {
    let isClosed = false;
    const channel = new Channel<StreamMap[N]["message"]>((message) => {
      if (!isClosed) {
        onMessage(message);
      }
    });
    await this.#call(name, encodePacket(args, new Uint8Array()), {
      [CHANNEL_HEADER]: channel.toJSON(),
    });
    return {
      close: async () => {
        if (!isClosed) {
          isClosed = true;
          await this.request("close_stream", { stream_number: channel.id });
        }
      },
    };
  }

  /**
   * - Sends one packet with the secret, and gives the bytes of the answer
   *
   * @param name - the request or stream
   * @param packet - its arguments and payload
   * @param headers - headers beside the secret
   * @returns the packet of the answer
   * @throws CoreError or Error, as `toCallFailure` reads the rejection
   * @example
   * Input: #call("load_window", encodePacket(null, new Uint8Array()))
   * Output: the packet of a WindowStart
   */
  async #call(
    name: string,
    packet: Uint8Array,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Uint8Array> {
    windowSecret ??= takeSecret();
    if (windowSecret === null) {
      throw new Error("the window has no secret: the page is not inside Folio");
    }
    const options = {
      headers: { ...headers, [SECRET_HEADER]: windowSecret },
    };
    // Tauri gives a list of numbers in place of bytes on its slower way
    const send = (): Promise<ArrayBuffer | number[]> =>
      invoke<ArrayBuffer | number[]>(name, packet, options);
    const lane = CALL_LANE_MAP[name];
    const sent = lane === undefined ? send() : sendInLane(lane, send);
    const answer = await sent.catch((rejection: unknown) => {
      throw toCallFailure(rejection);
    });
    return new Uint8Array(answer);
  }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a call once every earlier call of its lane has ended, whether it
 *   worked or not
 *
 * @param lane - the calls that keep their order
 * @param send - makes the call
 * @returns what the call gives
 * @example
 * Input: sendInLane("terminal", sendFirstKey), then
 *   sendInLane("terminal", sendSecondKey)
 * Output: the second key goes out after the answer to the first
 */
function sendInLane<T>(lane: string, send: () => Promise<T>): Promise<T> {
  const answer = (laneEndMap.get(lane) ?? Promise.resolve()).then(send);
  // The caller gets the error; the next call of the lane only waits
  const settle = (): null => null;
  laneEndMap.set(lane, answer.then(settle, settle));
  return answer;
}

/**
 * - Takes the secret from the window and deletes it there, so nothing that
 *   runs later can read it
 *
 * @returns the secret, or `null` when the window has none
 * @example
 * Input: window.__FOLIO_SECRET__ = "a1b2"
 * Output: "a1b2", and window.__FOLIO_SECRET__ is gone
 */
function takeSecret(): string | null {
  let secret: string | null = null;
  if (typeof window !== "undefined") {
    const found: unknown = Reflect.get(window, SECRET_GLOBAL);
    if (typeof found === "string") {
      secret = found;
      Reflect.deleteProperty(window, SECRET_GLOBAL);
    }
  }
  return secret;
}

// Taken as soon as the page loads this module, and shared by every manager
let windowSecret = takeSecret();
