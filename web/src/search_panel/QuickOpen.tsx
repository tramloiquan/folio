//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from "react";

import { Dialog, FileIcon, Icon, kindOfFile } from "../controls";
import styles from "./QuickOpen.module.css";
import type { QuickOpenSession, QuickOpenSnapshot } from "./quick_open_session";
import { markText } from "./text_marks";
import { useQuickOpenSession } from "./useQuickOpenSession";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `QuickOpen`. */
export interface QuickOpenProps {
  readonly session: QuickOpenSession;
  /** Called for Enter or a click on a row, before `onClose`. */
  readonly onOpenFile: (path: string) => void;
  /** Called for Escape, and after a file is chosen. */
  readonly onClose: () => void;
}

/** Props of `QuickOpenPath`. */
interface QuickOpenPathProps {
  readonly path: string;
  readonly range: { readonly start: number; readonly end: number } | null;
}

//////////////////////////////////////////////////////////////////////
// QUICK OPEN COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a part of a path with the typed letters strong, and a hidden
 *   character as its code
 *
 * @param props - the part, and where the typed text stands in it
 * @returns text nodes, with the match in its own element
 * @example
 * Input: <QuickOpenMarks text="tree.ts" range={{ start: 0, end: 3 }} />
 * Output: a strong "tre", and "e.ts"
 */
function QuickOpenMarks({
  text,
  range,
}: {
  readonly text: string;
  readonly range: QuickOpenPathProps["range"];
}): ReactNode {
  return markText(text, range === null ? [] : [range]).map((segment, index) =>
    segment.isMatch ? (
      <strong className={styles.match} key={index}>
        {segment.text}
      </strong>
    ) : segment.isCode ? (
      <span className={styles.code} key={index}>
        {segment.text}
      </span>
    ) : (
      segment.text
    ),
  );
}

/**
 * - Draws a path as the icon of its kind, its name, and its folder in the code
 *   font, with the typed letters strong in both
 *
 * @param props - the path, and where the typed text stands in it
 * @returns the icon, the name, and the folder
 * @example
 * Input: <QuickOpenPath path="src/tree.ts" range={{ start: 4, end: 7 }} />
 * Output: a code icon, the name "tree.ts" with "tre" strong, and the folder "src"
 */
function QuickOpenPath({ path, range }: QuickOpenPathProps): ReactNode {
  const cut = path.lastIndexOf("/") + 1;
  const clip = (start: number, end: number): QuickOpenPathProps["range"] =>
    range === null || range.end <= start || range.start >= end
      ? null
      : {
          start: Math.max(range.start, start) - start,
          end: Math.min(range.end, end) - start,
        };
  return (
    <>
      <FileIcon kind={kindOfFile(path)} />
      <span className={styles.name}>
        <QuickOpenMarks range={clip(cut, path.length)} text={path.slice(cut)} />
      </span>
      {cut === 0 ? null : (
        <span className={styles.folder}>
          <QuickOpenMarks
            range={clip(0, cut - 1)}
            text={path.slice(0, cut - 1)}
          />
        </span>
      )}
    </>
  );
}

/**
 * - Says what the line under the list reads
 *
 * @param snapshot - what the box draws
 * @returns the sentence, or an empty string when there is nothing to say
 * @example
 * Input: qoNoteWords(a snapshot with the text "zzz" and no row)
 * Output: "No file has these letters in its path"
 */
function qoNoteWords(snapshot: QuickOpenSnapshot): string {
  const { text, rowList, isPreparing, isListCut, failureText } = snapshot;
  const isEmpty = rowList.length === 0 && text !== "";
  let words = "";
  if (failureText !== "") {
    words = failureText;
  } else if (isEmpty) {
    words = isPreparing
      ? "Listing the files of the folder…"
      : `No file name holds “${text}”`;
  } else if (isListCut) {
    words =
      "The folder holds more files than Folio lists, so a file can be missing";
  }
  return words;
}

/**
 * - Draws the box at the top centre over the workspace, as a dialog with a
 *   combobox and its list of files
 * - Down and Up pick a row, Enter opens it, and Escape closes the box
 *
 * @param props - quick open, what a chosen file does, and what closing does
 * @returns the box
 * @example
 * Input: <QuickOpen session={session} onOpenFile={open} onClose={close} />
 * Output: a field, and the files opened last until a letter is typed
 */
export function QuickOpen({
  session,
  onOpenFile,
  onClose,
}: QuickOpenProps): ReactNode {
  const snapshot = useQuickOpenSession(session);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const { text, rowList, selectedIndex } = snapshot;
  const chosen = rowList[selectedIndex];
  const optionId = (index: number): string => `${listId}-${String(index)}`;

  // The chosen row stays in view when the arrow keys go past the box
  useEffect(() => {
    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, rowList]);

  /**
   * - Opens a file and closes the box
   *
   * @param path - the file
   * @example
   * Input: choose("notes/a.md")
   * Output: onOpenFile("notes/a.md"), then onClose()
   */
  function choose(path: string): void {
    onOpenFile(path);
    onClose();
  }

  /**
   * - Picks a row with the arrow keys, and opens it with Enter
   *
   * @param event - the key press in the field
   * @example
   * Input: Down with the first of three rows chosen
   * Output: the second row is chosen
   */
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      session.moveSelection(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter" && chosen !== undefined) {
      event.preventDefault();
      choose(chosen.path);
    }
  }

  return (
    <Dialog
      initialFocusRef={inputRef}
      isTitleHidden
      onClose={onClose}
      placement="top"
      size="wide"
      title="Go to file"
    >
      <div className={styles.box}>
        <span className={styles.searchIcon}>
          <Icon name="search" />
        </span>
        <input
          aria-activedescendant={
            chosen === undefined ? undefined : optionId(selectedIndex)
          }
          aria-autocomplete="list"
          aria-controls={listId}
          aria-expanded={rowList.length > 0}
          aria-label="Go to file"
          autoCapitalize="off"
          autoComplete="off"
          className={styles.input}
          onChange={(event) => {
            session.setText(event.target.value);
          }}
          onKeyDown={handleKeyDown}
          placeholder="Type the name of a file"
          ref={inputRef}
          role="combobox"
          spellCheck={false}
          type="text"
          value={text}
        />
        <ul
          aria-label="Files"
          className={styles.list}
          id={listId}
          ref={listRef}
          role="listbox"
        >
          {rowList.map((row, index) => (
            <li
              aria-label={row.path}
              aria-selected={index === selectedIndex}
              className={styles.row}
              id={optionId(index)}
              key={row.path}
              onClick={() => {
                choose(row.path);
              }}
              role="option"
            >
              <QuickOpenPath path={row.path} range={row.range} />
            </li>
          ))}
        </ul>
        <p className={styles.note} role="status">
          {qoNoteWords(snapshot)}
        </p>
      </div>
    </Dialog>
  );
}
