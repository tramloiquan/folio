//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { logger as rootLogger } from "../sysconf";

import { startMarkdownFrame } from "./markdown_frame";

const logger = rootLogger.bind({ src: "src/markdown_frame/frame_main.ts" });

//////////////////////////////////////////////////////////////////////
// FRAME MAIN
//////////////////////////////////////////////////////////////////////

/**
 * - Starts the frame on this page once, and logs a start that failed
 * - Reads the origin of a test window page from the address in a development
 *   build only, so a built frame always trusts the window page of Folio
 *
 * @example
 * Input: the page folio-viewer://markdown/ inside the window page
 * Output: the frame runs, and the window page receives { kind: "ready" }
 */
function fmStart(): void {
  const root = document.querySelector<HTMLElement>(".folio-page");
  const windowOrigin = import.meta.env.DEV
    ? (new URLSearchParams(location.search).get("windowOrigin") ?? undefined)
    : undefined;
  try {
    if (root === null) {
      throw new Error("the page has no root");
    }
    startMarkdownFrame({ root, windowOrigin });
  } catch (error: unknown) {
    logger.error("frame_not_started", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

fmStart();
