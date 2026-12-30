//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type FileTab, isFileTab } from "./tab_content";
import type { OpenTab } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/**
 * How many pages and notebooks stay drawn behind the open tab: enough to go to
 * and fro between them, and few enough to keep the memory of a window small.
 */
const DRAWN_BEHIND_COUNT = 3;

/**
 * How many letters the files of those tabs hold together at most, for each kind.
 * A Markdown page is laid out as a whole, so one of 3,000 lines with formulas
 * takes about 200 MB, and no second one stays beside it. A notebook draws only
 * the cells near the screen, so one of the largest size may stay.
 */
const DRAWN_BEHIND_CHARS = { page: 200_000, notebook: 24_000_000 } as const;

//////////////////////////////////////////////////////////////////////
// LIST CLOSABLE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the tabs that a close of several takes: each unpinned one, but the one
 *   that stays
 *
 * @param tabList - the open tabs
 * @param keptId - the tab that stays, or null when none is named
 * @returns the tabs, in their order
 * @example
 * Input: tabs a (pinned), b, and c, with c kept
 * Output: b
 */
export function listClosable(
  tabList: readonly OpenTab[],
  keptId: number | null,
): OpenTab[] {
  return tabList.filter((tab) => !tab.isPinned && tab.id !== keptId);
}

//////////////////////////////////////////////////////////////////////
// FIND NEW PLACE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the place of a new tab: right of the open tab, and never before a
 *   pinned one
 *
 * @param tabList - the open tabs, with the pinned ones first
 * @param activeId - the open tab, or null when none is open
 * @returns the index at which the new tab goes
 * @example
 * Input: tabs a (pinned), b (pinned), and c, with a open
 * Output: 2
 */
export function findNewPlace(
  tabList: readonly OpenTab[],
  activeId: number | null,
): number {
  const index = tabList.findIndex((tab) => tab.id === activeId);
  const pinnedCount = tabList.filter((tab) => tab.isPinned).length;
  return Math.max(index === -1 ? tabList.length : index + 1, pinnedCount);
}

//////////////////////////////////////////////////////////////////////
// MOVE PINNED FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Pins or unpins a tab, and puts it right after the pinned ones
 *
 * @param tabList - the open tabs, with the pinned ones first
 * @param id - the tab
 * @param isPinned - pinned when true
 * @returns the tabs in their new order, or as they are when the tab is not there
 *   or is so already
 * @example
 * Input: tabs a (pinned), b, and c, with c pinned
 * Output: a, c (pinned), and b
 */
export function movePinned(
  tabList: readonly OpenTab[],
  id: number,
  isPinned: boolean,
): OpenTab[] {
  const moved = tabList.find((tab) => tab.id === id);
  if (moved === undefined || moved.isPinned === isPinned) {
    return [...tabList];
  }
  const others = tabList.filter((tab) => tab.id !== id);
  const pinnedCount = others.filter((tab) => tab.isPinned).length;
  return others.toSpliced(pinnedCount, 0, { ...moved, isPinned });
}

//////////////////////////////////////////////////////////////////////
// MOVE TO FRONT FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Puts a tab before the others in the order in which tabs were on the screen
 *
 * @param shownIds - the tabs, the one shown last first
 * @param id - the tab on the screen now
 * @returns the new order
 * @example
 * Input: moveToFront([3, 1, 2], 2)
 * Output: [2, 3, 1]
 */
export function moveToFront(shownIds: readonly number[], id: number): number[] {
  return [id, ...shownIds.filter((known) => known !== id)];
}

//////////////////////////////////////////////////////////////////////
// LIST DRAWN TABS FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the file tabs whose view is drawn: the open one, and behind it the
 *   pages and notebooks that were on the screen last, so going back to one
 *   shows it at once
 * - A plain text is drawn again within a moment, so it does not stay, and neither
 *   does a page whose file is too large beside the others
 * - The order is that of opening and never changes, since a frame that is moved
 *   in the page loads again
 *
 * @param tabList - the open tabs
 * @param activeId - the open tab, or null when none is open
 * @param shownIds - the tabs in the order in which they were on the screen, the
 *   last one first
 * @returns the tabs to draw; the view of a PDF or a terminal is not among them
 * @example
 * Input: tabs a.md, b.py, and c.ipynb, all shown before, with b.py open
 * Output: a.md, b.py, and c.ipynb
 */
export function listDrawnTabs(
  tabList: readonly OpenTab[],
  activeId: number | null,
  shownIds: readonly number[],
): FileTab[] {
  const room: Record<keyof typeof DRAWN_BEHIND_CHARS, number> = {
    ...DRAWN_BEHIND_CHARS,
  };
  const behindIds: number[] = [];
  for (const id of shownIds.filter((shown) => shown !== activeId)) {
    const content = tabList.find((tab) => tab.id === id)?.content;
    if (
      content?.kind === "text" &&
      (content.markdown !== null || content.notebook !== null)
    ) {
      const kind = content.markdown === null ? "notebook" : "page";
      const { textLength } = content.file;
      if (behindIds.length < DRAWN_BEHIND_COUNT && textLength <= room[kind]) {
        behindIds.push(id);
        room[kind] -= textLength;
      }
    }
  }
  return tabList
    .filter(isFileTab)
    .filter(
      ({ id, content }) =>
        content.kind !== "pdf" && (id === activeId || behindIds.includes(id)),
    )
    .sort((one, other) => one.id - other.id);
}
