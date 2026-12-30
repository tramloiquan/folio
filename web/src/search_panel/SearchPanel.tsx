//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";

import {
  Button,
  FileIcon,
  Icon,
  kindOfFile,
  splitHiddenMarks,
  Switch,
  WaitBar,
} from "../controls";
import styles from "./SearchPanel.module.css";
import type { ResultFile, ResultLine } from "./search_results";
import type {
  SearchSession,
  SearchSnapshot,
  SearchStatus,
} from "./search_session";
import { countWords, searchingWords, simplerWords } from "./search_words";
import { markText, type TextSegment, viewLine } from "./text_marks";
import { useSearchSession } from "./useSearchSession";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `SearchPanel`. */
export interface SearchPanelProps {
  readonly session: SearchSession;
  /** Called for a click or Enter on a result. */
  readonly onOpenResult: (path: string, lineNumber: number) => void;
  /** Called for Escape in the field, so the keyboard goes back to the editor. */
  readonly onLeave?: () => void;
}

/** Props of `SearchPanelMarks`. */
interface SearchPanelMarksProps {
  readonly segmentList: readonly TextSegment[];
}

/** Props of `SearchPanelLine`. */
interface SearchPanelLineProps {
  readonly path: string;
  readonly line: ResultLine;
  readonly isFirst: boolean;
  readonly onOpenResult: (path: string, lineNumber: number) => void;
}

/** Props of `SearchPanelFile`. */
interface SearchPanelFileProps {
  readonly file: ResultFile;
  readonly isFirst: boolean;
  readonly onOpenResult: (path: string, lineNumber: number) => void;
}

//////////////////////////////////////////////////////////////////////
// SEARCH PANEL COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Says what the line under the field reads
 *
 * @param snapshot - what the panel draws
 * @returns the sentence, or an empty string when there is nothing to say
 * @example
 * Input: spSummaryWords(a done search of 38 matches in 9 files)
 * Output: "38 matches in 9 files"
 */
function spSummaryWords(snapshot: SearchSnapshot): string {
  const { status, totals, isCut, machineName, failureText } = snapshot;
  const hasMatch = totals.matchCount > 0;
  const countText = countWords(totals, isCut);
  const isRemote = machineName !== null;
  const wordsMap: Record<SearchStatus, string> = {
    idle: "",
    searching: isRemote
      ? searchingWords(machineName)
      : hasMatch
        ? countText
        : "Searching…",
    done: countText,
    stopped: `Stopped. ${countText}`,
    failed: failureText,
    // Waiting for the next search, or an unfinished pattern: the last results stay
    waiting: hasMatch ? countText : "",
    unfinished: hasMatch ? countText : "",
  };
  return wordsMap[status];
}

/**
 * - Draws the parts of a text, with a match outlined and a hidden character as its code
 *
 * @param props - the parts
 * @returns text nodes, and an element for each match and code
 * @example
 * Input: <SearchPanelMarks segmentList={[plain "find the ", match "cat"]} />
 * Output: the text "find the " and a mark holding "cat"
 */
