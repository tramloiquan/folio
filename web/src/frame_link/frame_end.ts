//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { WINDOW_ORIGIN } from "./frame_address";
import type { FromFrame, ToFrame, ViewerName } from "./frame_messages";
import { checkMessage, noteRefusal, transferListOf } from "./message_check";
import { blockSystemMenu } from "./system_menu";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a frame page gives to open its end. */
export interface OpenFrameEndOptions<V extends ViewerName> {
  /** The viewer this frame is. */
  readonly viewer: V;
  /** Called with each message that passed the gate. */
  readonly onMessage: (message: ToFrame<V>) => void;
  /** Another origin of the window page, for a test only. */
  readonly windowOrigin?: string;
}

/** The end of a frame. */
export interface FrameEnd<V extends ViewerName> {
  /** Send a message to the window page; it throws when the message does not pass the gate. */
  send(message: FromFrame<V>): void;
  /** Stop listening. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// OPEN FRAME END FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts the listener of a frame on its page, sends `ready`, and gives the end
 * - A message counts only when its source is the window page that holds this
 *   frame and its origin is the origin of that page
 * - `ready` goes out after the listener is on, so nothing arrives before the
 *   page can hear it
 * - Keeps every right-click menu away from the frame, per `blockSystemMenu`,
 *   since every frame page opens its end
 *
 * @param options - the viewer this frame is, and the function that hears the
 *   messages of the window page
 * @returns the end of the frame
 * @throws an `Error` when the page is not inside a frame, and a `RangeError`
 *   from `send` when a message does not pass the gate
 * @example
 * Input: openFrameEnd({ viewer: "markdown", onMessage })
 * Output: a FrameEnd, and the window page receives { kind: "ready" }
 */
export function openFrameEnd<V extends ViewerName>(
  options: Readonly<OpenFrameEndOptions<V>>,
): FrameEnd<V> {
  const { viewer, onMessage } = options;
  const windowOrigin = options.windowOrigin ?? WINDOW_ORIGIN;
  const parentWindow = window.parent;
  if (parentWindow === window) {
    throw new Error("the page is not inside a frame");
  }

  /** Judge a message that reached this page, and pass on what the gate accepts. */
  function ofeHandleMessage(event: MessageEvent): void {
    if (event.source !== parentWindow) {
      noteRefusal("foreign_source", viewer, "toFrame");
    } else if (event.origin !== windowOrigin) {
      noteRefusal("foreign_origin", viewer, "toFrame");
    } else {
      const checked = checkMessage(viewer, "toFrame", event.data);
      if (checked.status === "refused") {
        noteRefusal(checked.refusal, viewer, "toFrame");
      } else {
        onMessage(checked.message);
      }
    }
  }

  /** Send a message to the window page, to its own origin only. */
  function ofeSend(message: FromFrame<V>): void {
    const checked = checkMessage(viewer, "fromFrame", message);
    if (checked.status === "refused") {
      throw new RangeError(`the message was refused: ${checked.refusal}`);
    }
    parentWindow.postMessage(message, windowOrigin, transferListOf(message));
  }

  window.addEventListener("message", ofeHandleMessage);
  const unblockMenu = blockSystemMenu(window);
  ofeSend({ kind: "ready" });
  return {
    send: ofeSend,
    close: () => {
      window.removeEventListener("message", ofeHandleMessage);
      unblockMenu();
    },
  };
}
