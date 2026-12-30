//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";

import {
  ConfirmDialog,
  Menu,
  type MenuPoint,
  menuPointBelow,
} from "../controls";
import styles from "./FileTree.module.css";
import { FileTreeRow } from "./FileTreeRow";
import type { FolderTree } from "./folder_tree";
import {
  findByPrefix,
  type TreeAction,
  type TreeCommand,
  treeKeyAction,
  treeKeyCommand,
} from "./tree_keys";
import { folderOfRow, pathOfRow, treeMenuItems } from "./tree_menu";
import type { TreeRow } from "./tree_rows";
import { removalWords } from "./tree_words";
import { useFolderTree } from "./useFolderTree";
import { useTreeDrag } from "./useTreeDrag";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The height of a row, which `FileTree.module.css` sets too. */
const ROW_HEIGHT_REM = 1.625;

/** Rows drawn above and below the view, so a fast scroll shows no gap. */
const SPARE_ROW_COUNT = 10;

/** A longer pause than this starts a new name when letters are typed. */
const TYPE_PAUSE_MS = 500;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `FileTree`. */
export interface FileTreeProps {
  readonly tree: FolderTree;
  /** The name of the tree for a screen reader, such as the folder name. */
  readonly label: string;
  readonly onOpenFile: (path: string) => void;
  /** Puts the full path of an entry on the clipboard; "" is the open folder. */
  readonly onCopyPath: (path: string) => void;
}

/** The open menu: its row, or null for the empty space, and its place. */
interface OpenMenu {
  readonly row: TreeRow | null;
  readonly anchor: MenuPoint;
}

//////////////////////////////////////////////////////////////////////
// FILE TREE COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the open folder as a tree that fills its box and scrolls inside it
 * - Draws only the rows in view and the focused one, so a large folder stays smooth
 * - A click or `Enter` opens a file or folder; arrows, `Home`, `End`, `PageUp`,
 *   `PageDown`, and typed letters move; the whole tree is one stop of `Tab`
 * - A right-click or `Shift+F10` opens the menu of a row; a row also moves by dragging
 * - Asks before a delete
 * - A right-click on a field opens nothing, as anywhere outside the tree's rows
 *
 * @param props - the tree, its name, what opens a file, and what copies a path
 * @returns the tree
 * @example
 * Input: <FileTree tree={tree} label="notes" onOpenFile={open} />, then a click on "a.md"
 * Output: onOpenFile("a.md")
 */
