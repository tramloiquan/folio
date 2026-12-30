//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  FileIcon,
  Icon,
  IconButton,
  kindOfFile,
  Menu,
  type MenuPoint,
  menuPointBelow,
  Ribbon,
} from "../controls";
import type { SaveState } from "../editor";
import type { TerminalSession } from "../terminal";

import { isConnectionFailure } from "./state_words";
import { isFileTab } from "./tab_content";
import { nameTabs, showName, tabElementId, type TabName } from "./tab_names";
import { type TabCommand, TabMenu } from "./TabMenu";
import styles from "./TabStrip.module.css";
import type { FocusPlace, OpenTab } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `TabStrip`. */
export interface TabStripProps {
  readonly tabList: readonly OpenTab[];
  readonly activeId: number | null;
  /** Whether the server is gone, so a save that failed for it only waits. */
  readonly isConnectionLost: boolean;
  /** The id of the element that shows the open tab. */
  readonly panelId: string;
  readonly onActivate: (id: number, place: FocusPlace) => void;
  readonly onClose: (id: number, place: FocusPlace) => void;
  readonly onSetPinned: (id: number, isPinned: boolean) => void;
  readonly onCloseOthers: (id: number) => void;
  readonly onCloseAll: () => void;
  readonly onCopyPath: (id: number) => void;
}

/** Props of `TabStripItem`. */
interface TabStripItemProps {
  readonly tab: OpenTab;
  readonly tabName: TabName;
  readonly isActive: boolean;
  readonly isConnectionLost: boolean;
  readonly panelId: string;
  readonly onActivate: (id: number, place: FocusPlace) => void;
  readonly onClose: (id: number, place: FocusPlace) => void;
  readonly onSetPinned: (id: number, isPinned: boolean) => void;
  /** Opens the menu of the tab at the pointer. */
  readonly onMenu: (id: number, anchor: MenuPoint) => void;
}

//////////////////////////////////////////////////////////////////////
// TAB STRIP COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Says what the sign of a tab means
 *
 * @param saveState - the save state of the tab
 * @param isConnectionLost - whether the server is gone
 * @returns the words for a screen reader, or null when the tab has no sign
 * @example
 * Input: tsStateWords({ status: "waiting" }, false)
 * Output: "not saved yet"
 */
function tsStateWords(
  saveState: SaveState | null,
  isConnectionLost: boolean,
): string | null {
  let words: string | null = null;
  if (
    saveState?.status === "waiting" ||
    saveState?.status === "saving" ||
    (isConnectionLost && isConnectionFailure(saveState))
  ) {
    words = "not saved yet";
  } else if (
    saveState?.status === "conflict" ||
    saveState?.status === "failed"
  ) {
    words = "not saved, needs an answer";
  }
  return words;
}

/**
 * - Finds the session of the terminal tab, whose title names that tab
 *
 * @param tabList - the open tabs
 * @returns the session, or null without a terminal tab
 * @example
 * Input: tsFindSession([the tab of a.md, the terminal tab])
 * Output: the session of the terminal tab
 */
function tsFindSession(tabList: readonly OpenTab[]): TerminalSession | null {
  let session: TerminalSession | null = null;
  for (const { content } of tabList) {
    if (content.kind === "terminal") {
      session = content.session;
    }
  }
  return session;
}

/**
 * - Stands in for the subscription of a session while there is no terminal tab
 *
 * @returns what stops nothing
 * @example
 * Input: tsSubscribeNone()
 * Output: a function that does nothing
 */
function tsSubscribeNone(): () => void {
  return () => undefined;
}

/**
 * - Draws one tab: its name, its folder when the name is there twice, its sign,
 *   and a close button for the pointer, or the pin of a pinned tab, which unpins
 *   it
 *
 * @param props - the tab, its name, and what a click does
 * @returns the tab
 * @example
 * Input: loader.py with an edit that waits
 * Output: "loader.py", a dot, and an x
 */
