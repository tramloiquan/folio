//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, type Ref, useId } from "react";

import styles from "./Button.module.css";
import type { ControlSize } from "./control_types";
import { Icon } from "./Icon";
import type { IconName } from "./icon_paths";
import { NameTip } from "./NameTip";
import shared from "./shared.module.css";
import { useNameTip } from "./useNameTip";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The look of a button: the one main action, its red form, a second action, or a quiet one. */
export type ButtonVariant = "main" | "danger" | "second" | "quiet";

/** Props of `Button`. */
export interface ButtonProps {
  readonly label: string;
  readonly onClick: () => void;
  readonly variant?: ButtonVariant;
  readonly size?: ControlSize;
  readonly iconName?: IconName;
  readonly isDisabled?: boolean;
  /** Why the button cannot run now, or null when it can; it dims the button and keeps its stop of `Tab`. */
  readonly disabledReason?: string | null;
  /** A button that stays on or off, such as Contents: its `aria-pressed`; a plain button leaves it out. */
  readonly isPressed?: boolean;
  /** The shortcut, such as `Esc, then B`; it shows as key caps under the pointer and on the focus. */
  readonly hint?: string;
  /** The name that the box shows when the label is short, such as "Add a code cell" for "Code". */
  readonly tipName?: string;
  readonly ref?: Ref<HTMLButtonElement>;
}

//////////////////////////////////////////////////////////////////////
// BUTTON COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a button that runs `onClick` and names its action
 * - The keyboard reaches it with `Tab` and runs it with `Enter` or `Space`
 * - A button that cannot run now, and says why, stays in reach: it shows its
 *   reason under the pointer and on focus, and a screen reader reads it
 *
 * @param props - the label, the click handler, and the look
 * @returns a `button` element
 * @example
 * Input: <Button label="Delete" variant="danger" onClick={remove} />
 * Output: a red 28 px button with white text "Delete"
 */
export function Button({
  label,
  onClick,
  variant = "second",
  size = "normal",
  iconName,
  isDisabled = false,
  disabledReason,
  isPressed,
  hint,
  tipName,
  ref,
}: ButtonProps): ReactNode {
  const { isShown, wrapProps } = useNameTip();
  const reasonId = useId();
  const hasReason = typeof disabledReason === "string";
  const button = (
    <button
      aria-describedby={hasReason ? reasonId : undefined}
      aria-disabled={hasReason ? true : undefined}
      aria-keyshortcuts={hint}
      aria-pressed={isPressed}
      className={styles.button}
      data-size={size}
      data-variant={variant}
      disabled={isDisabled}
      onClick={hasReason ? undefined : onClick}
      ref={ref}
      type="button"
    >
      {iconName === undefined ? null : <Icon name={iconName} />}
      {label}
    </button>
  );
  if (disabledReason === undefined && hint === undefined) {
    return button;
  }
  return (
    <span className={styles.wrap} {...wrapProps}>
      {button}
      {!hasReason ? null : (
        <span className={shared.visuallyHidden} id={reasonId}>
          {disabledReason}
        </span>
      )}
      <NameTip
        hint={hasReason ? null : (hint ?? null)}
        isShown={isShown && (hasReason || hint !== undefined)}
        side="below"
        text={hasReason ? disabledReason : (tipName ?? label)}
      />
    </span>
  );
}
