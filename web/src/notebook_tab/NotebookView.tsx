//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
} from "react";

import { NoticeBar } from "../controls";
import { Editor, FindBar, readFindKey } from "../editor";

import { CellList } from "./CellList";
import type { NotebookFindState } from "./notebook_find";
import { isMacPlatform } from "./notebook_keys";
import type { NotebookTab } from "./notebook_tab";
import { describeNotice } from "./notebook_words";
import { NotebookNotice } from "./NotebookNotice";
import { NotebookToolbar } from "./NotebookToolbar";
import styles from "./NotebookView.module.css";
import { useNotebookTab } from "./useNotebookTab";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** What the bar says when Replace was asked for. */
const NO_REPLACE_NOTE =
  "Replace does not work in a notebook yet. Find looks through the text of the cells, without their outputs.";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `NotebookViewFind`. */
interface NotebookViewFindProps {
  readonly tab: NotebookTab;
  readonly find: NotebookFindState;
}

/** Props of `NotebookView`. */
export interface NotebookViewProps {
  readonly tab: NotebookTab;
  /** False while another tab is on the screen, and these cells only stay drawn; true when left out. */
  readonly isShown?: boolean;
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK VIEW COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Carries out a key of Find while the bar is open
 *
 * @param tab - the tab
 * @param event - the key press
 * @returns whether it was one
 * @example
 * Input: nvRunFindKey(tab, the press of F3)
 * Output: true, and the next match is in view
 */
function nvRunFindKey(
  tab: NotebookTab,
  event: globalThis.KeyboardEvent,
): boolean {
  const { find } = tab;
  const { isOpen, isMatchCase, isRegex } = find.state;
  const key = isOpen ? readFindKey(event, isMacPlatform()) : null;
  switch (key) {
    case "next":
      find.next();
      break;
    case "previous":
      find.previous();
      break;
    case "match_case":
      find.change({ isMatchCase: !isMatchCase });
      break;
    case "regex":
      find.change({ isRegex: !isRegex });
      break;
    case null:
      break;
  }
  return key !== null;
}

/**
 * - Draws the find bar of the editor over the cells, with its two switches,
 *   and with a line that says so when Replace was asked for
 *
 * @param props - the tab and the state of its find
 * @returns the bar
 * @example
 * Input: <NotebookViewFind tab={tab} find={the third of 12 matches of "load"} />
 * Output: the field with "load", 3 of 12, and the buttons
 */
function NotebookViewFind({ tab, find }: NotebookViewFindProps): ReactNode {
  return (
    <FindBar
      count={find.count}
      errorMessage={find.errorMessage}
      focusRequest={find.focusRequest}
      note={find.isReplaceAsked ? NO_REPLACE_NOTE : null}
      onClose={() => {
        tab.closeFind();
      }}
      onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
        if (nvRunFindKey(tab, event.nativeEvent)) {
          event.preventDefault();
        }
      }}
      onNext={() => {
        tab.find.next();
      }}
      onPrevious={() => {
        tab.find.previous();
      }}
      onQueryChange={(query) => {
        tab.find.change({ query });
      }}
      query={find.query}
      switches={{
        isMatchCase: find.isMatchCase,
        isRegex: find.isRegex,
        onMatchCaseChange: (isMatchCase) => {
          tab.find.change({ isMatchCase });
        },
        onRegexChange: (isRegex) => {
          tab.find.change({ isRegex });
        },
      }}
    />
  );
}

/**
 * - Draws a notebook as cells under a toolbar and the one notice that matters
 *   most, or a file that is no notebook as text in the editor, with its notice
 *   and no toolbar
 * - Takes the keys of Find in the cells while the bar is open, and `Escape` of
 *   command mode closes it
 * - Hands the text over at once when the cells leave the screen, and when
 *   the window loses the focus or is hidden, as the editor does for a text
 *
 * @param props - the tab
 * @returns the view, which fills the area around it
 * @example
 * Input: <NotebookView tab={tab} />
 * Output: the toolbar, and the cells of the notebook under it
 */
export function NotebookView({
  tab,
  isShown = true,
}: NotebookViewProps): ReactNode {
  const snapshot = useNotebookTab(tab);
  const { viewKind, problem, find } = snapshot;
  const contentRef = useRef<HTMLDivElement>(null);
  const notice = describeNotice(snapshot, tab.rootName);

  useEffect(() => {
    const handleLeave = (): void => {
      void tab.file.handOver();
    };
    window.addEventListener("blur", handleLeave);
    window.addEventListener("pagehide", handleLeave);
    document.addEventListener("visibilitychange", handleLeave);
    return () => {
      window.removeEventListener("blur", handleLeave);
      window.removeEventListener("pagehide", handleLeave);
      document.removeEventListener("visibilitychange", handleLeave);
      handleLeave();
    };
  }, [tab]);

  // The text goes to the core when another tab comes in front, as when it leaves the screen
  useEffect(() => {
    if (!isShown) {
      void tab.file.handOver();
      tab.contents.closePanel();
    }
  }, [tab, isShown]);

  const handleCellKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const isInBar =
      event.target instanceof Element &&
      event.target.closest('[role="search"]') !== null;
    const isEscape =
      event.key === "Escape" && find.isOpen && snapshot.mode === "command";
    if (!isInBar && isEscape) {
      event.preventDefault();
      tab.closeFind();
    } else if (!isInBar && nvRunFindKey(tab, event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  // Before the editor of a cell sees the key, which has a find of its own for it
  useEffect(() => {
    const content = contentRef.current;
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      handleCellKey(event);
    };
    content?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      content?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, []);

  return (
    <div className={styles.view}>
      {viewKind === "text" ? null : (
        <NotebookToolbar snapshot={snapshot} tab={tab} />
      )}
      {notice === null ? null : (
        <NotebookNotice
          content={notice}
          onAction={(action) => {
            void tab.runNoticeAction(action, notice.command?.text ?? null);
          }}
        />
      )}
      {problem === null ? null : (
        <NoticeBar
          message={problem}
          onDismiss={() => {
            tab.showProblem(null);
          }}
          tone="red"
        />
      )}
      <div className={styles.content} ref={contentRef}>
        {find.isOpen ? <NotebookViewFind find={find} tab={tab} /> : null}
        {viewKind === "text" ? (
          <Editor file={tab.file} />
        ) : (
          // Another notebook gets cells and a frame of its own
          <CellList key={tab.file.path} snapshot={snapshot} tab={tab} />
        )}
      </div>
    </div>
  );
}
