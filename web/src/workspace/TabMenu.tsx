//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { Menu, type MenuPoint } from "../controls";

import { listClosable } from "./tab_order";
import type { OpenTab } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What an entry of the menu asks for. */
export type TabCommand =
  "pin" | "unpin" | "close_others" | "close_all" | "copy_path";

/** Props of `TabMenu`. */
export interface TabMenuProps {
  readonly tab: OpenTab;
  readonly tabList: readonly OpenTab[];
  /** The name of the tab, which names the menu. */
  readonly tabName: string;
  readonly anchor: MenuPoint;
  readonly onChoose: (command: TabCommand) => void;
  readonly onClose: () => void;
}

//////////////////////////////////////////////////////////////////////
// TAB MENU COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the menu of one tab: Pin or Unpin, Close Others, Close All, a line,
 *   and Copy Path
 * - Dims an entry that would do nothing: a close with nothing to close, and
 *   Copy Path for the terminal, which has no path
 *
 * @param props - the tab, all tabs, the name, the point, and the two handlers
 * @returns the menu
 * @example
 * Input: the only tab, a.py
 * Output: Pin, Close Others (dim), Close All, and Copy Path
 */
export function TabMenu({
  tab,
  tabList,
  tabName,
  anchor,
  onChoose,
  onClose,
}: TabMenuProps): ReactNode {
  const pin: TabCommand = tab.isPinned ? "unpin" : "pin";
  return (
    <Menu
      anchor={anchor}
      itemList={[
        { id: pin, label: tab.isPinned ? "Unpin" : "Pin" },
        {
          id: "close_others",
          label: "Close Others",
          isDisabled: listClosable(tabList, tab.id).length === 0,
        },
        {
          id: "close_all",
          label: "Close All",
          isDisabled: listClosable(tabList, null).length === 0,
        },
        {
          id: "copy_path",
          label: "Copy Path",
          isDisabled: tab.path === null,
          isSeparated: true,
        },
      ]}
      label={`Tab ${tabName}`}
      onChoose={(id) => {
        // The menu gives back only the ids of the items above
        onChoose(id as TabCommand);
      }}
      onClose={onClose}
    />
  );
}
