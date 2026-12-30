//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useEffect, useRef } from "react";

import { Button, NoticeBar } from "../controls";
import styles from "./TerminalView.module.css";
import type { TerminalSession, TerminalSnapshot } from "./terminal_session";
import { useTerminalSession } from "./useTerminalSession";

//////////////////////////////////////////////////////////////////////
// TERMINAL VIEW COMPONENT
//////////////////////////////////////////////////////////////////////

/** Props of `TerminalView`. */
export interface TerminalViewProps {
  readonly session: TerminalSession;
  /** Whether the terminal tab is the open tab; a hidden view keeps its size. */
  readonly isShown: boolean;
}

/** Props of `TerminalViewNotes`. */
interface TerminalViewNotesProps {
  readonly snapshot: TerminalSnapshot;
  readonly onStartAgain: () => void;
}

/**
 * - Draws the notes under the screen: the start, a blocked clipboard write,
 *   and an ended, lost, or failed shell with **Start again**
 *
 * @param props - the snapshot and the handler of Start again
 * @returns the notes, or nothing
 * @example
 * Input: { status: "ended", note: "The shell ended with exit code 0.", ... }
 * Output: an amber bar with the sentence and a Start again button
 */
function TerminalViewNotes({
  snapshot,
  onStartAgain,
}: TerminalViewNotesProps): ReactNode {
  const isStarting =
    snapshot.status === "loading" || snapshot.status === "starting";
  const isGone =
    snapshot.status === "ended" ||
    snapshot.status === "lost" ||
    snapshot.status === "failed";
  const blockedWords = `Blocked ${String(snapshot.blockedCount)} ${
    snapshot.blockedCount === 1 ? "attempt" : "attempts"
  } to write the clipboard.`;
  return (
    <div className={styles.notes}>
      {isStarting ? (
        <NoticeBar
          iconName="clock"
          message="Starting the terminal."
          tone="amber"
        />
      ) : null}
      {snapshot.blockedCount > 0 ? (
        <NoticeBar message={blockedWords} tone="amber" />
      ) : null}
      {isGone ? (
        <NoticeBar
          actionList={
            <Button
              label="Start again"
              onClick={onStartAgain}
              variant="second"
            />
          }
          message={snapshot.note}
          tone={snapshot.status === "failed" ? "red" : "amber"}
        />
      ) : null}
    </div>
  );
}

/**
 * - Draws the content of the terminal tab: the screen over the whole content
 *   area, and the notes under it
 * - Shows the screen of the session in its box when it mounts, which starts
 *   the shell, and lets go of the box when it unmounts
 * - Stays drawn while another tab shows, out of sight at its full size, so the
 *   shell is never resized and the screen keeps its scroll place
 *
 * @param props - the session, and whether its tab is the open one
 * @returns the view
 * @example
 * Input: <TerminalView session={session} isShown />
 * Output: a prompt over the content area, named "Terminal: This computer"
 */
export function TerminalView({
  session,
  isShown,
}: TerminalViewProps): ReactNode {
  const snapshot = useTerminalSession(session);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const box = boxRef.current;
    let observer: ResizeObserver | null = null;
    if (box !== null) {
      session.attach(box);
      observer = new ResizeObserver(() => {
        session.fit();
      });
      observer.observe(box);
    }
    return () => {
      observer?.disconnect();
      if (box !== null) {
        session.detach(box);
      }
    };
  }, [session]);

  return (
    <section
      aria-hidden={!isShown}
      aria-label={snapshot.title}
      className={styles.view}
      data-shown={isShown}
    >
      <div className={styles.screen} ref={boxRef} />
      <TerminalViewNotes
        onStartAgain={() => {
          void session.restart();
        }}
        snapshot={snapshot}
      />
    </section>
  );
}