export function FileTree({
  tree,
  label,
  onOpenFile,
  onCopyPath,
}: FileTreeProps): ReactNode {
  const snapshot = useFolderTree(tree);
  const { rows, selectedPath, focusPath, isFocusAsked, errorText } = snapshot;
  const { naming, cutPath, removal } = snapshot;
  const drag = useTreeDrag(tree, rows);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const hasFocusRef = useRef(false);
  const typedRef = useRef({ text: "", time: 0 });
  /** Counts the moves by key, so each one is scrolled to and focused once. */
  const [moveCount, setMoveCount] = useState(0);
  const servedMoveRef = useRef(0);
  const [view, setView] = useState({ top: 0, height: 0 });
  const rowHeight =
    ROW_HEIGHT_REM *
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const foundIndex = rows.findIndex((row) => row.path === focusPath);
  const focusIndex = Math.max(0, foundIndex);
  const first = Math.max(0, Math.floor(view.top / rowHeight) - SPARE_ROW_COUNT);
  const end = Math.min(
    rows.length,
    Math.ceil((view.top + view.height) / rowHeight) + SPARE_ROW_COUNT,
  );
  const drawn = Array.from(
    { length: Math.max(0, end - first) },
    (_, offset) => first + offset,
  );
  const namingIndex = rows.findIndex((row) =>
    naming?.type === "rename" ? row.path === naming.path : row.type === "draft",
  );
  // The focused row and an open field stay in the page when they scroll away
  for (const kept of [focusIndex, namingIndex]) {
    if (kept >= 0 && kept < rows.length && !drawn.includes(kept)) {
      drawn.push(kept);
    }
  }
  drawn.sort((left, right) => left - right);
  const namingKey =
    naming === null
      ? null
      : naming.type === "rename"
        ? naming.path
        : `${naming.folderPath}\0${naming.kind}`;

  useEffect(() => {
    void tree.load();
  }, [tree]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box === null) {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      setView({ top: box.scrollTop, height: box.clientHeight });
    });
    observer.observe(box);
    return () => {
      observer.disconnect();
    };
  }, []);

  // A field that opens out of view is scrolled to
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box !== null && namingKey !== null && namingIndex >= 0) {
      const top = namingIndex * rowHeight;
      box.scrollTop = Math.max(
        top + rowHeight - box.clientHeight,
        Math.min(box.scrollTop, top),
      );
    }
    // Only a field that appears scrolls; the operator scrolls freely after that
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key names the field
  }, [namingKey]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const isMoving = isFocusAsked || moveCount > servedMoveRef.current;
    // A row that left the page took the keyboard with it
    const isLost =
      hasFocusRef.current && box?.contains(document.activeElement) === false;
    if (box === null || rows.length === 0 || (!isMoving && !isLost)) {
      return;
    }
    servedMoveRef.current = moveCount;
    if (isMoving) {
      const top = focusIndex * rowHeight;
      box.scrollTop = Math.max(
        top + rowHeight - box.clientHeight,
        Math.min(box.scrollTop, top),
      );
    }
    box
      .querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')
      ?.focus({ preventScroll: true });
    if (isFocusAsked) {
      tree.focusTaken();
    }
  });

  /**
   * - Carries out what a click or a key asked for
   *
   * @param action - the action
   * @example
   * Input: { type: "toggle", path: "src" }
   * Output: src opens or closes
   */
  function handleAction(action: TreeAction): void {
    if (action.type === "focus") {
      const row = rows[action.index];
      if (row !== undefined) {
        tree.focus(row.path);
        setMoveCount((count) => count + 1);
      }
    } else if (action.type === "toggle") {
      void tree.toggle(action.path);
    } else if (action.type === "reload") {
      void tree.refresh();
    } else {
      tree.select(action.path);
      onOpenFile(action.path);
    }
  }

  /**
   * - Chooses the clicked row, then opens it
   *
   * @param row - the clicked row
   * @example
   * Input: a click on the folder "src"
   * Output: src is chosen and opens
   */
  function handlePress(row: TreeRow): void {
    // The click that ends a drag, or falls on an open field, chooses nothing
    if (drag.takeClick() || row.type === "draft" || namingKey === row.path) {
      return;
    }
    tree.focus(row.path);
    if (row.type === "entry") {
      tree.select(row.path);
      handleAction({
        type: row.kind === "folder" ? "toggle" : "open",
        path: row.path,
      });
    } else if (row.isError) {
      handleAction({ type: "reload" });
    }
  }

  /**
   * - Makes or renames with the typed name, and opens a file that was made
   *
   * @example
   * Input: Enter in the field of a new file
   * Output: the file is made and opens in a tab
   */
  function handleCommit(): void {
    void tree.commitName().then((path) => {
      if (path !== null) {
        onOpenFile(path);
      }
    });
  }

  /**
   * - Carries out the file action of a key on the focused row
   *
   * @param command - the action
   * @example
   * Input: handleCommand("rename") with "a.md" focused
   * Output: the row of a.md holds a field
   */
  function handleCommand(command: TreeCommand): void {
    const row = rows[focusIndex] ?? null;
    const isEntry = row?.type === "entry";
    if (command === "paste") {
      void tree.paste(folderOfRow(row));
    } else if (command === "menu") {
      const element = boxRef.current?.querySelector(
        '[role="treeitem"][tabindex="0"]',
      );
      const box = element ?? boxRef.current;
      if (box !== null) {
        setMenu({ row, anchor: menuPointBelow(box) });
      }
    } else if (isEntry && command === "rename") {
      void tree.startRename(row.path);
    } else if (isEntry && command === "delete") {
      void tree.askDelete(row.path);
    } else if (isEntry) {
      tree.cut(row.path);
    }
  }

  /**
   * - Opens the menu of the row under the pointer, or of the empty space
   *
   * @param event - the right-click
   * @example
   * Input: a right-click on "a.md"
   * Output: the menu of a.md at the pointer
   */
  function handleContextMenu(event: MouseEvent<HTMLDivElement>): void {
    // A field opens no menu, and keeps its text as it is
    if (event.target instanceof HTMLInputElement) {
      return;
    }
    event.preventDefault();
    const element = (event.target as Element).closest<HTMLElement>(
      "[data-path]",
    );
    const path = element?.getAttribute("data-path");
    const row = rows.find((other) => other.path === path) ?? null;
    // The menu gives the keyboard back to the row when it closes
    element?.focus();
    setMenu({ row, anchor: { x: event.clientX, y: event.clientY } });
  }

  /**
   * - Carries out the chosen item of the menu
   *
   * @param id - the item
   * @param row - the row of the menu, or null for the empty space
   * @example
   * Input: handleChoose("new_file", the row of the folder "src")
   * Output: an empty field in src
   */
  function handleChoose(id: string, row: TreeRow | null): void {
    setMenu(null);
    const folder = folderOfRow(row);
    const path = row?.path ?? "";
    const actionMap: Partial<Record<string, () => unknown>> = {
      new_file: () => tree.startNew("file", folder),
      new_folder: () => tree.startNew("folder", folder),
      new_file_top: () => tree.startNew("file", ""),
      new_folder_top: () => tree.startNew("folder", ""),
      rename: () => tree.startRename(path),
      cut: () => {
        tree.cut(path);
      },
      paste: () => tree.paste(folder),
      paste_top: () => tree.paste(""),
      delete: () => tree.askDelete(path),
      copy_path: () => {
        onCopyPath(pathOfRow(row));
      },
    };
    void actionMap[id]?.();
  }

  /**
   * - Turns a key into an action, or into a jump to a typed name
   * - Leaves every press with `Cmd`, `Ctrl`, or `Alt` to the window
   *
   * @param event - the key press
   * @example
   * Input: ArrowDown on the first row
   * Output: the second row has the focus
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    // The keys of a field are its own
    if (event.target instanceof HTMLInputElement) {
      return;
    }
    const command = treeKeyCommand(event);
    if (command !== null) {
      event.preventDefault();
      handleCommand(command);
      return;
    }
    if (event.key === "Escape" && cutPath !== null) {
      event.preventDefault();
      tree.cut(null);
      return;
    }
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.nativeEvent.isComposing
    ) {
      return;
    }
    const pageSize = Math.max(1, Math.floor(view.height / rowHeight) - 1);
    const typed = typedRef.current;
    const isTyping = event.timeStamp - typed.time < TYPE_PAUSE_MS;
    let action = treeKeyAction(rows, focusIndex, event.key, pageSize);
    // A space inside a name belongs to the typed letters
    if (event.key.length === 1 && (event.key !== " " || isTyping)) {
      typed.text = isTyping ? typed.text + event.key : event.key;
      typed.time = event.timeStamp;
      const index = findByPrefix(rows, focusIndex, typed.text);
      action = index === -1 ? null : { type: "focus", index };
    } else if (action === null && !event.key.startsWith("Arrow")) {
      return;
    }
    event.preventDefault();
    if (action !== null) {
      handleAction(action);
    }
  }

  /**
   * - Notes that the keyboard left the tree
   * - A row that is removed also blurs, so the check waits until the page is drawn
   *
   * @param event - the blur of a row
   * @example
   * Input: Tab out of the tree
   * Output: a later change of the folder does not take the keyboard back
   */
  function handleBlur(event: FocusEvent<HTMLDivElement>): void {
    const { target, currentTarget } = event;
    queueMicrotask(() => {
      if (
        target.isConnected &&
        !currentTarget.contains(document.activeElement)
      ) {
        hasFocusRef.current = false;
      }
    });
  }

  return (
    <>
      <div
        aria-label={label}
        className={styles.tree}
        data-drop={drag.dropFolder === "" || undefined}
        onBlur={handleBlur}
        onContextMenu={handleContextMenu}
        onFocus={(event) => {
          hasFocusRef.current = true;
          const { path } = (event.target as HTMLElement).dataset;
          if (path !== undefined) {
            tree.focus(path);
          }
        }}
        onKeyDown={handleKeyDown}
        {...drag.handlers}
        onScroll={(event) => {
          const { scrollTop, clientHeight } = event.currentTarget;
          setView({ top: scrollTop, height: clientHeight });
        }}
        ref={boxRef}
        role="tree"
        // The rows take the focus; the scroll box itself is no stop of Tab
        tabIndex={-1}
      >
        <div
          className={styles.sheet}
          role="presentation"
          style={{ height: `${String(rows.length * rowHeight)}px` }}
        >
          {drawn.map((index) => {
            const row = rows[index];
            const isNamed = index === namingIndex && naming !== null;
            return row === undefined ? null : (
              <FileTreeRow
                isCut={row.type === "entry" && row.path === cutPath}
                isDropTarget={
                  row.type === "entry" &&
                  row.kind === "folder" &&
                  row.path === drag.dropFolder
                }
                isFocusTarget={index === focusIndex && row.type !== "draft"}
                isSelected={row.path === selectedPath}
                key={row.path}
                naming={isNamed ? naming : null}
                onCommit={handleCommit}
                onPress={handlePress}
                row={row}
                top={index * rowHeight}
                tree={tree}
              />
            );
          })}
        </div>
      </div>
      <p className={styles.hidden} role="status">
        {errorText}
      </p>
      {menu === null ? null : (
        <Menu
          anchor={menu.anchor}
          itemList={treeMenuItems({
            rows,
            row: menu.row,
            canPaste: (folderPath) => tree.canMove(cutPath, folderPath),
          })}
          label="File actions"
          onChoose={(id) => {
            handleChoose(id, menu.row);
          }}
          onClose={() => {
            setMenu(null);
          }}
        />
      )}
      {removal === null ? null : (
        <ConfirmDialog
          {...removalWords(removal)}
          cancelLabel="Cancel"
          confirmLabel="Delete"
          isDanger
          onCancel={() => {
            tree.cancelDelete();
          }}
          onConfirm={() => {
            void tree.confirmDelete();
          }}
        />
      )}
    </>
  );
}
