//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  Component,
  type ErrorInfo,
  type ReactNode,
  useSyncExternalStore,
} from "react";

import { logger as rootLogger } from "../sysconf";

import styles from "./App.module.css";
import type { WindowSession } from "./window_session";
import { LaterLeaveQuestion } from "./workspace_loader";

const logger = rootLogger.bind({ src: "src/app/RootErrorBoundary.tsx" });

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `RootErrorBoundary`. */
export interface RootErrorBoundaryProps {
  readonly session: WindowSession;
  readonly children: ReactNode;
}

interface RootErrorBoundaryState {
  readonly isBroken: boolean;
}

//////////////////////////////////////////////////////////////////////
// ROOT ERROR BOUNDARY COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the plain message of a broken screen, and the question of the open
 *   workspace when closing the window would lose an edit
 *
 * @param props - the session of this window
 * @returns the message, and the question when one is open
 * @example
 * Input: <RootErrorBoundaryMessage session={session} /> with a folder open
 * Output: "This screen stopped working", and the question once the window closes with an edit that cannot be saved
 */
function RootErrorBoundaryMessage({
  session,
}: {
  readonly session: WindowSession;
}): ReactNode {
  const { state } = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
  );
  return (
    <main className={styles.message}>
      <div className={styles.column} role="alert">
        <h1 className={styles.title}>This screen stopped working</h1>
        <p className={styles.text}>
          Close the window to leave it. Folio saves your edits first, and asks
          if one cannot be saved.
        </p>
      </div>
      {state.status === "workspace" ? (
        <LaterLeaveQuestion workspace={state.workspace} />
      ) : null}
    </main>
  );
}

/** Shows one plain message in place of a screen that broke. */
export class RootErrorBoundary extends Component<
  RootErrorBoundaryProps,
  RootErrorBoundaryState
> {
  override state: RootErrorBoundaryState = { isBroken: false };

  /**
   * - Marks the page as broken, so the next draw shows the message
   *
   * @returns the new state
   * @example
   * Input: a screen that throws while it draws
   * Output: { isBroken: true }
   */
  static getDerivedStateFromError(): RootErrorBoundaryState {
    return { isBroken: true };
  }

  /**
   * - Logs the error and where in the screen it happened
   *
   * @param error - what the screen threw
   * @param info - the component stack
   * @example
   * Input: Error("x is undefined") from the tab strip
   * Output: the log line screen_broken with the error and the stack
   */
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    logger.error("screen_broken", {
      error,
      componentStack: info.componentStack,
    });
  }

  /**
   * - Draws the screen, or the message once it broke
   *
   * @returns the children, or the message and the question
   * @example
   * Input: render() after getDerivedStateFromError
   * Output: "This screen stopped working"
   */
  override render(): ReactNode {
    return this.state.isBroken ? (
      <RootErrorBoundaryMessage session={this.props.session} />
    ) : (
      this.props.children
    );
  }
}
