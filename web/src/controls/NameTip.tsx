//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { Fragment, type ReactNode } from "react";

import type { TipSide } from "./control_types";
import { KeyCap } from "./KeyCap";
import styles from "./NameTip.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `NameTip`. */
export interface NameTipProps {
  readonly text: string;
  /** A second line under the name, such as why the control cannot run now. */
  readonly detail?: string | null;
  /** The shortcut of the control, such as `Cmd+K, then V`, drawn as key caps after the name. */
  readonly hint?: string | null;
  readonly isShown: boolean;
  readonly side: TipSide;
}

//////////////////////////////////////////////////////////////////////
// NAME TIP COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a shortcut as key caps: `, then` splits the steps, a space splits
 *   the presses of one step, and `+` splits the keys held together
 * - The text of the caps and the signs between them reads as the hint itself
 *
 * @param props - the shortcut
 * @returns the caps with their signs
 * @example
 * Input: <NameTipKeys hint="Esc, then D D" />
 * Output: the caps Esc, D, and D, with ", then " and " " between them
 */
function NameTipKeys({ hint }: { readonly hint: string }): ReactNode {
  return hint.split(", then ").map((step, stepIndex) => (
    <Fragment key={`${String(stepIndex)}:${step}`}>
      {stepIndex === 0 ? null : ", then "}
      {step.split(" ").map((press, pressIndex) => (
        <Fragment key={`${String(pressIndex)}:${press}`}>
          {pressIndex === 0 ? null : " "}
          {press.split("+").map((keyName, keyIndex) => (
            <Fragment key={`${String(keyIndex)}:${keyName}`}>
              {keyIndex === 0 ? null : "+"}
              <KeyCap keyName={keyName} />
            </Fragment>
          ))}
        </Fragment>
      ))}
    </Fragment>
  ));
}

/**
 * - Draws the name of a control as plain text in a small box beside it, with
 *   its shortcut as key caps when it has one
 * - Hides itself from a screen reader, since the control carries the same name as its label
 *
 * @param props - the name, whether it shows, and the side it shows on
 * @returns the box, or nothing while the name is hidden
 * @example
 * Input: <NameTip text="Close tab" isShown side="below" />
 * Output: a box with the text "Close tab" under the control
 */
export function NameTip({
  text,
  detail = null,
  hint = null,
  isShown,
  side,
}: NameTipProps): ReactNode {
  if (!isShown) {
    return null;
  }
  return (
    <span aria-hidden="true" className={styles.tip} data-side={side}>
      {text}
      {hint === null ? null : (
        <>
          {" · "}
          <NameTipKeys hint={hint} />
        </>
      )}
      {detail === null ? null : <span className={styles.detail}>{detail}</span>}
    </span>
  );
}
