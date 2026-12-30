//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { MenuCommand } from "../bridge_client";
import {
  BookDrawing,
  Button,
  Icon,
  type IconName,
  KeyCap,
  NoticeBar,
} from "../controls";
import { FileTree } from "../file_tree";
import { readTabKey } from "../frame_link";
import { PdfView } from "../pdf_tab";
import { QuickOpen, SearchPanel } from "../search_panel";
import { TerminalView } from "../terminal";

import { FolderCover } from "./FolderCover";
import { LeaveQuestion } from "./LeaveQuestion";
import { PanelEdge, type PanelSize } from "./PanelEdge";
import { SidebarTabs } from "./SidebarTabs";
import { describeSaves, placeName } from "./state_words";
import { StatusBar } from "./StatusBar";
import { lastName, showName, tabElementId } from "./tab_names";
import { TabPanel } from "./TabPanel";
import { TabStrip } from "./TabStrip";
import { listDrawnTabs } from "./tab_order";
import { useWorkspace } from "./useWorkspace";
import type { Workspace } from "./workspace";
import type { SidebarView } from "./workspace_types";
import styles from "./WorkspaceScreen.module.css";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The width of the sidebar, in px. */
const SIDEBAR_WIDTH: PanelSize = { min: 200, max: 480, initial: 264 };

/** The three hints of a workspace with no tab: the command, its words, and its keys on macOS and elsewhere. */
const HINT_LIST: readonly {
  readonly command: MenuCommand;
  readonly name: string;
  readonly iconName: IconName;
  readonly mac: string;
  readonly other: string;
}[] = [
  {
    command: "go_to_file",
    name: "Go to File",
    iconName: "file_code",
    mac: "Cmd+P",
    other: "Ctrl+P",
  },
  {
    command: "search_in_folder",
    name: "Search in Folder",
    iconName: "search",
    mac: "Cmd+Shift+F",
    other: "Ctrl+Shift+F",
  },
  {
    command: "toggle_terminal",
    name: "Terminal",
    iconName: "terminal",
    mac: "Ctrl+`",
    other: "Ctrl+`",
  },
];

/** What could change a text of a locked screen. */
const BLOCKED_EVENT_LIST = ["keydown", "beforeinput", "paste", "cut", "drop"];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `WorkspaceScreen`. */
export interface WorkspaceScreenProps {
  readonly workspace: Workspace;
  /** Show the panel that logs in to the lost server again. */
  readonly onReconnect: () => void;
}

/** Props of `WorkspaceScreenHints`. */
interface WorkspaceScreenHintsProps {
  /** The id of the empty editor, by which the focus finds its first hint. */
  readonly id: string;
  /** Runs the command of a hint, as the menu would. */
  readonly onRun: (command: MenuCommand) => void;
}

/** Props of `WorkspaceScreenFocus`. */
interface WorkspaceScreenFocusProps {
  readonly workspace: Workspace;
  readonly panelId: string;
}

//////////////////////////////////////////////////////////////////////
// WORKSPACE SCREEN COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Puts the focus where the workspace asks: into the text, the PDF pages, or
 *   the shell, to the open tab, or only to a new place when the element that
 *   had it is gone
 * - After a close of several tabs, goes to the open tab, or to the first hint
 *   of the empty editor
 * - Never puts it into a rendered page, whose frame could use a click made elsewhere
 *
 * @param workspace - the workspace, whose snapshot holds the wish
 * @param panelId - the id of the element that shows the open tab
 * @example
 * Input: the wish "text" with a.py open
 * Output: the cursor is in the text of a.py
 */
