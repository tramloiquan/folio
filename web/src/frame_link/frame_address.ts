//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ViewerName } from "./frame_messages";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The origin of the window page on both systems, which a frame checks in each message. */
export const WINDOW_ORIGIN = "tauri://localhost";

/** The scheme of every frame, which the policy of the window page names. */
const VIEWER_SCHEME = "folio-viewer";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The address a frame loads from, and the origin its messages must carry. */
export interface FramePlace {
  readonly address: string;
  readonly origin: string;
}

//////////////////////////////////////////////////////////////////////
// PLACE OF FRAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the address and the origin of the frame of a viewer
 * - A viewer is a host of its own under the scheme, so each frame has an
 *   origin of its own
 *
 * @param viewer - the viewer whose frame is meant
 * @returns the address to load and the origin that its messages carry
 * @example
 * Input: placeOfFrame("markdown")
 * Output: { address: "folio-viewer://markdown/", origin: "folio-viewer://markdown" }
 */
export function placeOfFrame(viewer: ViewerName): FramePlace {
  const origin = `${VIEWER_SCHEME}://${viewer}`;
  return { address: `${origin}/`, origin };
}
