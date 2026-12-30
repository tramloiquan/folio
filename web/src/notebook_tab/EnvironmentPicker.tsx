//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type {
  NotebookEnvironment,
  NotebookEnvironments,
} from "../bridge_client";
import { Button, Icon, useMenuClose } from "../controls";

import styles from "./EnvironmentPicker.module.css";
import { describeSearch, showFolder, showHiddenMarks } from "./notebook_words";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `EnvironmentPicker`. */
export interface EnvironmentPickerProps {
  /** Null before the first search has answered. */
  readonly environments: NotebookEnvironments | null;
  readonly rootName: string;
  readonly isSearching: boolean;
  readonly onPick: (folder: string) => void;
  readonly onSearchAgain: () => void;
  /** Called for `Escape` and for a click outside. */
  readonly onClose: () => void;
}

//////////////////////////////////////////////////////////////////////
// ENVIRONMENT PICKER COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the next row that can be picked, jumping over a broken one
 *
 * @param environments - the rows
 * @param from - the place to start from
 * @param step - 1 for down, -1 for up
 * @returns its place, or `from` when there is none that way
 * @example
 * Input: epStep([good, broken, good], 0, 1)
 * Output: 2
 */
function epStep(
  environments: readonly NotebookEnvironment[],
  from: number,
  step: 1 | -1,
): number {
  let index = from + step;
  while (environments[index]?.is_broken === true) {
    index += step;
  }
  return environments[index] === undefined ? from : index;
}

/**
 * - Draws the uv environments that the search found, nearest first, with
 *   Search again and the line that says where it looked
 * - The arrow keys move over the rows, `Enter` picks one, and `Escape` or a
 *   sign of `useMenuClose`, such as a click outside, closes the list
 *
 * @param props - the search, and what a choice does
 * @returns the list, under the chip that opened it
 * @example
 * Input: <EnvironmentPicker environments={two of them} rootName="research" ... />
 * Output: two rows, the used one with a tick
 */
export function EnvironmentPicker({
  environments,
  rootName,
  isSearching,
  onPick,
  onSearchAgain,
  onClose,
}: EnvironmentPickerProps): ReactNode {
  const rows = environments?.environment_list ?? [];
  const usedFolder = environments?.used_folder ?? null;
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      rows.findIndex(({ folder }) => folder === usedFolder),
    ),
  );

  // The chip beside the list is inside too, since it closes the list by itself
  const keepRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    keepRef.current = boxRef.current?.parentElement ?? null;
  });
  // A click into the frame of the cells reaches this page only as a lost focus
  useMenuClose(boxRef, onClose, keepRef);

  const rowCount = rows.length;
  useLayoutEffect(() => {
    const row = listRef.current?.children[index];
    const target =
      row instanceof HTMLElement
        ? row
        : boxRef.current?.querySelector<HTMLElement>("button");
    target?.focus();
  }, [index, rowCount]);

  /**
   * - Follows the keys of a list
   *
   * @param event - the key
   * @example
   * Input: ArrowDown on the first row
   * Output: the next row that can be picked has the focus
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const chosen = rows[index];
    const isInList = listRef.current?.contains(event.target as Node) === true;
    if (event.key === "Escape") {
      onClose();
    } else if (isInList && event.key === "ArrowDown") {
      setIndex(epStep(rows, index, 1));
    } else if (isInList && event.key === "ArrowUp") {
      setIndex(epStep(rows, index, -1));
    } else if (
      isInList &&
      (event.key === "Enter" || event.key === " ") &&
      chosen !== undefined &&
      !chosen.is_broken
    ) {
      onPick(chosen.folder);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div className={styles.picker} onKeyDown={handleKeyDown} ref={boxRef}>
      {rows.length === 0 ? null : (
        <div aria-label="Python environments" ref={listRef} role="listbox">
          {rows.map((row, place) => (
            <div
              aria-disabled={row.is_broken}
              aria-selected={row.folder === usedFolder}
              className={styles.row}
              key={row.folder}
              onClick={() => {
                if (!row.is_broken) {
                  onPick(row.folder);
                }
              }}
              role="option"
              tabIndex={place === index ? 0 : -1}
            >
              <span className={styles.tick}>
                {row.folder === usedFolder ? <Icon name="check" /> : null}
              </span>
              <span className={styles.name}>{showHiddenMarks(row.name)}</span>
              <span className={styles.version}>
                {row.is_broken ? "Python missing" : (row.python_version ?? "")}
              </span>
              <span className={styles.folder}>
                {showFolder(row.folder, rootName)}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className={styles.foot}>
        <Button
          isDisabled={isSearching}
          label={isSearching ? "Searching…" : "Search again"}
          onClick={onSearchAgain}
          variant="quiet"
        />
        <span role="status">
          {environments === null ? "" : describeSearch(environments, rootName)}
        </span>
      </div>
    </div>
  );
}
