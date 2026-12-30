//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import styles from "./Icon.module.css";
import { ICON_PATH_MAP, type IconName } from "./icon_paths";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `Icon`. */
export interface IconProps {
  readonly name: IconName;
}

//////////////////////////////////////////////////////////////////////
// ICON COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws one icon as an inline drawing in the color of the text around it
 * - Carries no name, so the control that holds it gives the name
 *
 * @param props - the icon to draw
 * @returns an `svg` that a screen reader skips
 * @example
 * Input: <Icon name="warning" />
 * Output: a 16 px triangle with an exclamation mark, drawn by Lucide's lines
 */
export function Icon({ name }: IconProps): ReactNode {
  return (
    <svg
      aria-hidden="true"
      className={styles.icon}
      focusable="false"
      viewBox="0 0 24 24"
    >
      {ICON_PATH_MAP[name].map((path) => (
        <path d={path} key={path} />
      ))}
    </svg>
  );
}