function TabStripItem({
  tab,
  tabName,
  isActive,
  isConnectionLost,
  panelId,
  onActivate,
  onClose,
  onSetPinned,
  onMenu,
}: TabStripItemProps): ReactNode {
  const { id, path, saveState, isPinned } = tab;
  const words = tsStateWords(saveState, isConnectionLost);
  const title = path === null ? tabName.name : showName(path);
  const isProblem = words !== null && words !== "not saved yet";
  return (
    <div
      className={styles.item}
      data-active={isActive}
      data-pinned={isPinned}
      onAuxClick={(event) => {
        if (event.button === 1) {
          onClose(id, "lost");
        }
      }}
      onContextMenu={(event: MouseEvent<HTMLDivElement>) => {
        event.preventDefault();
        // The menu gives the keyboard back to the tab when it closes
        event.currentTarget.querySelector<HTMLElement>('[role="tab"]')?.focus();
        onMenu(id, { x: event.clientX, y: event.clientY });
      }}
      onMouseDown={(event) => {
        // The middle button would start to scroll the strip
        if (event.button === 1) {
          event.preventDefault();
        }
      }}
      role="presentation"
    >
      {isActive ? (
        <span className={styles.ribbon}>
          <Ribbon drops size="tab" />
        </span>
      ) : null}
      <div
        aria-controls={isActive ? panelId : undefined}
        aria-keyshortcuts={isPinned ? undefined : "Delete"}
        aria-selected={isActive}
        className={styles.tab}
        data-tab-id={id}
        id={tabElementId(panelId, id)}
        onClick={() => {
          onActivate(id, "text");
        }}
        role="tab"
        tabIndex={isActive ? 0 : -1}
        title={title}
      >
        {path === null ? (
          <Icon name="terminal" />
        ) : (
          <FileIcon kind={kindOfFile(path)} />
        )}
        <bdi className={styles.name}>{tabName.name}</bdi>
        {tabName.folder === null ? null : (
          <bdi className={styles.folder}>{tabName.folder}</bdi>
        )}
        {isPinned ? <span className={styles.hidden}>, pinned</span> : null}
        {words === null ? null : (
          <span className={styles.sign} data-problem={isProblem}>
            {isProblem ? (
              <Icon name="warning" />
            ) : (
              <span className={styles.dot} />
            )}
            <span className={styles.hidden}>, {words}</span>
          </span>
        )}
      </div>
      {/* A list of tabs may hold only tabs, so a screen reader hears of Delete instead */}
      <button
        aria-hidden="true"
        className={styles.close}
        onClick={() => {
          if (isPinned) {
            onSetPinned(id, false);
          } else {
            onClose(id, "lost");
          }
        }}
        tabIndex={-1}
        title={`${isPinned ? "Unpin" : "Close"} ${tabName.name}`}
        type="button"
      >
        <Icon name={isPinned ? "pin" : "close"} />
      </button>
    </div>
  );
}

/**
 * - Draws the open files as tabs that scroll when they do not fit, with a list
 *   button at the end then
 * - The strip is one stop of `Tab`; the arrow keys, `Home`, and `End` show
 *   another tab, and `Delete` closes one
 * - A right-click on a tab, or `Shift+F10` or the menu key on the focused one,
 *   opens its menu
 *
 * @param props - the tabs, the open one, and what shows, closes, and pins a tab
 * @returns the strip
 * @example
 * Input: tabs a.md and b.md with a.md open, then ArrowRight
 * Output: onActivate(id of b.md, "strip")
 */
