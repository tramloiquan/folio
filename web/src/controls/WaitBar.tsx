//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import styles from "./WaitBar.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `WaitBar`. */
export interface WaitBarProps {
  /** From 0 to 1, or left out while the end is unknown. */
  readonly share?: number;
}

//////////////////////////////////////////////////////////////////////
// WAIT BAR COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the waiting bar: a thin iris line that eases toward `90%` over
 *   `motion-wait` and holds there until the work ends, so nothing loops
 * - With a known share, such as the bytes of a PDF, it fills to that share
 * - With less motion asked, the easing bar is left out and a known share still
 *   shows; the words beside it say what Folio waits for
 *
 * @param props - the share done, or nothing while the end is unknown
 * @returns the bar, hidden from a screen reader; a known share is a `progress`
 * @example
 * Input: <WaitBar share={0.25} />
 * Output: a bar filled a quarter of its width
 */
export function WaitBar({ share }: WaitBarProps): ReactNode {
  return share === undefined ? (
    <span aria-hidden="true" className={styles.waitBar}>
      <span className={styles.fill} />
    </span>
  ) : (
    <progress
      aria-hidden="true"
      className={styles.shareBar}
      max={1}
      value={Math.min(Math.max(share, 0), 1)}
    />
  );
}
