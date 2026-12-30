//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, useState } from "react";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The events a control passes to the element that wraps it and its name. */
export interface NameTipWrapProps {
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/** Whether the name shows, and the events that keep it so. */
export interface NameTipState {
  readonly isShown: boolean;
  readonly wrapProps: NameTipWrapProps;
}

//////////////////////////////////////////////////////////////////////
// USE NAME TIP HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Tracks the pointer and the focus over a control
 * - Hides the name on `Escape` until the pointer or the focus enters again
 *
 * @returns whether the name shows, and the events for the wrapping element
 * @example
 * Input: the pointer enters the wrapper, then `Escape` is pressed
 * Output: isShown is true, then false
 */
export function useNameTip(): NameTipState {
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [isDismissed, setIsDismissed] = useState(false);
  const isShown = (isHovered || isFocused) && !isDismissed;

  return {
    isShown,
    wrapProps: {
      onPointerEnter: () => {
        setIsHovered(true);
        setIsDismissed(false);
      },
      onPointerLeave: () => {
        setIsHovered(false);
      },
      onFocus: () => {
        setIsFocused(true);
        setIsDismissed(false);
      },
      onBlur: () => {
        setIsFocused(false);
      },
      onKeyDown: (event) => {
        if (event.key === "Escape" && isShown) {
          // The name closes first; a dialog around it stays open for this press
          event.preventDefault();
          event.stopPropagation();
          setIsDismissed(true);
        }
      },
    },
  };
}
