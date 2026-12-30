//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useId,
} from "react";

import type { ControlSize } from "./control_types";
import { Icon } from "./Icon";
import type { IconName } from "./icon_paths";
import shared from "./shared.module.css";
import styles from "./TextField.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the field holds: plain text, a secret that shows as dots, or a search. */
export type TextFieldKind = "text" | "password" | "search";

/** Props of `TextField`. */
export interface TextFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly isLabelHidden?: boolean;
  readonly hint?: string;
  readonly errorMessage?: string;
  readonly kind?: TextFieldKind;
  readonly size?: ControlSize;
  readonly placeholder?: string;
  readonly isDisabled?: boolean;
  readonly onEnter?: () => void;
  readonly onEscape?: () => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly ref?: Ref<HTMLInputElement>;
  /** An icon before the label, such as the key of a passphrase. */
  readonly labelIconName?: IconName;
}

//////////////////////////////////////////////////////////////////////
// TEXT FIELD COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws one input with its label, an optional hint, and an error line under it
 * - Reports each change as plain text, and turns off spell check, autocomplete, and capitals
 * - Ignores `Enter` while an input method is composing, so finishing a Vietnamese word is not a command
 *
 * @param props - the label, the value, the change handler, and the optional words and keys
 * @returns the label, the input, and the lines under it
 * @example
 * Input: <TextField label="Name" value="a b" errorMessage="A file with this name exists" onChange={rename} />
 * Output: the label "Name", the input "a b", and a red line with a triangle and the error
 */
export function TextField({
  label,
  value,
  onChange,
  isLabelHidden = false,
  hint,
  errorMessage,
  kind = "text",
  size = "normal",
  placeholder,
  isDisabled = false,
  onEnter,
  onEscape,
  onKeyDown,
  ref,
  labelIconName,
}: TextFieldProps): ReactNode {
  const inputId = useId();
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const hasError = errorMessage !== undefined && errorMessage !== "";
  const describedByList = [
    hint === undefined ? null : hintId,
    hasError ? errorId : null,
  ].filter((id) => id !== null);

  /**
   * - Hands the typed text to the screen as a plain string
   *
   * @param event - the change of the input
   * @example
   * Input: the user types "a" after "tak"
   * Output: onChange("taka")
   */
  function handleChange(event: ChangeEvent<HTMLInputElement>): void {
    onChange(event.target.value);
  }

  /**
   * - Runs the screen's own key handler first
   * - Then runs `onEnter` or `onEscape`, unless that handler claimed the key or an input method is composing
   *
   * @param event - the key press in the input
   * @example
   * Input: Enter in a field with onEnter
   * Output: onEnter() runs once, and the key does nothing else
   */
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "Enter" && onEnter !== undefined) {
      event.preventDefault();
      onEnter();
    } else if (event.key === "Escape" && onEscape !== undefined) {
      event.preventDefault();
      onEscape();
    }
  }

  return (
    <div className={styles.field}>
      <label
        className={isLabelHidden ? shared.visuallyHidden : styles.label}
        htmlFor={inputId}
      >
        {labelIconName === undefined ? null : <Icon name={labelIconName} />}
        {label}
      </label>
      <input
        aria-describedby={
          describedByList.length === 0 ? undefined : describedByList.join(" ")
        }
        aria-invalid={hasError}
        autoCapitalize="off"
        autoComplete="off"
        className={styles.input}
        data-size={size}
        disabled={isDisabled}
        id={inputId}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        ref={ref}
        spellCheck={false}
        type={kind}
        value={value}
      />
      {hint === undefined ? null : (
        <p className={styles.hint} id={hintId}>
          {hint}
        </p>
      )}
      {hasError ? (
        <p className={styles.error} id={errorId} role="alert">
          <Icon name="warning" />
          <span>{errorMessage}</span>
        </p>
      ) : null}
    </div>
  );
}
