//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import styles from "./KeyCap.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `KeyCap`. */
export interface KeyCapProps {
  readonly keyName: string;
}

//////////////////////////////////////////////////////////////////////
// KEY CAP COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws one key of a shortcut on a raised cap, such as `Cmd` or `P`
 * - Hidden from a screen reader, since the control around it gives the whole
 *   shortcut in words
 *
 * @param props - the name of the key
 * @returns a `kbd`
 * @example
 * Input: <KeyCap keyName="Cmd" />
 * Output: the cap Cmd in quiet text
 */
export function KeyCap({ keyName }: KeyCapProps): ReactNode {
  return (
    <kbd aria-hidden="true" className={styles.keyCap}>
      {keyName}
    </kbd>
  );
}
