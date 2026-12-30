//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { REQUEST_PAYLOAD, RequestMap, StreamMap } from "./contract";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The name of a request of the contract. */
export type RequestName = keyof RequestMap;

/** The name of a stream of the contract. */
export type StreamName = keyof StreamMap;

/** The value that each payload kind carries. */
export interface PayloadByKind {
  readonly none: null;
  readonly text: string;
  readonly bytes: Uint8Array;
  readonly secret: string;
}

/** What a request sends beside its arguments. */
export type SentPayload<N extends RequestName> =
  PayloadByKind[(typeof REQUEST_PAYLOAD)[N]["sends"]];

/** What a request returns beside its answer. */
export type ReturnedPayload<N extends RequestName> =
  PayloadByKind[(typeof REQUEST_PAYLOAD)[N]["returns"]];

/** The payload argument of a request, which only some requests have. */
export type PayloadInput<N extends RequestName> =
  SentPayload<N> extends null ? [] : [payload: SentPayload<N>];

/** The answer of a request and its payload. */
export interface CoreReply<N extends RequestName> {
  readonly answer: RequestMap[N]["answer"];
  readonly payload: ReturnedPayload<N>;
}

/** An open stream, which its owner closes. */
export interface CoreStream {
  close(): Promise<void>;
}
