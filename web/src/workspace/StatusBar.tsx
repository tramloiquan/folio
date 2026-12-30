//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { Icon } from "../controls";

import type { SaveWords } from "./state_words";
import styles from "./StatusBar.module.css";
import type { StatusNews } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A longer target would cover the smallest window. */
const MAX_TARGET_CHARS = 1_500;

const COUNT_FORMAT = new Intl.NumberFormat("en");

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `StatusBar`. */
export interface StatusBarProps {
  readonly place: string;
  /** The full path of the folder, shown on hover. */
  readonly folderPath: string;
  readonly saves: SaveWords;
  readonly news: StatusNews | null;
  /** Keep the news while its button is in use, or let it go. */
  readonly onNewsHold: (isHeld: boolean) => void;
  readonly linkTarget: string | null;
  /** The connection of a server folder is gone; a folder of this computer is never lost. */
  readonly isConnectionLost?: boolean;
}

//////////////////////////////////////////////////////////////////////
// STATUS BAR COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Cuts a target that is too long to show, and says how long it is
 * - Keeps the start, which holds the host
 *
 * @param target - the target of a link
 * @returns the target, or its start with its length
 * @example
 * Input: sbShownTarget("https://a.test/")
 * Output: "https://a.test/"
 */
function sbShownTarget(target: string): string {
  return target.length > MAX_TARGET_CHARS
    ? `${target.slice(0, MAX_TARGET_CHARS)}… (${COUNT_FORMAT.format(target.length)} characters)`
    : target;
}

/**
 * - Draws the line at the bottom: the place and the news on the left, the save
 *   state in words on the right, with a clock while it waits for the server
 *   and a triangle when it needs the operator
 * - Shows the target of a link over it, on as many lines as it needs, so the
 *   page above does not move
 *
 * @param props - the place, the save state, the news, and the target
 * @returns the bar, whose news and save state are read by a screen reader
 * @example
 * Input: place "This computer · notes", saves { text: "Saved", tone: "calm" }
 * Output: "This computer · notes" at the left, "Saved" at the right
 */
export function StatusBar({
  place,
  folderPath,
  saves,
  news,
  onNewsHold,
  linkTarget,
  isConnectionLost = false,
}: StatusBarProps): ReactNode {
  return (
    <footer className={styles.bar}>
      <span
        className={styles.place}
        data-lost={isConnectionLost}
        title={folderPath}
      >
        {isConnectionLost ? (
          <Icon name="warning" />
        ) : (
          <span className={styles.dot} />
        )}
        <span className={styles.words}>{place}</span>
      </span>
      <span className={styles.news}>
        <span className={styles.words} role="status">
          {news?.text}
        </span>
        {news === null || news.action === null ? null : (
          <>
            <span aria-hidden="true">·</span>
            <button
              className={styles.newsAction}
              onBlur={() => {
                onNewsHold(false);
              }}
              onClick={news.action.run}
              onFocus={() => {
                onNewsHold(true);
              }}
              onPointerEnter={() => {
                onNewsHold(true);
              }}
              onPointerLeave={() => {
                onNewsHold(false);
              }}
              type="button"
            >
              {news.action.label}
            </button>
          </>
        )}
      </span>
      <span
        className={styles.saves}
        data-tone={saves.tone}
        role="status"
        title={saves.text}
      >
        {saves.tone === "problem" ? <Icon name="warning" /> : null}
        {saves.tone === "waiting" ? <Icon name="clock" /> : null}
        {saves.tone === "calm" && saves.text === "Saved" ? (
          <Icon name="check" />
        ) : null}
        <span className={styles.words}>{saves.text}</span>
      </span>
      {linkTarget === null ? null : (
        <span className={styles.target} data-testid="link-target">
          {sbShownTarget(linkTarget)}
        </span>
      )}
    </footer>
  );
}
