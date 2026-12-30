//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { Icon } from "./Icon";
import type { IconName } from "./icon_paths";
import { IconButton } from "./IconButton";
import styles from "./NoticeBar.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The color of a notice bar: amber for a warning, red for an error. */
export type NoticeTone = "amber" | "red";

/** Props of `NoticeBar`. */
export interface NoticeBarProps {
  readonly tone: NoticeTone;
  readonly message: string;
  /** What follows the message in the same paragraph, such as a command in the code font. */
  readonly detail?: ReactNode;
  readonly iconName?: IconName;
  readonly actionList?: ReactNode;
  readonly onDismiss?: () => void;
}

//////////////////////////////////////////////////////////////////////
// NOTICE BAR COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a bar with an icon, a message, the buttons that answer it, and an optional Dismiss
 * - A red bar is an `alert` and an amber bar is a `status`, so a screen reader announces both without moving the focus
 *
 * @param props - the tone, the message, and the optional icon, buttons, and dismiss handler
 * @returns the bar
 * @example
 * Input: <NoticeBar tone="amber" message="The connection to web-01 is lost. Your edits are kept here." actionList={reconnect} />
 * Output: an amber bar with a triangle, the sentence, and a Reconnect button
 */
export function NoticeBar({
  tone,
  message,
  detail,
  iconName = "warning",
  actionList,
  onDismiss,
}: NoticeBarProps): ReactNode {
  return (
    <div
      className={styles.bar}
      data-tone={tone}
      role={tone === "red" ? "alert" : "status"}
    >
      <Icon name={iconName} />
      <p className={styles.message}>
        {message}
        {detail}
      </p>
      {actionList === undefined ? null : (
        <div className={styles.actions}>{actionList}</div>
      )}
      {onDismiss === undefined ? null : (
        <IconButton
          iconName="close"
          name="Dismiss"
          onClick={onDismiss}
          tipSide="below"
        />
      )}
    </div>
  );
}
