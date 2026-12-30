//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, type ReactNode, useRef } from "react";

import styles from "./SidebarTabs.module.css";
import type { SidebarView } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The views in the order of their tabs, with the words of each tab. */
const VIEW_LIST: readonly {
  readonly view: SidebarView;
  readonly name: string;
}[] = [
  { view: "files", name: "Files" },
  { view: "search", name: "Search" },
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `SidebarTabs`. */
export interface SidebarTabsProps {
  readonly view: SidebarView;
  /** The id of the element that holds each view, which the tab names. */
  readonly panelIds: Readonly<Record<SidebarView, string>>;
  /** Called for a choice; a click also asks for the keyboard in the view, and an arrow key leaves it on the tab. */
  readonly onChange: (view: SidebarView, isFocusMoved: boolean) => void;
}

//////////////////////////////////////////////////////////////////////
// SIDEBAR TABS COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws **Files** and **Search** as two tabs of one row, as high as the tab strip
 * - The row is one stop of `Tab`; the arrow keys, `Home`, and `End` choose the other view
 * - A click gives the keyboard to the chosen view, so a click on Search and typing are all a search takes
 *
 * @param props - the open view, the ids of the views, and what a choice does
 * @returns the row of two tabs
 * @example
 * Input: <SidebarTabs view="files" ... />, then ArrowRight
 * Output: onChange("search"), and the tab Search has the keyboard
 */
export function SidebarTabs({
  view,
  panelIds,
  onChange,
}: SidebarTabsProps): ReactNode {
  const listRef = useRef<HTMLDivElement>(null);

  /**
   * - Chooses the other view and gives it the keyboard
   *
   * @param event - the key press in the row
   * @example
   * Input: End
   * Output: the Search tab is open and has the keyboard
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const index = VIEW_LIST.findIndex((entry) => entry.view === view);
    const count = VIEW_LIST.length;
    const nextMap: Partial<Record<string, number>> = {
      ArrowRight: (index + 1) % count,
      ArrowLeft: (index - 1 + count) % count,
      Home: 0,
      End: count - 1,
    };
    const next = VIEW_LIST[nextMap[event.key] ?? -1];
    if (
      next !== undefined &&
      !(event.metaKey || event.ctrlKey || event.altKey)
    ) {
      event.preventDefault();
      onChange(next.view, false);
      listRef.current
        ?.querySelector<HTMLElement>(`[data-view="${next.view}"]`)
        ?.focus();
    }
  }

  return (
    <div
      aria-label="Sidebar views"
      className={styles.row}
      onKeyDown={handleKeyDown}
      ref={listRef}
      role="tablist"
    >
      {VIEW_LIST.map((entry) => (
        <button
          aria-controls={panelIds[entry.view]}
          aria-selected={entry.view === view}
          className={styles.tab}
          data-view={entry.view}
          id={`${panelIds[entry.view]}-tab`}
          key={entry.view}
          onClick={() => {
            onChange(entry.view, true);
          }}
          role="tab"
          tabIndex={entry.view === view ? 0 : -1}
          type="button"
        >
          {entry.name}
        </button>
      ))}
    </div>
  );
}
