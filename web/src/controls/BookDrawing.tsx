//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import styles from "./BookDrawing.module.css";

//////////////////////////////////////////////////////////////////////
// BOOK DRAWING COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the open book of the empty editor: iris pages with an iris outline,
 *   lines of text, and the bookmark ribbon hanging from the top edge
 * - Every color is a token of its stylesheet, so the drawing follows them
 * - Hidden from a screen reader, since the heading under it says the same
 *
 * @returns an inline svg, 168 by 112 px
 * @example
 * Input: <BookDrawing />
 * Output: the open book with its apricot ribbon
 */
export function BookDrawing(): ReactNode {
  return (
    <svg
      aria-hidden="true"
      className={styles.book}
      focusable="false"
      viewBox="0 0 168 112"
    >
      <path
        className={styles.pages}
        d="M84 20C70 10 46 8 20 12V96C46 92 70 94 84 104C98 94 122 92 148 96V12C122 8 98 10 84 20Z"
      />
      <path className={styles.spine} d="M84 20V104" />
      <path
        className={styles.lines}
        d="M34 32H70M34 44H66M34 56H70M34 68H58M98 32H134M98 44H130M98 56H122"
      />
      <path className={styles.ribbon} d="M112 0H124V40L118 35.2L112 40Z" />
    </svg>
  );
}
