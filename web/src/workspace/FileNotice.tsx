//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { CoreError } from "../bridge_client";
import { Button, NoticeBar } from "../controls";

import { failureReason, isConnectionFailure, placeName } from "./state_words";
import { useWorkspace } from "./useWorkspace";
import type { Workspace } from "./workspace";
import type { OpenTab } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `FileNotice`. */
export interface FileNoticeProps {
  readonly workspace: Workspace;
  readonly tab: OpenTab;
}

//////////////////////////////////////////////////////////////////////
// FILE NOTICE COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws what is wrong with a file over its text, with the answers to it
 * - Draws nothing for a file that saves as usual, or that waits for a lost
 *   server, which the bar of the window names
 *
 * @param props - the workspace, which carries the answers out, and the tab
 * @returns an amber or a red bar, or nothing
 * @example
 * Input: a tab whose file changed while an edit waited
 * Output: an amber bar with Load the other version and Keep my version
 */
export function FileNotice({ workspace, tab }: FileNoticeProps): ReactNode {
  const { id, saveState, isReadOnlyNoted, content } = tab;
  const { isConnectionLost } = useWorkspace(workspace);
  const place = placeName(workspace.folder);
  const isWaitingForServer = isConnectionLost && isConnectionFailure(saveState);
  // The keys keep one button from turning into the other with the focus on it
  const keepButton = (
    <Button
      key="keep"
      label="Keep my version"
      onClick={() => {
        void workspace.keepMyVersion(id);
      }}
    />
  );
  let notice: ReactNode = null;
  if (content.kind === "excerpt") {
    notice = (
      <NoticeBar iconName="info" message={content.message} tone="amber" />
    );
  } else if (
    saveState?.status === "conflict" &&
    saveState.change === "deleted"
  ) {
    notice = (
      <NoticeBar
        actionList={keepButton}
        message={`This file was deleted on ${place}. Your text is kept here.`}
        tone="amber"
      />
    );
  } else if (saveState?.status === "conflict" && saveState.isOtherShown) {
    notice = (
      <NoticeBar
        actionList={keepButton}
        message="This is the other version. Undo brings your own text back."
        tone="amber"
      />
    );
  } else if (saveState?.status === "conflict") {
    notice = (
      <NoticeBar
        actionList={
          <>
            <Button
              key="load"
              label="Load the other version"
              onClick={() => {
                void workspace.loadOtherVersion(id);
              }}
            />
            {keepButton}
          </>
        }
        message={`This file changed on ${place} after you opened it. Your text is kept here.`}
        tone="amber"
      />
    );
  } else if (saveState?.status === "failed" && !isWaitingForServer) {
    const reason = failureReason(new CoreError(saveState.failure));
    notice = (
      <NoticeBar
        actionList={
          <Button
            label="Try again"
            onClick={() => {
              if (content.kind === "text") {
                void content.file.handOver();
              }
            }}
          />
        }
        message={`This file could not be saved: ${reason}. Your edits are kept here.`}
        tone="red"
      />
    );
  } else if (isReadOnlyNoted) {
    notice = (
      <NoticeBar
        iconName="info"
        message="This file is not UTF-8 text, so Folio shows it but cannot change it."
        onDismiss={() => {
          workspace.dismissReadOnly(id);
        }}
        tone="amber"
      />
    );
  }
  return notice;
}