export function TabStrip({
  tabList,
  activeId,
  isConnectionLost,
  panelId,
  onActivate,
  onClose,
  onSetPinned,
  onCloseOthers,
  onCloseAll,
  onCopyPath,
}: TabStripProps): ReactNode {
  const listRef = useRef<HTMLDivElement>(null);
  const [isCrowded, setIsCrowded] = useState(false);
  const [menuPoint, setMenuPoint] = useState<MenuPoint | null>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const [tabMenu, setTabMenu] = useState<{
    readonly id: number;
    readonly anchor: MenuPoint;
  } | null>(null);
  /** The tab that gets the keyboard back once its element has moved. */
  const refocusRef = useRef<number | null>(null);
  const session = tsFindSession(tabList);
  const terminalTitle = useSyncExternalStore(
    session?.subscribe ?? tsSubscribeNone,
    () => session?.getSnapshot().title ?? "",
  );
  const fileTabList = tabList.filter(isFileTab);
  const fileNameList = nameTabs(fileTabList.map((tab) => tab.path));
  const nameMap = new Map(
    fileTabList.map((tab, index) => [tab.id, fileNameList[index]]),
  );
  const nameList = tabList.map(
    (tab): TabName =>
      nameMap.get(tab.id) ?? { name: terminalTitle, folder: null },
  );
  const labelList = nameList.map(({ name, folder }) =>
    folder === null ? name : `${name} (${folder})`,
  );
  const labelText = labelList.join("\n");
  const activeIndex = tabList.findIndex((tab) => tab.id === activeId);
  const menuIndex = tabList.findIndex((tab) => tab.id === tabMenu?.id);
  const menuTab = tabList[menuIndex];

  // Follows the width of the window and of the names
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) {
      return undefined;
    }
    const measure = (): void => {
      setIsCrowded(list.scrollWidth > list.clientWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    measure();
    return () => {
      observer.disconnect();
    };
  }, [labelText]);

  useLayoutEffect(() => {
    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, activeIndex, isCrowded]);

  // A pin moves the element of a tab, which can take the focus from it
  useLayoutEffect(() => {
    if (refocusRef.current !== null) {
      document
        .getElementById(tabElementId(panelId, refocusRef.current))
        ?.focus();
      refocusRef.current = null;
    }
  }, [tabList, panelId]);

  /**
   * - Carries out the chosen entry of the menu of a tab
   *
   * @param id - the tab of the menu
   * @param command - the entry
   * @example
   * Input: handleChoose(2, "pin")
   * Output: the menu goes, and tab 2 is pinned with the keyboard on it
   */
  function handleChoose(id: number, command: TabCommand): void {
    setTabMenu(null);
    if (command === "pin" || command === "unpin") {
      refocusRef.current = id;
      onSetPinned(id, command === "pin");
    } else if (command === "close_others") {
      onCloseOthers(id);
    } else if (command === "close_all") {
      onCloseAll();
    } else {
      onCopyPath(id);
    }
  }

  /**
   * - Shows another tab, closes the one with the focus, or opens its menu
   *
   * @param event - the key press in the strip
   * @example
   * Input: End
   * Output: the last tab is open and has the focus
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const count = tabList.length;
    const nextMap: Partial<Record<string, number>> = {
      ArrowRight: (activeIndex + 1) % count,
      ArrowLeft: (activeIndex - 1 + count) % count,
      Home: 0,
      End: count - 1,
    };
    const isHeld = event.metaKey || event.ctrlKey || event.altKey;
    const next = tabList[nextMap[event.key] ?? -1];
    // A right-click leaves the focus on a tab that need not be the open one
    const focused =
      (event.target as Element).closest<HTMLElement>("[data-tab-id]") ?? null;
    const id = focused === null ? activeId : Number(focused.dataset.tabId);
    if (isHeld) {
      return;
    }
    if (next !== undefined) {
      event.preventDefault();
      onActivate(next.id, "strip");
    } else if (id === null) {
      return;
    } else if (
      event.key === "ContextMenu" ||
      (event.key === "F10" && event.shiftKey)
    ) {
      event.preventDefault();
      if (focused !== null) {
        setTabMenu({ id, anchor: menuPointBelow(focused) });
      }
    } else if (event.key === "Delete") {
      event.preventDefault();
      onClose(id, "strip");
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onActivate(id, "text");
    }
  }

  return (
    <div className={styles.strip}>
      <div
        aria-label="Open tabs"
        className={styles.list}
        onKeyDown={handleKeyDown}
        ref={listRef}
        role="tablist"
      >
        {tabList.map((tab, index) => (
          <TabStripItem
            isActive={tab.id === activeId}
            isConnectionLost={isConnectionLost}
            key={tab.id}
            onActivate={onActivate}
            onClose={onClose}
            onMenu={(id, anchor) => {
              setTabMenu({ id, anchor });
            }}
            onSetPinned={onSetPinned}
            panelId={panelId}
            tab={tab}
            tabName={nameList[index] ?? { name: terminalTitle, folder: null }}
          />
        ))}
      </div>
      {isCrowded ? (
        <IconButton
          iconName="chevron_down"
          name="All open tabs"
          onClick={() => {
            if (openerRef.current !== null) {
              setMenuPoint(menuPointBelow(openerRef.current));
            }
          }}
          ref={openerRef}
        />
      ) : null}
      {tabMenu === null || menuTab === undefined ? null : (
        <TabMenu
          anchor={tabMenu.anchor}
          onChoose={(command) => {
            handleChoose(tabMenu.id, command);
          }}
          onClose={() => {
            setTabMenu(null);
          }}
          tab={menuTab}
          tabList={tabList}
          tabName={labelList[menuIndex] ?? terminalTitle}
        />
      )}
      {menuPoint === null ? null : (
        <Menu
          anchor={menuPoint}
          itemList={tabList.map((tab, index) => ({
            id: String(tab.id),
            label: labelList[index] ?? terminalTitle,
          }))}
          label="All open tabs"
          onChoose={(id) => {
            setMenuPoint(null);
            onActivate(Number(id), "text");
          }}
          onClose={() => {
            setMenuPoint(null);
          }}
        />
      )}
    </div>
  );
}