function SearchPanelMarks({ segmentList }: SearchPanelMarksProps): ReactNode {
  return segmentList.map((segment, index) =>
    segment.isMatch ? (
      <mark className={styles.match} key={index}>
        {segment.isCode ? (
          <span className={styles.code}>{segment.text}</span>
        ) : (
          segment.text
        )}
      </mark>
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
 * - Draws one matching line as a button that opens the file at that line
 *
 * @param props - the file, the line, and what a click does
 * @returns a list item with the button
 * @example
 * Input: <SearchPanelLine path="a.md" line={line 12} ... />
 * Output: a button "12 find the cat" with "cat" outlined
 */
function SearchPanelLine({
  path,
  line,
  isFirst,
  onOpenResult,
}: SearchPanelLineProps): ReactNode {
  const view = viewLine(line);
  return (
    <li>
      <button
        className={styles.line}
        data-result=""
        onClick={() => {
          onOpenResult(path, line.lineNumber);
        }}
        tabIndex={isFirst ? 0 : -1}
        type="button"
      >
        <span className={styles.number}>{line.lineNumber}</span>
        <span className={styles.text}>
          {view.isCutBefore ? "…" : null}
          <SearchPanelMarks segmentList={view.segmentList} />
          {view.isCutAfter ? "…" : null}
        </span>
      </button>
    </li>
  );
}

/**
 * - Draws one file with its lines
 *
 * @param props - the file, and what a click on a line does
 * @returns a list item with the path and the lines
 * @example
 * Input: <SearchPanelFile file={{ path: "notes/a.md", lineList: [two lines] }} ... />
 * Output: the heading "notes/a.md 2" and two buttons
 */
function SearchPanelFile({
  file,
  isFirst,
  onOpenResult,
}: SearchPanelFileProps): ReactNode {
  const slash = file.path.lastIndexOf("/") + 1;
  return (
    <li>
      <div
        className={styles.fileHeading}
        title={splitHiddenMarks(file.path).join("")}
      >
        <FileIcon kind={kindOfFile(file.path)} />
        <span className={styles.fileName}>
          <SearchPanelMarks
            segmentList={markText(file.path.slice(slash), [])}
          />
        </span>
        <span className={styles.fileFolder}>
          <SearchPanelMarks
            segmentList={markText(file.path.slice(0, slash), [])}
          />
        </span>
        <span className={styles.fileCount}>{file.lineList.length}</span>
      </div>
      <ul className={styles.lines}>
        {file.lineList.map((line, index) => (
          <SearchPanelLine
            isFirst={isFirst && index === 0}
            key={line.lineNumber}
            line={line}
            onOpenResult={onOpenResult}
            path={file.path}
          />
        ))}
      </ul>
    </li>
  );
}

/**
 * - Draws the search of the open folder: the field with its two switches,
 *   the count line, and the results by file
 * - Takes the keyboard in the field when it is drawn and when asked
 * - Down and Up move between the field and the results; Enter searches now
 *
 * @param props - the search, what a result does, and what Escape does
 * @returns the panel
 * @example
 * Input: <SearchPanel session={session} onOpenResult={open} />
 * Output: a field, and after the typing "38 matches in 9 files" with the lines
 */
export function SearchPanel({
  session,
  onOpenResult,
  onLeave,
}: SearchPanelProps): ReactNode {
  const snapshot = useSearchSession(session);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const summary = spSummaryWords(snapshot);

  // The keyboard goes to the field when the panel is drawn and at each request
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [snapshot.focusCount]);

  /**
   * - Moves the keyboard between the field and the results
   *
   * @param event - the key press in the panel
   * @example
   * Input: Down in the field with results
   * Output: the first result has the keyboard
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const isDown = event.key === "ArrowDown";
    if ((isDown || event.key === "ArrowUp") && !event.nativeEvent.isComposing) {
      const resultList = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>("[data-result]") ?? [],
      );
      const index = resultList.findIndex(
        (result) => result === document.activeElement,
      );
      const isInField = document.activeElement === inputRef.current;
      const target = isInField
        ? isDown
          ? resultList[0]
          : undefined
        : index === 0 && !isDown
          ? inputRef.current
          : index >= 0
            ? resultList[index + (isDown ? 1 : -1)]
            : undefined;
      if (isInField || index >= 0) {
        event.preventDefault();
      }
      target?.focus();
    }
  }

  /**
   * - Searches now at Enter, and gives the keyboard back at Escape
   *
   * @param event - the key press in the field
   * @example
   * Input: Enter after typing "cat"
   * Output: the search starts without the wait
   */
  function handleFieldKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (!event.nativeEvent.isComposing) {
      if (event.key === "Enter") {
        event.preventDefault();
        session.searchNow();
      } else if (event.key === "Escape") {
        event.preventDefault();
        onLeave?.();
      }
    }
  }

  return (
    <div className={styles.panel} onKeyDown={handleKeyDown} ref={panelRef}>
      <div className={styles.fieldBox}>
        <input
          aria-label="Search in the folder"
          autoCapitalize="off"
          autoComplete="off"
          className={styles.input}
          onChange={(event) => {
            session.setPattern(event.target.value);
          }}
          onKeyDown={handleFieldKeyDown}
          placeholder="Search"
          ref={inputRef}
          spellCheck={false}
          type="text"
          value={snapshot.pattern}
        />
        <Switch
          isOn={snapshot.isCaseSensitive}
          label="Match case"
          onChange={(isOn) => {
            session.setCaseSensitive(isOn);
          }}
          sign="Aa"
        />
        <Switch
          isOn={snapshot.isRegex}
          label="Regular expression"
          onChange={(isOn) => {
            session.setRegex(isOn);
          }}
          sign=".*"
        />
      </div>
      <p className={styles.missing} role="status">
        {snapshot.missingText === "" ? null : (
          <>
            <Icon name="warning" />
            <span>{snapshot.missingText}</span>
          </>
        )}
      </p>
      {snapshot.machineName !== null && snapshot.status === "searching" ? (
        <WaitBar />
      ) : null}
      <div className={styles.summary}>
        <p className={styles.count} role="status">
          {summary}
        </p>
        {snapshot.machineName !== null && snapshot.status === "searching" ? (
          <Button
            label="Stop"
            onClick={() => {
              session.stop();
            }}
            variant="second"
          />
        ) : null}
      </div>
      {snapshot.isSimpler ? (
        <p className={styles.note}>{simplerWords(snapshot.machineName)}</p>
      ) : null}
      {snapshot.status === "done" &&
      snapshot.fileList.length === 0 &&
      snapshot.pattern !== "" ? (
        <p className={styles.empty}>
          <Icon name="search" />
          <span>No matches for “{snapshot.pattern}”</span>
        </p>
      ) : null}
      <ul className={styles.results}>
        {snapshot.fileList.map((file, index) => (
          <SearchPanelFile
            file={file}
            isFirst={index === 0}
            key={file.path}
            onOpenResult={onOpenResult}
          />
        ))}
      </ul>
    </div>
  );
}
