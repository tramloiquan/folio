//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import styles from "./Ribbon.module.css";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The four sizes of the design, as width by height in px. */
const RIBBON_SIZE_MAP = {
  start: [16, 56],
  connect: [12, 40],
  settings: [12, 30],
  tab: [8, 12],
} as const;

/** How deep the notch cuts into the lower end, as a share of the width. */
const NOTCH_SHARE = 0.4;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The four sizes of the bookmark ribbon. */
export type RibbonSize = keyof typeof RIBBON_SIZE_MAP;

/** Props of `Ribbon`. */
export interface RibbonProps {
  readonly size: RibbonSize;
  /** Drop in when it shows, as on a newly chosen tab. */
  readonly drops?: boolean;
}

//////////////////////////////////////////////////////////////////////
// RIBBON COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the bookmark ribbon, Folio's signature: an apricot strip whose lower
 *   end has a notch `40%` of its width deep
 * - Drops in from above its top edge when it first shows, which the rule for
 *   less motion turns into a jump
 * - Hidden from a screen reader, since the words next to it say what it marks
 *
 * @param props - the size, and whether it drops in
 * @returns an inline svg
 * @example
 * Input: <Ribbon size="tab" drops />
 * Output: an 8 by 12 px apricot ribbon that drops into its tab
 */
export function Ribbon({ size, drops = false }: RibbonProps): ReactNode {
  const [width, height] = RIBBON_SIZE_MAP[size];
  const notchTop = height - width * NOTCH_SHARE;
  return (
    <svg
      aria-hidden="true"
      className={styles.ribbon}
      data-drops={drops}
      data-size={size}
      focusable="false"
      viewBox={`0 0 ${String(width)} ${String(height)}`}
    >
      <path
        d={`M0 0H${String(width)}V${String(height)}L${String(width / 2)} ${String(notchTop)}L0 ${String(height)}Z`}
      />
    </svg>
  );
}