function wssMoveFocus(workspace: Workspace, panelId: string): void {
  const { tabList, activeId, focusRequest, isSidebarShown, sidebarView } =
    workspace.getSnapshot();
  const { place } = focusRequest;
  const content = tabList.find((tab) => tab.id === activeId)?.content;
  const active = document.activeElement;
  const isLost = active === null || active === document.body;
  const isWanted = place === "text" || (place === "lost" && isLost);
  const text =
    (content?.kind === "text" &&
      content.markdown?.getSnapshot().mode !== "page") ||
    content?.kind === "excerpt"
      ? content.file
      : null;
  if (content?.kind === "text" && content.notebook !== null && isWanted) {
    content.notebook.focus();
  } else if (text !== null && isWanted) {
    text.focus();
  } else if (content?.kind === "pdf" && isWanted) {
    content.pdf.focusPages();
  } else if (content?.kind === "terminal" && isWanted) {
    content.session.focus();
  } else if (place === "strip" || place === "stays" || isLost) {
    const tab = document.getElementById(tabElementId(panelId, activeId));
    const hint = document
      .getElementById(`${panelId}-empty`)
      ?.querySelector("button");
    if (tab !== null) {
      tab.focus();
    } else if (place === "stays" && hint) {
      hint.focus();
    } else if (isSidebarShown) {
      if (sidebarView === "files") {
        workspace.tree.requestFocus();
      } else {
        workspace.search.requestFocus();
      }
    }
  }
}

/**
 * - Keeps every key and every edit away from the screen while Folio saves and leaves
 * - `inert` alone is not enough: WebKit goes on typing at the cursor of a text
 *   inside a shadow root
 *
 * @param root - the element of the screen
 * @returns what lets keys and edits in again
 * @example
 * Input: wssBlockInput(root), then a key with the cursor in a.py
 * Output: the text of a.py stays as it is
 */
function wssBlockInput(root: HTMLElement): () => void {
  const block = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  for (const name of BLOCKED_EVENT_LIST) {
    root.addEventListener(name, block, true);
  }
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  if (active instanceof HTMLElement) {
    // Also ends a composition, whose edits cannot be prevented
    active.blur();
  }
  return () => {
    for (const name of BLOCKED_EVENT_LIST) {
      root.removeEventListener(name, block, true);
    }
  };
}

/**
 * - Follows the wishes of the workspace to move the focus, and draws nothing
 * - Stands after the open file and appears with it, so it always runs once the
 *   text is ready to take the focus
 *
 * @param props - the workspace, and the id of the element that shows the open tab
 * @returns nothing to draw
 * @example
 * Input: activateTab(2, "text")
 * Output: the cursor is in the text of tab 2
 */
function WorkspaceScreenFocus({
  workspace,
  panelId,
}: WorkspaceScreenFocusProps): ReactNode {
  const { focusRequest } = useWorkspace(workspace);
  useLayoutEffect(() => {
    wssMoveFocus(workspace, panelId);
  }, [workspace, panelId, focusRequest]);
  return null;
}

/**
 * - Draws the empty editor while no file is open: the book drawing, the
 *   heading, and a card of three hints, each a button that runs its command
 *   and shows its keys as key caps
 *
 * @param props - the id of the area, and what a click on a hint does
 * @returns the drawing, the words, and a short list of buttons with their keys
 * @example
 * Input: <WorkspaceScreenHints id="p-empty" onRun={run} /> on macOS, then a click on Terminal
 * Output: "Go to File Cmd+P", "Search in Folder Cmd+Shift+F", and "Terminal Ctrl+`", and run("toggle_terminal")
 */
