//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";

import type { FolderTree } from "./folder_tree";
import { folderOfRow } from "./tree_menu";
import type { TreeRow } from "./tree_rows";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A shorter movement of a pressed pointer is a click. */
const DRAG_START_PX = 5;

/** The tree scrolls while a dragged entry is this close to its edge. */
const SCROLL_EDGE_PX = 24;

/** How far one movement of the pointer scrolls at an edge. */
const SCROLL_STEP_PX = 14;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The handlers of the tree box. */
export interface TreeDragHandlers {
  readonly onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerCancel: () => void;
  readonly onKeyDownCapture: (event: KeyboardEvent<HTMLDivElement>) => void;
}

/** What the hook gives the tree. */
export interface TreeDrag {
  /** The folder under the pointer that takes the dragged entry, or null. */
  readonly dropFolder: string | null;
  readonly handlers: TreeDragHandlers;
  /** Tells whether a click is the end of a drag, and so no click. */
  readonly takeClick: () => boolean;
}

/** A pointer that is down on a row. */
interface Press {
  readonly path: string;
  readonly x: number;
  readonly y: number;
  readonly pointerId: number;
  isDragging: boolean;
}

//////////////////////////////////////////////////////////////////////
// USE TREE DRAG HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the folder of the row under the pointer
 *
 * @param box - the tree box
 * @param rows - the rows of the tree
 * @param x - the pointer, from the left of the window
 * @param y - the pointer, from the top of the window
 * @returns the folder, the top for empty space, or null outside the tree
 * @example
 * Input: utdFolderAt(box, rows, x, y) over the file "src/a.ts"
 * Output: "src"
 */
function utdFolderAt(
  box: HTMLElement,
  rows: readonly TreeRow[],
  x: number,
  y: number,
): string | null {
  const element = document.elementFromPoint(x, y);
  if (element === null || !box.contains(element)) {
    return null;
  }
  const path = element.closest("[data-path]")?.getAttribute("data-path");
  return folderOfRow(rows.find((row) => row.path === path) ?? null);
}

/**
 * - Scrolls the box while the pointer is near its top or bottom edge
 *
 * @param box - the tree box
 * @param y - the pointer, from the top of the window
 * @example
 * Input: a pointer 10 px above the bottom edge
 * Output: the tree scrolls down by one step
 */
function utdScrollNearEdge(box: HTMLElement, y: number): void {
  const { top, bottom } = box.getBoundingClientRect();
  if (y < top + SCROLL_EDGE_PX) {
    box.scrollTop -= SCROLL_STEP_PX;
  } else if (y > bottom - SCROLL_EDGE_PX) {
    box.scrollTop += SCROLL_STEP_PX;
  }
}

/**
 * - Follows a press on a row until it is dropped on a folder, or given up
 * - Uses pointer events, since the window of the program keeps the drag events of a page
 * - `Escape` ends a drag and moves nothing
 *
 * @param tree - the tree that moves the entry
 * @param rows - the rows on the screen
 * @returns the folder that would take the entry, the handlers, and what tells a click apart
 * @example
 * Input: a press on "a.md", a movement onto "docs", and the release
 * Output: tree.move("a.md", "docs")
 */
export function useTreeDrag(
  tree: FolderTree,
  rows: readonly TreeRow[],
): TreeDrag {
  const pressRef = useRef<Press | null>(null);
  const isClickSpentRef = useRef(false);
  const [dropFolder, setDropFolder] = useState<string | null>(null);

  /**
   * - Forgets the press, and marks no folder
   *
   * @example
   * Input: handleEnd() in the middle of a drag
   * Output: no folder is marked, and a later release moves nothing
   */
  function handleEnd(): void {
    pressRef.current = null;
    setDropFolder(null);
  }

  return {
    dropFolder,
    takeClick: () => {
      const isSpent = isClickSpentRef.current;
      isClickSpentRef.current = false;
      return isSpent;
    },
    handlers: {
      onPointerDown: (event) => {
        isClickSpentRef.current = false;
        const element = (event.target as Element).closest("[data-path]");
        const path = element?.getAttribute("data-path");
        const row = rows.find((other) => other.path === path);
        const isField = event.target instanceof HTMLInputElement;
        if (event.button === 0 && row?.type === "entry" && !isField) {
          const { clientX: x, clientY: y, pointerId } = event;
          pressRef.current = {
            path: row.path,
            x,
            y,
            pointerId,
            isDragging: false,
          };
        }
      },
      onPointerMove: (event) => {
        const press = pressRef.current;
        if (press === null) {
          return;
        }
        const { clientX, clientY, currentTarget } = event;
        const distance = Math.hypot(clientX - press.x, clientY - press.y);
        if (!press.isDragging && distance >= DRAG_START_PX) {
          press.isDragging = true;
          currentTarget.setPointerCapture(press.pointerId);
        }
        if (press.isDragging) {
          utdScrollNearEdge(currentTarget, clientY);
          const folder = utdFolderAt(currentTarget, rows, clientX, clientY);
          const isTaken = folder !== null && tree.canMove(press.path, folder);
          setDropFolder(isTaken ? folder : null);
        }
      },
      onPointerUp: (event) => {
        const press = pressRef.current;
        if (press?.isDragging === true) {
          isClickSpentRef.current = true;
          const { clientX, clientY, currentTarget } = event;
          const folder = utdFolderAt(currentTarget, rows, clientX, clientY);
          if (folder !== null) {
            void tree.move(press.path, folder);
          }
        }
        handleEnd();
      },
      onPointerCancel: handleEnd,
      onKeyDownCapture: (event) => {
        if (event.key === "Escape" && pressRef.current?.isDragging === true) {
          event.preventDefault();
          event.stopPropagation();
          isClickSpentRef.current = true;
          handleEnd();
        }
      },
    },
  };
}
