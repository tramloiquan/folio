//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { MAX_FONT_SIZE, MIN_FONT_SIZE } from "../bridge_client";
import { IconButton, TextField } from "../controls";

import { readFontSize, SIZE_RANGE_SENTENCE } from "./settings_words";
import styles from "./SizeField.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `SizeField`. */
export interface SizeFieldProps {
  readonly fontSize: number;
  readonly onChoose: (fontSize: number) => void;
}

//////////////////////////////////////////////////////////////////////
// SIZE FIELD COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the size as a field with a minus and a plus button
 * - Applies a typed size as soon as it is one, and steps it with the arrow keys
 * - Puts the shown size back when the focus leaves with an unfinished text
 *
 * @param props - the size and the change
 * @returns the field and its buttons
 * @example
 * Input: <SizeField fontSize={14} onChoose={choose} />, then a click on plus
 * Output: choose(15)
 */
export function SizeField({ fontSize, onChoose }: SizeFieldProps): ReactNode {
  const [draft, setDraft] = useState<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const text = draft ?? String(fontSize);
  // One digit can be the start of a size, so it is no error yet
  const isWrong = readFontSize(text) === null && !/^\d?$/.test(text);

  /**
   * - Goes one size down or up, within the limits
   * - Moves the focus to the field at a limit, since the button turns off
   *
   * @param change - `-1` or `1`
   * @example
   * Input: handleStep(1) at the size 23
   * Output: onChoose(24), and the field has the focus
   */
  function handleStep(change: -1 | 1): void {
    const next = Math.max(
      MIN_FONT_SIZE,
      Math.min(fontSize + change, MAX_FONT_SIZE),
    );
    setDraft(null);
    onChoose(next);
    if (next === MIN_FONT_SIZE || next === MAX_FONT_SIZE) {
      fieldRef.current?.focus();
    }
  }

  /**
   * - Keeps the typed text, and applies it once it is a size
   *
   * @param value - the text of the field
   * @example
   * Input: "1", then "18"
   * Output: nothing for "1", then onChoose(18)
   */
  function handleChange(value: string): void {
    const size = readFontSize(value);
    // A size shows as the panel holds it, so a refused one goes away
    setDraft(size === null ? value : null);
    if (size !== null) {
      onChoose(size);
    }
  }

  /**
   * - Steps the size with the arrow keys
   *
   * @param event - the key press in the field
   * @example
   * Input: arrow up at the size 14
   * Output: onChoose(15)
   */
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      handleStep(event.key === "ArrowUp" ? 1 : -1);
    }
  }

  return (
    <div className={styles.row}>
      <IconButton
        iconName="minus"
        isDisabled={fontSize <= MIN_FONT_SIZE}
        name="Smaller font"
        onClick={() => {
          handleStep(-1);
        }}
      />
      <div
        className={styles.field}
        onBlur={() => {
          setDraft(null);
        }}
      >
        <TextField
          errorMessage={isWrong ? SIZE_RANGE_SENTENCE : ""}
          isLabelHidden
          label="Font size"
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          ref={fieldRef}
          value={text}
        />
      </div>
      <IconButton
        iconName="plus"
        isDisabled={fontSize >= MAX_FONT_SIZE}
        name="Larger font"
        onClick={() => {
          handleStep(1);
        }}
      />
    </div>
  );
}
