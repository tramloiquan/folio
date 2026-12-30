//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { memo, type ReactNode, useLayoutEffect, useRef } from "react";

import { Button } from "../controls";
import { Editor } from "../editor";
import { MarkdownView } from "../markdown_tab";
import { NotebookView } from "../notebook_tab";

import { FileNotice } from "./FileNotice";
import styles from "./TabPanel.module.css";
import type { Workspace } from "./workspace";
import type { FileTab } from "./tab_content";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `TabPanel`. */
export interface TabPanelProps {
  readonly workspace: Workspace;
  readonly tab: FileTab;
  /** False while another tab is on the screen, and this one only stays drawn. */
  readonly isShown: boolean;
}

//////////////////////////////////////////////////////////////////////
// TAB PANEL COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Takes the focus out of a panel that leaves the screen, so the workspace sees
 *   that it is lost and gives it to the new tab
 *
 * @param panel - the panel
 * @example
 * Input: tpDropFocus(panel) with the focus in the frame of its page
 * Output: the focus is on the body of the document
 */
function tpDropFocus(panel: HTMLElement): void {
  let active = document.activeElement;
  if (panel.contains(active)) {
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (active instanceof HTMLElement) {
      active.blur();
    }
  }
}

/**
 * - Draws a file tab: a text in the editor, a Markdown file in its view, or one
 *   sentence for a file that did not open
 * - Stays drawn out of sight while another tab is open, when the workspace keeps
 *   its page, and is then drawn again only when its own tab changes
 *
 * @param props - the workspace, the tab, and whether it is on the screen
 * @returns the notice of the file with its content under it
 * @example
 * Input: a tab on the screen that was refused with "Folio cannot show this kind of file."
 * Output: that sentence in the middle of the area
 */
export const TabPanel = memo(function TabPanel({
  workspace,
  tab,
  isShown,
}: TabPanelProps): ReactNode {
  const { content } = tab;
  const panelRef = useRef<HTMLDivElement>(null);
  let body: ReactNode;

  useLayoutEffect(() => {
    if (!isShown && panelRef.current !== null) {
      tpDropFocus(panelRef.current);
    }
  }, [isShown]);

  if (content.kind === "text") {
    if (content.markdown !== null) {
      body = <MarkdownView isShown={isShown} tab={content.markdown} />;
    } else if (content.notebook !== null) {
      body = <NotebookView isShown={isShown} tab={content.notebook} />;
    } else {
      body = <Editor file={content.file} />;
    }
  } else if (content.kind === "excerpt") {
    body = <Editor file={content.file} />;
  } else if (content.kind === "opening" || content.kind === "refused") {
    body = (
      <div className={styles.message}>
        <p className={styles.sentence} role="status">
          {content.kind === "refused"
            ? content.message
            : content.isSlow
              ? "Opening…"
              : null}
        </p>
        {content.kind === "refused" && content.isRetryable ? (
          <Button
            label="Try again"
            onClick={() => {
              void workspace.openFile(tab.path);
            }}
          />
        ) : null}
      </div>
    );
  }
  return (
    <div
      className={styles.panel}
      data-shown={isShown ? "true" : "false"}
      ref={panelRef}
    >
      <div className={styles.notice}>
        <FileNotice tab={tab} workspace={workspace} />
      </div>
      <div className={styles.content}>{body}</div>
    </div>
  );
});
