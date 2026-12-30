//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { countRefusals, openFrameEnd } from "../../src/frame_link";

//////////////////////////////////////////////////////////////////////
// FRAME PROBE
//////////////////////////////////////////////////////////////////////

/** The origin of the window page that this probe trusts; the test passes its own. */
const windowOrigin =
  new URLSearchParams(location.search).get("windowOrigin") ?? undefined;

/**
 * - The end of a frame that answers each message of the window page in a way
 *   a test can read, and a way for a test to play a frame that was taken over
 * - `raw` makes the probe send a value to the window page as it is, `times`
 *   makes it send the value that often, and `ask` makes it report what its
 *   own gate refused
 */
const end = openFrameEnd({
  viewer: "markdown",
  windowOrigin,
  onMessage: (message) => {
    switch (message.kind) {
      case "show_markdown":
        end.send({ kind: "find_result", count: message.text.length, index: 0 });
        break;
      case "show_image":
        end.send({
          kind: "find_result",
          count: message.bytes.byteLength,
          index: 0,
        });
        break;
      case "get_body":
        end.send({ kind: "body", html: "<p>probe</p>" });
        break;
      case "image_missing":
      case "scroll_to_line":
      case "scroll_to_heading":
      case "find_text":
      case "set_font":
      case "set_page_light":
      case "set_contents":
      case "toggle_contents":
      case "set_open_entries":
        break;
    }
  },
});

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const data = event.data;
  if (typeof data !== "object" || data === null) {
    return;
  }
  if ("raw" in data) {
    const times =
      "times" in data && typeof data.times === "number" ? data.times : 1;
    for (let sent = 0; sent < times; sent += 1) {
      window.parent.postMessage(data.raw, "*");
    }
  } else if ("ask" in data && data.ask === "counts") {
    window.parent.postMessage({ probe: countRefusals() }, "*");
  } else if ("ask" in data && data.ask === "selfpost") {
    window.postMessage({ kind: "get_body" }, "*");
  }
});

// Tells the page that this probe is loaded, even when its end trusts no window
window.parent.postMessage({ loaded: true }, "*");
