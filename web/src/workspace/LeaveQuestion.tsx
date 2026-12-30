//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { ConfirmDialog } from "../controls";

import { listNames } from "./tab_names";
import { useWorkspace } from "./useWorkspace";
import type { Workspace } from "./workspace";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `LeaveQuestion`. */
export interface LeaveQuestionProps {
  readonly workspace: Workspace;
}

//////////////////////////////////////////////////////////////////////
// LEAVE QUESTION COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the question before edits are lost or a running program ends, or
 *   nothing while none is open
 * - Needs only the workspace, so a page whose screen is broken can draw it too
 *
 * @param props - the workspace
 * @returns a dialog that names the files or the terminal, with the focus on Go back
 * @example
 * Input: closeTab for docs/a.md, whose save fails
 * Output: "The edits in docs/a.md are not saved." with Go back and Close and lose the edits
 */
export function LeaveQuestion({ workspace }: LeaveQuestionProps): ReactNode {
  const { questionList, programQuestion } = useWorkspace(workspace);
  if (programQuestion !== null) {
    return (
      <ConfirmDialog
        cancelLabel="Go back"
        confirmLabel="End and close"
        isDanger
        message={`A program still runs in ${programQuestion}. Closing ends it.`}
        onCancel={() => {
          workspace.answerQuestion(false);
        }}
        onConfirm={() => {
          workspace.answerQuestion(true);
        }}
        title="End the running program?"
      />
    );
  }
  if (questionList === null) {
    return null;
  }
  return (
    <ConfirmDialog
      cancelLabel="Go back"
      confirmLabel="Close and lose the edits"
      isDanger
      message={`The edits in ${listNames(questionList)} are not saved. If you close now, they are lost for good.`}
      onCancel={() => {
        workspace.answerQuestion(false);
      }}
      onConfirm={() => {
        workspace.answerQuestion(true);
      }}
      title="Close without saving?"
    />
  );
}
