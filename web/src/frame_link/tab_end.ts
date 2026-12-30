//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type FramePlace, placeOfFrame } from "./frame_address";
import type { FromFrame, ToFrame, ViewerName } from "./frame_messages";
import {
  checkMessage,
  noteRefusal,
  RateLimit,
  transferListOf,
} from "./message_check";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The same words as the policy that `core/desktop` sends with the frame. */
const FRAME_SANDBOX = "allow-scripts allow-same-origin";

/** The messages one frame may send in one span; a frame sends about 120 a second at most. */
const RATE_MAX_COUNT = 500;

/** The span of the limit: one second. */
const RATE_SPAN_MS = 1_000;

/** The frames that this page made and has not closed, by their window. */
const frameEntryMap = new Map<MessageEventSource, FrameEntry>();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a tab gives to make the frame of a viewer. */
export interface OpenFrameOptions<V extends ViewerName> {
  /** The viewer whose frame is made. */
  readonly viewer: V;
  /** The element that receives the frame. */
  readonly container: HTMLElement;
  /** The name of the frame for a screen reader. */
  readonly title: string;
  /** Called with each message that passed the gate. */
  readonly onMessage: (message: FromFrame<V>) => void;
  /** Another address and origin, for a test only. */
  readonly place?: FramePlace;
}

/** The end of a tab: the frame element and the ways to talk to it. */
export interface TabEnd<V extends ViewerName> {
  /** The frame element, which the tab shows or hides. */
  readonly element: HTMLIFrameElement;
  /** Tell whether the frame has sent `ready`. */
  isReady(): boolean;
  /** Send a message; before `ready` the newest of each kind waits. */
  send(message: ToFrame<V>): void;
  /** Remove the frame and stop listening. */
  close(): void;
}

/** What the one listener needs to know about the frame a message came from. */
interface FrameEntry {
  readonly origin: string;
  readonly viewer: ViewerName;
  readonly rate: RateLimit;
  readonly receive: (data: unknown) => void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives each message of the window page to the frame it came from
 * - A message from a window that is no frame of this page, or from a frame
 *   with another origin, is dropped, and so is one over the pace
 *
 * @param event - a message that reached the window page
 * @example
 * Input: a message whose source is the window page itself
 * Output: the counter of foreign_source goes up by one, and no tab hears it
 */
function routeFrameMessage(event: MessageEvent): void {
  const entry =
    event.source === null ? undefined : frameEntryMap.get(event.source);
  if (entry === undefined) {
    noteRefusal("foreign_source", null, "fromFrame");
  } else if (event.origin !== entry.origin) {
    noteRefusal("foreign_origin", entry.viewer, "fromFrame");
  } else if (!entry.rate.allow(performance.now())) {
    noteRefusal("too_many_messages", entry.viewer, "fromFrame");
  } else {
    entry.receive(event.data);
  }
}

//////////////////////////////////////////////////////////////////////
// OPEN FRAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the frame element with its sandbox, its name, and no permission
 * - The look comes from a script, since the policy of the window page
 *   refuses a `style` attribute in HTML
 *
 * @param title - the name of the frame for a screen reader
 * @param address - what the frame loads
 * @returns an element that is not yet in the page
 * @example
 * Input: ofBuildElement("Markdown page", "folio-viewer://markdown/")
 * Output: an iframe with sandbox "allow-scripts allow-same-origin"
 */
function ofBuildElement(title: string, address: string): HTMLIFrameElement {
  const element = document.createElement("iframe");
  element.title = title;
  element.setAttribute("sandbox", FRAME_SANDBOX);
  element.setAttribute("allow", "");
  element.referrerPolicy = "no-referrer";
  element.style.display = "block";
  element.style.border = "0";
  element.style.width = "100%";
  element.style.height = "100%";
  element.src = address;
  return element;
}

/**
 * - Names a message for the queue before `ready`: its kind, and its id when
 *   it has one
 *
 * @param message - a message of the window page
 * @returns the key under which only the newest message waits
 * @example
 * Input: ofQueueKey({ kind: "show_image", id: 3 })
 * Output: "show_image:3"
 */
function ofQueueKey(message: { readonly kind: string }): string {
  return "id" in message && typeof message.id === "number"
    ? `${message.kind}:${String(message.id)}`
    : message.kind;
}

/**
 * - Makes the frame of a viewer on first use, and gives the tab its end
 * - The tab calls `close` when it goes away, since the module keeps the frame
 *   in its table until then
 *
 * @param options - the viewer, the element to put the frame in, its name, and
 *   the function that hears the messages of the frame
 * @returns the end of the tab
 * @throws a `RangeError` from `send` when a message does not pass the gate,
 *   and an `Error` when the end is closed
 * @example
 * Input: openFrame({ viewer: "markdown", container, title: "Page", onMessage })
 * Output: a TabEnd whose frame loads folio-viewer://markdown/
 */
export function openFrame<V extends ViewerName>(
  options: Readonly<OpenFrameOptions<V>>,
): TabEnd<V> {
  const { viewer, onMessage } = options;
  const place = options.place ?? placeOfFrame(viewer);
  const element = ofBuildElement(options.title, place.address);
  options.container.append(element);
  const frameWindow = element.contentWindow;
  if (frameWindow === null) {
    element.remove();
    throw new Error("the frame has no window");
  }
  const target = frameWindow;
  const waitingMap = new Map<string, ToFrame<V>>();
  let isReady = false;
  let isClosed = false;

  /** Send a message to the frame now, to its own origin only. */
  function ofPost(message: ToFrame<V>): void {
    target.postMessage(message, place.origin, transferListOf(message));
  }

  /** Judge a value that came from the frame, and pass on what the gate accepts. */
  function ofReceive(data: unknown): void {
    const checked = checkMessage(viewer, "fromFrame", data);
    if (checked.status === "refused") {
      noteRefusal(checked.refusal, viewer, "fromFrame");
    } else {
      if (checked.message.kind === "ready" && !isReady) {
        isReady = true;
        waitingMap.forEach((waiting) => {
          ofPost(waiting);
        });
        waitingMap.clear();
      }
      onMessage(checked.message);
    }
  }

  if (frameEntryMap.size === 0) {
    window.addEventListener("message", routeFrameMessage);
  }
  frameEntryMap.set(target, {
    origin: place.origin,
    viewer,
    rate: new RateLimit(RATE_MAX_COUNT, RATE_SPAN_MS),
    receive: ofReceive,
  });

  return {
    element,
    isReady: () => isReady,
    send: (message) => {
      if (isClosed) {
        throw new Error("the frame link is closed");
      }
      const checked = checkMessage(viewer, "toFrame", message);
      if (checked.status === "refused") {
        throw new RangeError(`the message was refused: ${checked.refusal}`);
      }
      if (isReady) {
        ofPost(message);
      } else {
        waitingMap.set(ofQueueKey(message), message);
      }
    },
    close: () => {
      isClosed = true;
      waitingMap.clear();
      frameEntryMap.delete(target);
      if (frameEntryMap.size === 0) {
        window.removeEventListener("message", routeFrameMessage);
      }
      element.remove();
    },
  };
}
