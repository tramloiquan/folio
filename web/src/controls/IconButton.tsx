//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, type Ref, useId } from "react";

import type { TipSide } from "./control_types";
import { Icon } from "./Icon";
import styles from "./IconButton.module.css";
import type { IconName } from "./icon_paths";
import { NameTip } from "./NameTip";
import shared from "./shared.module.css";
import { useNameTip } from "./useNameTip";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `IconButton`. */
export interface IconButtonProps {
  readonly name: string;
  readonly iconName: IconName;
  readonly onClick: () => void;
  readonly isDisabled?: boolean;
  /** As in `Button`; the reason shows under the name. */
  readonly disabledReason?: string | null;
  /** A button that stays on or off, such as Contents: its `aria-pressed`; a plain button leaves it out. */
  readonly isPressed?: boolean;
  /** The shortcut, such as `Ctrl+Enter`; it shows as key caps beside the name and is named to a screen reader. */
  readonly hint?: string;
  readonly tipSide?: TipSide;
  readonly ref?: Ref<HTMLButtonElement>;
}

//////////////////////////////////////////////////////////////////////
// ICON BUTTON COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a 28 by 28 px button that shows only an icon
 * - Gives the name to a screen reader, and shows it on hover and on focus
 *
 * @param props - the name, the icon, and the click handler
 * @returns a `button` in a wrapper that holds the name box
 * @example
 * Input: <IconButton name="Close tab" iconName="close" onClick={close} />
 * Output: a button with an x; a screen reader says "Close tab, button"
 */
export function IconButton({
  name,
  iconName,
  onClick,
  isDisabled = false,
  disabledReason = null,
  isPressed,
  hint,
  tipSide = "below",
  ref,
}: IconButtonProps): ReactNode {
  const { isShown, wrapProps } = useNameTip();
  const reasonId = useId();
  return (
    <span className={styles.wrap} {...wrapProps}>
      <button
        aria-describedby={disabledReason === null ? undefined : reasonId}
        aria-disabled={disabledReason === null ? undefined : true}
        aria-keyshortcuts={hint}
        aria-label={name}
        aria-pressed={isPressed}
        className={styles.button}
        disabled={isDisabled}
        onClick={disabledReason === null ? onClick : undefined}
        ref={ref}
        type="button"
      >
        <Icon name={iconName} />
      </button>
      {disabledReason === null ? null : (
        <span className={shared.visuallyHidden} id={reasonId}>
          {disabledReason}
        </span>
      )}
      <NameTip
        detail={disabledReason}
        hint={hint}
        isShown={isShown && !isDisabled}
        side={tipSide}
        text={name}
      />
    </span>
  );
}
