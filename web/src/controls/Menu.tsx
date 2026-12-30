//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import styles from "./Menu.module.css";
import type { MenuItem, MenuPoint } from "./menu_types";
import { useFocusReturn } from "./useFocusReturn";
import { useMenuClose } from "./useMenuClose";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The space kept between a menu and the edge of the window, in px. */
const MENU_EDGE_GAP = 8;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `Menu`. */
export interface MenuProps {
  readonly label: string;
  readonly itemList: readonly MenuItem[];
  readonly anchor: MenuPoint;
  readonly onChoose: (id: string) => void;
  readonly onClose: () => void;
}

//////////////////////////////////////////////////////////////////////
// MENU COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the next enabled item from an index in a direction
 * - Wraps at the ends, and starts from the first or the last item when `from` is -1
 *
 * @param itemList - the items of the menu
 * @param from - the index to start from, or -1 for none
 * @param direction - 1 for down, -1 for up
 * @returns the index of the next enabled item, or -1 when none is enabled
 * @example
 * Input: items [open, delete (disabled), rename], from 0, direction 1
 * Output: 2
 */
function mnStep(
  itemList: readonly MenuItem[],
  from: number,
  direction: 1 | -1,
): number {
  const count = itemList.length;
  let found = -1;
  for (let offset = 1; offset <= count && found === -1; offset += 1) {
    const index = (((from + direction * offset) % count) + count) % count;
    if (itemList[index]?.isDisabled !== true) {
      found = index;
    }
  }
  return found;
}

/**
 * - Puts the menu at the anchor, moved in so the whole menu stays inside the window
 * - Opens upward when the room below is too small
 * - Sets the position from a script, because the window page allows no style written in HTML
 *
 * @param menu - the element of the menu
 * @param anchor - the point where the menu was asked for
 * @example
 * Input: a 160 by 120 px menu, anchor { x: 900, y: 700 } in a 1000 by 740 px window
 * Output: left 832, top 580
 */
function mnPlace(menu: HTMLElement, anchor: MenuPoint): void {
  const { width, height } = menu.getBoundingClientRect();
  const maxLeft = window.innerWidth - width - MENU_EDGE_GAP;
  const fitsBelow = anchor.y + height + MENU_EDGE_GAP <= window.innerHeight;
  const top = fitsBelow ? anchor.y : anchor.y - height;
  menu.style.setProperty(
    "left",
    `${String(Math.max(MENU_EDGE_GAP, Math.min(anchor.x, maxLeft)))}px`,
  );
  menu.style.setProperty("top", `${String(Math.max(MENU_EDGE_GAP, top))}px`);
}

/**
 * - Draws a list of commands at a point, in the page body, over a clear layer
 *   that covers the whole window, frames and the title strip too
 * - Starts with the focus on the first enabled item
 * - `ArrowDown`, `ArrowUp`, `Home`, and `End` move over the enabled items; `Enter` and `Space` choose
 * - `Escape`, `Tab`, and each sign of `useMenuClose` close it, and the focus
 *   goes back to where it was; the press that closes it does nothing else
 *
 * @param props - the name, the items, the point, and the two handlers
 * @returns the menu in a portal of the page body
 * @example
 * Input: items [Rename, Delete (danger)], anchor { x: 120, y: 80 }, then ArrowDown and Enter
 * Output: onChoose("delete") runs, with the focus back on the opener first
 */
export function Menu({
  label,
  itemList,
  anchor,
  onChoose,
  onClose,
}: MenuProps): ReactNode {
  const menuRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(() => mnStep(itemList, -1, 1));
  const returnFocus = useFocusReturn(menuRef);

  useLayoutEffect(() => {
    if (menuRef.current !== null) {
      mnPlace(menuRef.current, anchor);
    }
  }, [anchor]);

  useEffect(() => {
    menuRef.current
      ?.querySelectorAll<HTMLElement>('[role="menuitem"]')
      [activeIndex]?.focus();
    // Only the first draw moves the focus; the keys below move it themselves
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the keys focus the item they choose
  }, []);

  useMenuClose(menuRef, () => {
    returnFocus();
    onClose();
  });

  /**
   * - Moves the focus to an item and remembers it
   *
   * @param index - the item to reach, or -1 when no item is enabled
   * @example
   * Input: index 2
   * Output: the third item has the focus
   */
  function handleMove(index: number): void {
    if (index >= 0) {
      setActiveIndex(index);
      menuRef.current
        ?.querySelectorAll<HTMLElement>('[role="menuitem"]')
        [index]?.focus();
    }
  }

  /**
   * - Gives the focus back first, then tells the screen which command was chosen
   *
   * @param id - the id of the chosen item
   * @example
   * Input: id "delete"
   * Output: the opener has the focus, then onChoose("delete") runs
   */
  function handleChoose(id: string): void {
    returnFocus();
    onChoose(id);
  }

  /**
   * - Moves over the enabled items with the arrow keys, `Home`, and `End`
   * - Closes the menu on `Escape` and `Tab`
   *
   * @param event - the key press in the menu
   * @example
   * Input: ArrowDown on the first of three enabled items
   * Output: the second item has the focus
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "ArrowDown") {
      handleMove(mnStep(itemList, activeIndex, 1));
    } else if (event.key === "ArrowUp") {
      handleMove(mnStep(itemList, activeIndex, -1));
    } else if (event.key === "Home") {
      handleMove(mnStep(itemList, -1, 1));
    } else if (event.key === "End") {
      handleMove(mnStep(itemList, 0, -1));
    } else if (event.key === "Escape" || event.key === "Tab") {
      returnFocus();
      onClose();
    } else {
      return;
    }
    event.preventDefault();
  }

  return createPortal(
    <>
      {/* Takes the press that closes the menu, also over a frame or the title strip */}
      <div className={styles.layer} data-menu-layer="" />
      <div
        aria-label={label}
        className={styles.menu}
        onKeyDown={handleKeyDown}
        ref={menuRef}
        role="menu"
      >
        {itemList.map((item, index) => (
          <Fragment key={item.id}>
            {item.isSeparated === true ? (
              <div className={styles.line} role="separator" />
            ) : null}
            <button
              className={styles.item}
              data-danger={item.isDanger === true}
              disabled={item.isDisabled === true}
              onClick={() => {
                handleChoose(item.id);
              }}
              role="menuitem"
              tabIndex={index === activeIndex ? 0 : -1}
              type="button"
            >
              <span>{item.label}</span>
              {item.shortcut === undefined ? null : (
                <span className={styles.shortcut}>{item.shortcut}</span>
              )}
            </button>
          </Fragment>
        ))}
      </div>
    </>,
    document.body,
  );
}
