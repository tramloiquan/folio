//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How long one piece of idle work may take, in ms: about two frames. */
const IDLE_WORK_MS = 30;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The two functions of a page that run work while nothing else happens. */
export interface IdlePage {
  requestIdleCallback?: (run: (deadline: IdleDeadline) => void) => number;
  cancelIdleCallback?: (handle: number) => void;
}

//////////////////////////////////////////////////////////////////////
// ADD IDLE TIME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives a page `requestIdleCallback` where its browser has none, as in the web view of macOS
 * - CodeMirror colors the text ahead in idle time; without the function it works for 100 ms at a time, and a key waits that long
 *
 * @param page - the window, which keeps a function it already has
 * @example
 * Input: addIdleTime(window) in the web view of macOS
 * Output: window.requestIdleCallback runs a function soon, and gives it about 30 ms
 */
export function addIdleTime(page: IdlePage): void {
  if (page.requestIdleCallback === undefined) {
    page.requestIdleCallback = (run) =>
      Number(
        setTimeout(() => {
          const end = performance.now() + IDLE_WORK_MS;
          run({
            didTimeout: false,
            timeRemaining: () => Math.max(0, end - performance.now()),
          });
        }, 0),
      );
    page.cancelIdleCallback = (handle) => {
      clearTimeout(handle);
    };
  }
}

//////////////////////////////////////////////////////////////////////
// ENTRYPOINT
//////////////////////////////////////////////////////////////////////

// CodeMirror looks for the function while it loads. The build gives it a chunk of its own, which runs before the
// file that asks for it, so only the start page can be first: it loads every other part later
if (typeof window !== "undefined") {
  addIdleTime(window);
}
