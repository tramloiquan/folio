//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Size of the number that starts a packet and gives the length of its head. */
const LENGTH_BYTE_COUNT = 4;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A packet taken apart. */
export interface Packet {
  readonly head: unknown;
  readonly payload: Uint8Array;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Decodes a text of a file
 * - Keeps a first byte order mark, which belongs to the file, and refuses
 *   bytes that are not UTF-8
 *
 * @param bytes - the text in UTF-8
 * @returns the text
 * @throws TypeError when the bytes are not UTF-8
 * @example
 * Input: decodeText(new Uint8Array([104, 105]))
 * Output: "hi"
 */
export function decodeText(bytes: Uint8Array): string {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return decoder.decode(bytes);
}

/**
 * - Turns the base64 text of a message into its bytes, such as a piece of
 *   terminal output
 *
 * @param text - the bytes in base64
 * @returns the bytes
 * @throws DOMException when the text is not base64
 * @example
 * Input: decodeBase64("aGk=")
 * Output: the bytes 104 105
 */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const characters = atob(text);
  const bytes = new Uint8Array(characters.length);
  // A plain loop, since much terminal output passes through here
  for (let place = 0; place < characters.length; place += 1) {
    bytes[place] = characters.charCodeAt(place);
  }
  return bytes;
}

//////////////////////////////////////////////////////////////////////
// ENCODE PACKET FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts a head and a payload into one packet: the length of the head in 4
 *   bytes, lowest first, then the head as JSON, then the payload
 *
 * @param head - arguments of a call or its answer, `null` when there is none
 * @param payload - raw bytes, empty when there are none
 * @returns the packet
 * @example
 * Input: encodePacket(null, new Uint8Array())
 * Output: the bytes 4 0 0 0, then "null"
 */
export function encodePacket(head: unknown, payload: Uint8Array): Uint8Array {
  const headBytes = new TextEncoder().encode(JSON.stringify(head));
  const payloadStart = LENGTH_BYTE_COUNT + headBytes.length;
  const packet = new Uint8Array(payloadStart + payload.length);
  new DataView(packet.buffer).setUint32(0, headBytes.length, true);
  packet.set(headBytes, LENGTH_BYTE_COUNT);
  packet.set(payload, payloadStart);
  return packet;
}

//////////////////////////////////////////////////////////////////////
// DECODE PACKET FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Takes a packet apart
 *
 * @param packet - a whole packet
 * @returns its head, parsed, and its payload
 * @throws Error when the packet is shorter than it says, or its head is no JSON
 * @example
 * Input: decodePacket(encodePacket({ path: "a.md" }, new Uint8Array()))
 * Output: { head: { path: "a.md" }, payload: an empty array }
 */
export function decodePacket(packet: Uint8Array): Packet {
  if (packet.length < LENGTH_BYTE_COUNT) {
    throw new Error("the packet is too short to hold its length");
  }
  const view = new DataView(packet.buffer, packet.byteOffset);
  const payloadStart = LENGTH_BYTE_COUNT + view.getUint32(0, true);
  if (packet.length < payloadStart) {
    throw new Error("the packet ends inside its head");
  }
  const headText = decodeText(packet.subarray(LENGTH_BYTE_COUNT, payloadStart));
  const head: unknown = JSON.parse(headText);
  return { head, payload: packet.subarray(payloadStart) };
}
