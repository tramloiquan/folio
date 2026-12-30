//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One command of a menu. */
export interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly isDisabled?: boolean;
  readonly isDanger?: boolean;
  /** Whether a line stands above the item, which parts it from those before. */
  readonly isSeparated?: boolean;
}

/** A point of the window, in CSS pixels from its top left corner. */
export interface MenuPoint {
  readonly x: number;
  readonly y: number;
}

//////////////////////////////////////////////////////////////////////
// MENU POINT BELOW FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the point under the left edge of an element, where a menu of that element opens
 *
 * @param element - the button or row that the menu belongs to
 * @returns the left edge and the bottom edge of the element
 * @example
 * Input: an element at left 100, bottom 140
 * Output: { x: 100, y: 140 }
 */
export function menuPointBelow(element: Element): MenuPoint {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom };
}
