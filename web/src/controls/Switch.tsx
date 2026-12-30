//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode, Ref } from "react";

import type { TipSide } from "./control_types";
import { Icon } from "./Icon";
import type { IconName } from "./icon_paths";
import { NameTip } from "./NameTip";
import styles from "./Switch.module.css";
import { useNameTip } from "./useNameTip";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `Switch`. */
export interface SwitchProps {
  readonly label: string;
  readonly sign?: string;
  readonly isOn: boolean;
  readonly onChange: (isOn: boolean) => void;
  readonly isDisabled?: boolean;
  readonly tipSide?: TipSide;
  readonly ref?: Ref<HTMLButtonElement>;
  /** `sign` when left out. */
  readonly look?: "sign" | "track";
  /** The icon before the name of a `track` switch. */
  readonly iconName?: IconName;
}

//////////////////////////////////////////////////////////////////////
// SWITCH COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the `track` look: the icon, the visible name, and a track whose knob
 *   slides to the right when the option is on
 *
 * @param props - the name, the icon, the state, and the change handler
 * @returns a `button` with the role `switch`
 * @example
 * Input: <SwitchTrack label="Light page" iconName="sun" isOn={false} onChange={flip} />
 * Output: a button "Light page" with its knob at the left
 */
function SwitchTrack({
  label,
  iconName,
  isOn,
  onChange,
  isDisabled = false,
  ref,
}: SwitchProps): ReactNode {
  return (
    <button
      aria-checked={isOn}
      className={styles.trackSwitch}
      disabled={isDisabled}
      onClick={() => {
        onChange(!isOn);
      }}
      ref={ref}
      role="switch"
      type="button"
    >
      {iconName === undefined ? null : <Icon name={iconName} />}
      <span className={styles.name}>{label}</span>
      <span aria-hidden="true" className={styles.track}>
        <span className={styles.knob} />
      </span>
    </button>
  );
}

/**
 * - Draws an option that is on or off, in one of two looks, and reads its state
 *   as `aria-checked` in both
 * - `sign`, such as Match case: a short sign, and the full name on hover, on
 *   focus, and for a screen reader; the state shows by a fill and a line under
 *   the sign
 * - `track`, such as Light page: an icon, the visible name, and a track whose
 *   knob slides over `motion-quick`
 *
 * @param props - the full name, the sign or the icon, the look, the state, and the change handler
 * @returns a `button` with the role `switch`, in a wrapper that holds the name box
 * @example
 * Input: <Switch label="Match case" sign="Aa" isOn={false} onChange={setMatchCase} />
 * Output: a button "Aa" that a screen reader names "Match case, switch, off"
 */
export function Switch(props: SwitchProps): ReactNode {
  const {
    label,
    sign,
    isOn,
    onChange,
    isDisabled = false,
    tipSide = "below",
    ref,
    look = "sign",
  } = props;
  const { isShown, wrapProps } = useNameTip();
  if (look === "track") {
    return <SwitchTrack {...props} />;
  }
  return (
    <span className={styles.wrap} {...wrapProps}>
      <button
        aria-checked={isOn}
        aria-label={label}
        className={styles.switch}
        disabled={isDisabled}
        onClick={() => {
          onChange(!isOn);
        }}
        ref={ref}
        role="switch"
        type="button"
      >
        <span aria-hidden="true" className={styles.sign}>
          {sign ?? label}
        </span>
      </button>
      <NameTip isShown={isShown && !isDisabled} side={tipSide} text={label} />
    </span>
  );
}
