//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { logger as rootLogger } from "../sysconf";

import { startContentsFrame } from "./contents_frame";

const logger = rootLogger.bind({ src: "src/notebook_frame/contents_main.ts" });

//////////////////////////////////////////////////////////////////////
// CONTENTS MAIN
//////////////////////////////////////////////////////////////////////

/**
 * - Starts the contents on this page once, and logs a start that failed
 * - Reads the origin of a test window page from the address in a development
 *   build only, so a built frame always trusts the window page of Folio
 *
 * @example
 * Input: the page folio-viewer://contents/ inside the window page
 * Output: the contents run, and the window page receives { kind: "ready" }
 */
function cmStart(): void {
  const root = document.querySelector<HTMLElement>(".contents-root");
  const windowOrigin = import.meta.env.DEV
    ? (new URLSearchParams(location.search).get("windowOrigin") ?? undefined)
    : undefined;
  try {
    if (root === null) {
      throw new Error("the page has no root");
    }
    startContentsFrame({ root, windowOrigin });
  } catch (error: unknown) {
    logger.error("contents_not_started", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

cmStart();
