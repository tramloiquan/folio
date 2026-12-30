//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
} from "react";

import { Button, IconButton, Switch, TextField } from "../controls";

import type { FindCount } from "./editor_types";
import styles from "./FindBar.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The two switches of the bar, where the search supports them. */
export interface FindSwitches {
  readonly isMatchCase: boolean;
  readonly isRegex: boolean;
  readonly onMatchCaseChange: (isOn: boolean) => void;
  readonly onRegexChange: (isOn: boolean) => void;
}

/** The replace row of the bar, where the text takes edits. */
export interface FindReplace {
  readonly replacement: string;
  readonly onReplacementChange: (replacement: string) => void;
  readonly onReplace: () => void;
  readonly onReplaceAll: () => void;
}

/** Props of `FindBar`. */
export interface FindBarProps {
  readonly query: string;
  /** What was found; null while there is nothing to say. */
  readonly count: FindCount | null;
  readonly errorMessage?: string | null;
  /** A new number puts the focus into the field and selects its text. */
  readonly focusRequest: number;
  readonly onQueryChange: (query: string) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onClose: () => void;
  readonly switches?: FindSwitches;
  readonly replace?: FindReplace;
  /** One line under the field, such as what this find leaves out. */
  readonly note?: string | null;
  /** Runs before the bar's own keys; it calls `preventDefault` on a key it used. */
  readonly onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
}

//////////////////////////////////////////////////////////////////////
// FIND BAR COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Says in words what was found
 *
 * @param count - what was found, or null
 * @returns the words, or an empty text
 * @example
 * Input: { total: 12, index: 3, isCut: false }
 * Output: "3 of 12"
 */
function fbCountText(count: FindCount | null): string {
  let text = "";
  if (count !== null) {
    const { total, index, isCut } = count;
    const totalText = `${total.toLocaleString("en")}${isCut ? "+" : ""}`;
    if (total === 0) {
      text = "No matches";
    } else if (index > 0) {
      text = `${index.toLocaleString("en")} of ${totalText}`;
    } else {
      text = `${totalText} ${total === 1 ? "match" : "matches"}`;
    }
  }
  return text;
}

/**
 * - Draws the find bar at the top right of the area around it, for the editor, a rendered page, or a PDF
 * - No button is switched off when nothing matches, since a button that has the focus would lose it
 * - `Enter` goes to the next match, `Shift+Enter` to the one before, and `Escape` closes the bar
 *
 * @param props - the query, what was found, what each control does, and the optional switches and replace row
 * @returns the bar
 * @example
 * Input: <FindBar query="load" count={{ total: 12, index: 3, isCut: false }} focusRequest={1} ... />
 * Output: a field with "load", the words "3 of 12", and the buttons Previous match, Next match, and Close
 */
export function FindBar({
  query,
  count,
  errorMessage = null,
  focusRequest,
  onQueryChange,
  onNext,
  onPrevious,
  onClose,
  switches,
  replace,
  note = null,
  onKeyDown,
}: FindBarProps): ReactNode {
  const queryRef = useRef<HTMLInputElement>(null);
  const countText = errorMessage === null ? fbCountText(count) : "";

  useEffect(() => {
    queryRef.current?.focus();
    queryRef.current?.select();
  }, [focusRequest]);

  /**
   * - Runs the keys that work anywhere in the bar
   *
   * @param event - the key press
   * @example
   * Input: Escape on the switch Match case
   * Output: the bar closes
   */
  function handleKeyDown(event: KeyboardEvent<HTMLElement>): void {
    onKeyDown?.(event);
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      onClose();
    }
  }

  /**
   * - Steps back on `Shift+Enter`; plain `Enter` is left to the field
   *
   * @param event - the key press in the find field
   * @example
   * Input: Shift+Enter with "3 of 12"
   * Output: "2 of 12"
   */
  function handleQueryKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (
      event.key === "Enter" &&
      event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      onPrevious();
    }
  }

  /**
   * - Leaves the focus where it is when a button is clicked, so the keys of the bar go on working
   * - Without this the web view of macOS takes the focus away, since it gives none to a clicked button
   *
   * @param event - the press of the mouse button
   * @example
   * Input: a click on Next match with the focus in the find field
   * Output: the next match, and the focus still in the field
   */
  function handleMouseDown(event: MouseEvent<HTMLElement>): void {
    if (
      event.target instanceof Element &&
      event.target.closest("button") !== null
    ) {
      event.preventDefault();
    }
  }

  return (
    <div
      aria-label="Find"
      className={styles.bar}
      onKeyDown={handleKeyDown}
      onMouseDown={handleMouseDown}
      role="search"
    >
      <div className={styles.row}>
        <div className={styles.field}>
          <TextField
            errorMessage={errorMessage ?? undefined}
            isLabelHidden
            label="Find"
            onChange={onQueryChange}
            onEnter={onNext}
            onKeyDown={handleQueryKeyDown}
            placeholder="Find"
            ref={queryRef}
            value={query}
          />
        </div>
        {switches === undefined ? null : (
          <>
            <Switch
              isOn={switches.isMatchCase}
              label="Match case"
              onChange={switches.onMatchCaseChange}
              sign="Aa"
            />
            <Switch
              isOn={switches.isRegex}
              label="Regular expression"
              onChange={switches.onRegexChange}
              sign=".*"
            />
          </>
        )}
        <p className={styles.count} role="status">
          {countText}
        </p>
        <IconButton
          iconName="chevron_up"
          name="Previous match"
          onClick={onPrevious}
        />
        <IconButton
          iconName="chevron_down"
          name="Next match"
          onClick={onNext}
        />
        <IconButton iconName="close" name="Close" onClick={onClose} />
      </div>
      {replace === undefined ? null : (
        <div className={styles.row}>
          <div className={styles.field}>
            <TextField
              isLabelHidden
              label="Replace with"
              onChange={replace.onReplacementChange}
              onEnter={replace.onReplace}
              placeholder="Replace with"
              value={replace.replacement}
            />
          </div>
          <Button label="Replace" onClick={replace.onReplace} />
          <Button label="Replace all" onClick={replace.onReplaceAll} />
        </div>
      )}
      {note === null ? null : (
        <p className={styles.note} role="status">
          {note}
        </p>
      )}
    </div>
  );
}