function WorkspaceScreenHints({
  id,
  onRun,
}: WorkspaceScreenHintsProps): ReactNode {
  const isMac = navigator.platform.startsWith("Mac");
  return (
    <div className={styles.hints} id={id}>
      <BookDrawing />
      <h2 className={styles.hintHeading}>Open a file to begin</h2>
      <p className={styles.hintLine}>
        Pick one in the tree, or use a shortcut.
      </p>
      <ul aria-label="Where to begin" className={styles.hintList}>
        {HINT_LIST.map((hint) => {
          const keys = isMac ? hint.mac : hint.other;
          return (
            <li key={hint.command}>
              <button
                aria-keyshortcuts={keys}
                className={styles.hint}
                onClick={() => {
                  onRun(hint.command);
                }}
                type="button"
              >
                <Icon name={hint.iconName} />
                <span className={styles.hintName}>{hint.name}</span>
                <span className={styles.keys}>
                  {keys.split("+").map((key) => (
                    <KeyCap key={key} keyName={key} />
                  ))}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * - Draws the open folder: the sidebar, the tabs, the open tab, and the status bar
 * - Keeps the view of every PDF tab and of the terminal tab, shown or not, so a
 *   file keeps its place and is not read again when its tab comes back, and the
 *   shell keeps its size, its output, and its scroll place
 * - While the connection to a server is lost, shows the bar that offers
 *   **Reconnect** above the tabs, and greys the tree
 * - Starts the workspace, so the edits of an earlier run come back
 * - Takes `Ctrl+Tab` and `Cmd+S`, which no menu carries, and looks for outside
 *   changes when the window gets the focus
 * - Draws the sidebar as two views, Files and Search, with both drawn so the
 *   tree and the results keep their places
 *
 * @param props - the workspace, and what a click on **Reconnect** does
 * @returns the screen, with the question before edits are lost over it
 * @example
 * Input: <WorkspaceScreen workspace={workspace} onReconnect={show} />, then a click on a.py
 * Output: a tab a.py with its text and the cursor in it
 */
export function WorkspaceScreen({
  workspace,
  onReconnect,
}: WorkspaceScreenProps): ReactNode {
  const {
    tabList,
    activeId,
    shownIds,
    isSidebarShown,
    sidebarView,
    isQuickOpenShown,
    isConnectionLost,
    isLocked,
    recoveryNotice,
    news,
    linkTarget,
  } = useWorkspace(workspace);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const filesId = `${panelId}-files`;
  const searchId = `${panelId}-search`;
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_WIDTH.initial);
  const [isDragged, setIsDragged] = useState(false);
  const { folder, tree } = workspace;
  const folderName = showName(lastName(folder.path));
  // A server folder says how its connection stands, and a local one its name
  const place =
    folder.host === null
      ? `This computer · ${folderName}`
      : `${placeName(folder)} · ${isConnectionLost ? "Connection lost" : "Connected"}`;
  const activeTab = tabList.find((tab) => tab.id === activeId);

  useEffect(() => {
    void workspace.start();
  }, [workspace]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    return isLocked && root !== null ? wssBlockInput(root) : undefined;
  }, [isLocked]);

  // The window hears these keys before the editor and the tree
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const step = readTabKey(event);
      if (step !== null) {
        event.preventDefault();
        event.stopPropagation();
        workspace.stepRecent(step);
      } else if (!event.ctrlKey) {
        workspace.endSteps();
      }
    };
    const handleKeyUp = (event: KeyboardEvent): void => {
      if (event.key === "Control") {
        workspace.endSteps();
      }
    };
    const handleBlur = (): void => {
      workspace.endSteps();
    };
    const handleFocus = (): void => {
      workspace.checkAll();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("focus", handleFocus);
    };
  }, [workspace]);

  // After the editor, which saves by itself and marks the key as used
  useEffect(() => {
    const isMac = navigator.platform.startsWith("Mac");
    const handleSaveKey = (event: KeyboardEvent): void => {
      const isCommand = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      const isSave =
        isCommand &&
        event.key.toLowerCase() === "s" &&
        !event.shiftKey &&
        !event.altKey;
      if (isSave && !event.defaultPrevented) {
        event.preventDefault();
        workspace.saveNow();
      }
    };
    window.addEventListener("keydown", handleSaveKey);
    return () => {
      window.removeEventListener("keydown", handleSaveKey);
    };
  }, [workspace]);

  return (
    <>
      <div
        className={styles.screen}
        data-dragged={isDragged}
        inert={isLocked}
        ref={rootRef}
      >
        <div className={styles.body}>
          {isSidebarShown ? (
            <>
              <aside
                aria-label="Sidebar"
                className={styles.sidebar}
                style={{ width: `${String(sidebarWidth)}px` }}
              >
                <FolderCover
                  folderName={folderName}
                  host={folder.host}
                  isConnectionLost={isConnectionLost}
                />
                <SidebarTabs
                  onChange={(view: SidebarView, isFocusMoved: boolean) => {
                    workspace.showSidebarView(view, isFocusMoved);
                  }}
                  panelIds={{ files: filesId, search: searchId }}
                  view={sidebarView}
                />
                <div
                  aria-labelledby={`${filesId}-tab`}
                  className={styles.tree}
                  data-lost={isConnectionLost}
                  hidden={sidebarView !== "files"}
                  id={filesId}
                  role="tabpanel"
                >
                  <FileTree
                    label={folderName}
                    onCopyPath={(path) => {
                      void workspace.copyEntryPath(path);
                    }}
                    onOpenFile={(path) => {
                      void workspace.openFile(path);
                    }}
                    tree={tree}
                  />
                </div>
                <div
                  aria-labelledby={`${searchId}-tab`}
                  className={styles.search}
                  hidden={sidebarView !== "search"}
                  id={searchId}
                  role="tabpanel"
                >
                  <SearchPanel
                    onLeave={() => {
                      workspace.returnFocus();
                    }}
                    onOpenResult={(path, lineNumber) => {
                      void workspace.openFileAtLine(path, lineNumber);
                    }}
                    session={workspace.search}
                  />
                </div>
              </aside>
              <PanelEdge
                label="Width of the sidebar"
                onChange={setSidebarWidth}
                onDragChange={setIsDragged}
                size={SIDEBAR_WIDTH}
                value={sidebarWidth}
              />
            </>
          ) : null}
          <main className={styles.main}>
            {isConnectionLost ? (
              <NoticeBar
                actionList={<Button label="Reconnect" onClick={onReconnect} />}
                message={`The connection to ${placeName(folder)} is lost. Your edits are kept here.`}
                tone="amber"
              />
            ) : null}
            {recoveryNotice === null ? null : (
              <NoticeBar
                actionList={
                  recoveryNotice.isRetryable ? (
                    <Button
                      label="Try again"
                      onClick={() => {
                        void workspace.start();
                      }}
                    />
                  ) : undefined
                }
                message={recoveryNotice.message}
                onDismiss={
                  recoveryNotice.isRetryable
                    ? undefined
                    : () => {
                        workspace.dismissRecovery();
                      }
                }
                tone="red"
              />
            )}
            {activeTab === undefined ? (
              <WorkspaceScreenHints
                id={`${panelId}-empty`}
                onRun={(command) => {
                  workspace.runCommand(command);
                }}
              />
            ) : (
              <>
                <TabStrip
                  activeId={activeId}
                  isConnectionLost={isConnectionLost}
                  onActivate={(id, place) => {
                    workspace.activateTab(id, place);
                  }}
                  onClose={(id, place) => {
                    void workspace.closeTab(id, place);
                  }}
                  onCloseAll={() => {
                    void workspace.closeAllTabs();
                  }}
                  onCloseOthers={(id) => {
                    void workspace.closeOtherTabs(id);
                  }}
                  onCopyPath={(id) => {
                    void workspace.copyPath(id);
                  }}
                  onSetPinned={(id, isPinned) => {
                    workspace.setPinned(id, isPinned);
                  }}
                  panelId={panelId}
                  tabList={tabList}
                />
                <div
                  aria-labelledby={tabElementId(panelId, activeTab.id)}
                  className={styles.panel}
                  id={panelId}
                  role="tabpanel"
                >
                  {listDrawnTabs(tabList, activeId, shownIds).map((tab) => (
                    <TabPanel
                      isShown={tab.id === activeId}
                      key={tab.id}
                      tab={tab}
                      workspace={workspace}
                    />
                  ))}
                  {tabList.map(({ id, content }) => {
                    const isShown = id === activeTab.id;
                    let view: ReactNode = null;
                    if (content.kind === "pdf") {
                      view = (
                        <PdfView isShown={isShown} key={id} tab={content.pdf} />
                      );
                    } else if (content.kind === "terminal") {
                      view = (
                        <TerminalView
                          isShown={isShown}
                          key={id}
                          session={content.session}
                        />
                      );
                    }
                    return view;
                  })}
                </div>
              </>
            )}
            <WorkspaceScreenFocus
              key={activeId}
              panelId={panelId}
              workspace={workspace}
            />
          </main>
        </div>
        <StatusBar
          folderPath={showName(folder.path)}
          isConnectionLost={isConnectionLost}
          linkTarget={linkTarget}
          news={news}
          onNewsHold={(isHeld) => {
            workspace.holdNews(isHeld);
          }}
          place={place}
          saves={describeSaves(
            tabList,
            activeId,
            isConnectionLost ? folder.host : null,
          )}
        />
      </div>
      {isQuickOpenShown ? (
        <QuickOpen
          onClose={() => {
            workspace.closeQuickOpen();
          }}
          onOpenFile={(path) => {
            void workspace.openFile(path);
          }}
          session={workspace.quickOpen}
        />
      ) : null}
      <LeaveQuestion workspace={workspace} />
    </>
  );
}
