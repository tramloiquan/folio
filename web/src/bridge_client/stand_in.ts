//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  CHANNEL_HEADER,
  REQUEST_PAYLOAD,
  type RequestMap,
  SECRET_GLOBAL,
  SECRET_HEADER,
  type StreamMap,
} from "./contract";
import { CoreError } from "./core_error";
import type {
  CoreReply,
  RequestName,
  SentPayload,
  StreamName,
} from "./core_types";
import { decodePacket, decodeText, encodePacket } from "./packet";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A client keeps the first secret it takes, so every install hands out this one. */
const STAND_IN_SECRET = "stand-in-secret";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/**
 * One function per request that the test expects, and one per stream that it
 * wants to hold up or refuse.
 */
export type StandInHandlers = {
  readonly [N in RequestName]?: (
    args: RequestMap[N]["args"],
    payload: SentPayload<N>,
  ) => CoreReply<N> | Promise<CoreReply<N>>;
} & {
  readonly [N in StreamName]?: (
    args: StreamMap[N]["args"],
  ) => void | Promise<void>;
};

/** What a test does with an installed stand-in. */
export interface CoreStandIn {
  send<N extends StreamName>(name: N, message: StreamMap[N]["message"]): void;
  countStreams(name: StreamName): number;
  streamArgs<N extends StreamName>(name: N): StreamMap[N]["args"][];
  remove(): void;
}

/** An open stream of the stand-in, by the number of its channel. */
interface StandInStream {
  readonly name: string;
  readonly args: unknown;
  sent_count: number;
}

//////////////////////////////////////////////////////////////////////
// INSTALL CORE STAND IN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Runs one request through its handler and packs the answer
 *
 * @param handlers - the functions of the test
 * @param name - the request
 * @param packet - its packet
 * @returns the packet of the answer
 * @throws CoreError from the handler, or `bad_call` when there is none
 * @example
 * Input: icsAnswer({}, "pick_folder", encodePacket(null, new Uint8Array()))
 * Output: a CoreError of kind "bad_call"
 */
async function icsAnswer(
  handlers: StandInHandlers,
  name: string,
  packet: Uint8Array,
): Promise<ArrayBuffer> {
  // Each handler has its own types, which the contract ties to its name
  const handler = handlers[name as RequestName] as
    ((args: unknown, payload: unknown) => unknown) | undefined;
  if (handler === undefined) {
    throw new CoreError({
      kind: "bad_call",
      reason: `the stand-in has no handler for ${name}`,
    });
  }
  const { head, payload } = decodePacket(packet);
  const kind = REQUEST_PAYLOAD[name as RequestName].sends;
  const sent =
    kind === "none" ? null : kind === "bytes" ? payload : decodeText(payload);
  const reply = (await handler(head, sent)) as {
    readonly answer: unknown;
    readonly payload: string | Uint8Array | null;
  };
  const returned =
    typeof reply.payload === "string"
      ? new TextEncoder().encode(reply.payload)
      : (reply.payload ?? new Uint8Array());
  return new Uint8Array(encodePacket(reply.answer, returned)).buffer;
}

/**
 * - Puts a stand-in where the client looks for the core, with no core at all
 * - Checks the secret of each call, and rejects as the core does
 *
 * @param handlers - one function per request that the test expects, and per
 *   stream that it wants to hold up or refuse
 * @returns what sends messages to open streams, shows their arguments, and
 *   removes the stand-in
 * @example
 * Input: installCoreStandIn({ resolve_link: () => ({ answer: "b.md", payload: null }) })
 * Output: a CoreManager request of resolve_link answers "b.md"
 */
export function installCoreStandIn(handlers: StandInHandlers): CoreStandIn {
  // Node has no window, and the client looks for one
  const hadWindow = "window" in globalThis;
  if (!hadWindow) {
    Reflect.set(globalThis, "window", globalThis);
  }
  const callbackMap = new Map<number, (data: unknown) => void>();
  const streamMap = new Map<number, StandInStream>();
  let callbackCount = 0;

  const internals = {
    transformCallback: (callback: (data: unknown) => void): number => {
      callbackCount += 1;
      callbackMap.set(callbackCount, callback);
      return callbackCount;
    },
    unregisterCallback: (id: number): void => {
      callbackMap.delete(id);
    },
    invoke: async (
      name: string,
      packet: Uint8Array,
      options: { readonly headers: Readonly<Record<string, string>> },
    ): Promise<ArrayBuffer> => {
      const channelText = options.headers[CHANNEL_HEADER];
      // What the core answers when there is nothing to say
      let answer = new Uint8Array(encodePacket(null, new Uint8Array())).buffer;
      try {
        if (options.headers[SECRET_HEADER] !== STAND_IN_SECRET) {
          throw new CoreError({ kind: "not_allowed" });
        }
        if (channelText !== undefined) {
          const id = Number(channelText.replace("__CHANNEL__:", ""));
          const { head } = decodePacket(packet);
          // Each handler has its own arguments, which the contract ties to its name
          const open = handlers[name as StreamName] as
            ((args: unknown) => void | Promise<void>) | undefined;
          await open?.(head);
          streamMap.set(id, { name, args: head, sent_count: 0 });
        } else if (name === "close_stream") {
          // The client packs the arguments that the contract gives this name
          const args = decodePacket(packet)
            .head as RequestMap["close_stream"]["args"];
          streamMap.delete(args.stream_number);
        } else {
          answer = await icsAnswer(handlers, name, packet);
        }
      } catch (error) {
        // The core rejects with the named error itself, not with an Error
        throw error instanceof CoreError ? error.failure : error;
      }
      return answer;
    },
  };
  Reflect.set(window, "__TAURI_INTERNALS__", internals);
  Reflect.set(window, SECRET_GLOBAL, STAND_IN_SECRET);

  return {
    send: (name, message) => {
      for (const [id, stream] of streamMap) {
        if (stream.name === name) {
          callbackMap.get(id)?.({ message, index: stream.sent_count });
          stream.sent_count += 1;
        }
      }
    },
    countStreams: (name) =>
      [...streamMap.values()].filter((stream) => stream.name === name).length,
    // The client packs the arguments that the contract gives the name
    streamArgs: <N extends StreamName>(name: N) =>
      [...streamMap.values()]
        .filter((stream) => stream.name === name)
        .map((stream) => stream.args as StreamMap[N]["args"]),
    remove: () => {
      streamMap.clear();
      callbackMap.clear();
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      Reflect.deleteProperty(window, SECRET_GLOBAL);
      if (!hadWindow) {
        Reflect.deleteProperty(globalThis, "window");
      }
    },
  };
}
