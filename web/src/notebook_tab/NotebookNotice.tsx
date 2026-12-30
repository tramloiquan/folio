//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { Button, Icon, NoticeBar, WaitBar } from "../controls";

import type { NotebookNoticeContent, NoticeAction } from "./notebook_words";
import styles from "./NotebookNotice.module.css";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The words on the button of each action. */
const ACTION_LABEL_MAP: Readonly<Record<NoticeAction, string>> = {
  copy_command: "Copy command",
  search_again: "Search again",
  try_again: "Try again",
  restart_python: "Restart Python",
  start_python: "Start Python",
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `NotebookNotice`. */
export interface NotebookNoticeProps {
  readonly content: NotebookNoticeContent;
  readonly onAction: (action: NoticeAction) => void;
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK NOTICE COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the notice of a notebook: a bar for what needs an answer, and a
 *   quiet line for what only tells, with a waiting bar while it waits
 * - A screen reader announces it without a move of the focus
 *
 * @param props - what it says, and what its buttons do
 * @returns the notice
 * @example
 * Input: <NotebookNotice content={the notice of a missing environment} onAction={run} />
 * Output: an amber bar with `uv sync` in research/, and Copy command
 */
export function NotebookNotice({
  content,
  onAction,
}: NotebookNoticeProps): ReactNode {
  const { tone, message, command, actions, isWaiting } = content;
  return tone === "info" ? (
    <div className={styles.line} role="status">
      <Icon name="info" />
      <p className={styles.words}>{message}</p>
      {isWaiting ? (
        <div className={styles.wait}>
          <WaitBar />
        </div>
      ) : null}
    </div>
  ) : (
    <NoticeBar
      actionList={actions.map((action) => (
        <Button
          key={action}
          label={ACTION_LABEL_MAP[action]}
          onClick={() => {
            onAction(action);
          }}
        />
      ))}
      detail={
        command === null ? null : (
          <>
            {" Run "}
            <code className={styles.command}>{command.text}</code>
            {" in "}
            <code className={styles.command}>{command.folder}</code>
            {", then search again."}
          </>
        )
      }
      message={message}
      tone={tone}
    />
  );
}
