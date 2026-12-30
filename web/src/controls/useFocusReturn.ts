//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type RefObject, useLayoutEffect, useState } from "react";

//////////////////////////////////////////////////////////////////////
// USE FOCUS RETURN HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Remembers the element that had the focus when a menu or a dialog first drew
 * - Gives it back when the menu or dialog goes away, unless the focus already moved to another place
 * - Returns a function that gives it back now, so a menu can do it before it hands a command on
 *
 * @param containerRef - the element of the menu or dialog
 * @returns a function that puts the focus back on the remembered element
 * @example
 * Input: a button has the focus, a menu opens, and the menu closes
 * Output: the button has the focus again
 */
export function useFocusReturn(
  containerRef: RefObject<HTMLElement | null>,
): () => void {
  const [returnFocus] = useState(() => {
    const opener = document.activeElement;
    return (): void => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  });

  useLayoutEffect(() => {
    const container = containerRef.current;
    return () => {
      const active = document.activeElement;
      const isInside = container?.contains(active) ?? false;
      if (isInside || active === null || active === document.body) {
        returnFocus();
      }
    };
  }, [containerRef, returnFocus]);

  return returnFocus;
}
