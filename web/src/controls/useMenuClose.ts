//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type RefObject, useEffect, useEffectEvent } from "react";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The events of the press that closed a menu, which then reach nothing else. */
const SWALLOWED_EVENT_LIST = [
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
  "auxclick",
  "dblclick",
  "contextmenu",
] as const;

/** The longest a press may take before its events reach the page again, in ms. */
const SWALLOW_LIMIT_MS = 3000;

//////////////////////////////////////////////////////////////////////
// MENU CLOSE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Keeps the rest of one press of the mouse away from the page: its release,
 *   its click, and its right-click
 * - Calls `onRelease` at the release, so the menu and its layer stay under the
 *   pointer for the whole press and a frame below hears none of it
 * - Ends once the click that follows the release has passed, and after
 *   `SWALLOW_LIMIT_MS` at the latest
 *
 * @param target - the window of the page
 * @param onRelease - closes the menu
 * @example
 * Input: mcSwallowPress(window, close) at the press on a row of the tree
 * Output: close() runs at the release, the row hears no click, and the next press reaches it again
 */
function mcSwallowPress(target: Window, onRelease: () => void): void {
  let isOver = false;
  const stop = (): void => {
    for (const name of SWALLOWED_EVENT_LIST) {
      target.removeEventListener(name, handleEvent, true);
    }
    if (!isOver) {
      isOver = true;
      onRelease();
    }
  };
  const handleEvent = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "pointerup" && !isOver) {
      isOver = true;
      onRelease();
      target.setTimeout(stop, 0);
    }
  };
  for (const name of SWALLOWED_EVENT_LIST) {
    target.addEventListener(name, handleEvent, true);
  }
  target.setTimeout(stop, SWALLOW_LIMIT_MS);
}

/**
 * - Closes an open menu or list at each sign that the operator left it: a press
 *   or a right-click outside it, a scroll by the wheel or the trackpad outside it, `Escape` with
 *   the focus outside it, the window losing the focus to a frame, another window,
 *   or another program, the page being hidden, as Hide Folio does, and a change
 *   of the window's size
 * - **The press that closes it does nothing else**: its click and its
 *   right-click reach no part of the page, and its default is stopped; the
 *   menu closes at the release of that press
 * - A press inside the box, or inside the part that `keepRef` names, such as
 *   the button that opened it, is left alone
 *
 * @param boxRef - the menu or list
 * @param onClose - closes it
 * @param keepRef - a part around the box whose presses count as inside, or null
 * @example
 * Input: useMenuClose(menuRef, close, null), then a click on a row of the tree
 * Output: close() runs, and the row is not opened
 */
export function useMenuClose(
  boxRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  keepRef: RefObject<HTMLElement | null> | null = null,
): void {
  const close = useEffectEvent(onClose);
  const isOutside = useEffectEvent((target: EventTarget | null): boolean => {
    const inside = keepRef?.current ?? boxRef.current;
    return !(target instanceof Node && inside?.contains(target) === true);
  });

  useEffect(() => {
    const handlePress = (event: PointerEvent): void => {
      if (isOutside(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        mcSwallowPress(window, close);
      }
    };
    // Only the operator's wheel counts: a program that prints scrolls the terminal too
    const handleWheel = (event: Event): void => {
      if (isOutside(event.target)) {
        close();
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && isOutside(document.activeElement)) {
        close();
      }
    };
    const handleLeave = (): void => {
      close();
    };
    // Hiding the program takes no focus from the page, but hides it
    const handleVisibility = (): void => {
      if (document.visibilityState === "hidden") {
        close();
      }
    };
    window.addEventListener("pointerdown", handlePress, true);
    window.addEventListener("wheel", handleWheel, {
      capture: true,
      passive: true,
    });
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleLeave);
    window.addEventListener("resize", handleLeave);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("pointerdown", handlePress, true);
      window.removeEventListener("wheel", handleWheel, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleLeave);
      window.removeEventListener("resize", handleLeave);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);
}
