//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type ReactNode,
  useEffectEvent,
  useLayoutEffect,
  useRef,
} from "react";

import styles from "./Editor.module.css";
import type { EditorFile } from "./editor_file";
import { FindBar } from "./FindBar";
import { useEditorFile } from "./useEditorFile";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `Editor`. */
export interface EditorProps {
  readonly file: EditorFile;
  /** Whether the text takes the focus when it appears. */
  readonly isFocusedAtStart?: boolean;
  /** Gets the first line on the screen, counted from 1, after each scroll. */
  readonly onScroll?: (line: number) => void;
}

//////////////////////////////////////////////////////////////////////
// EDITOR COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the text of a file with its line numbers, colors, and find bar, and fills the area around it
 * - Hands the text over at once when it leaves the screen, and when the window loses the focus or is hidden
 *
 * @param props - the file, whether it takes the focus, and what follows its scrolling
 * @returns the text area, with the find bar over it while the bar is open
 * @example
 * Input: <Editor file={file} isFocusedAtStart />
 * Output: the text of the file with the cursor in it
 */
export function Editor({
  file,
  isFocusedAtStart = false,
  onScroll,
}: EditorProps): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null);
  const { find, isReadOnly } = useEditorFile(file);

  const attach = useEffectEvent((host: HTMLElement) =>
    file.attach({
      // In a shadow root the styles of the text pass the window's content policy
      root: host.shadowRoot ?? host.attachShadow({ mode: "open" }),
      isFocused: isFocusedAtStart,
      onScroll: (line) => onScroll?.(line),
    }),
  );

  // Runs its cleanup while the text is still in the page, so its reading position can be read
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return undefined;
    }
    const detach = attach(host);
    const handleLeave = (): void => {
      void file.handOver();
    };
    window.addEventListener("blur", handleLeave);
    window.addEventListener("pagehide", handleLeave);
    document.addEventListener("visibilitychange", handleLeave);
    return () => {
      window.removeEventListener("blur", handleLeave);
      window.removeEventListener("pagehide", handleLeave);
      document.removeEventListener("visibilitychange", handleLeave);
      detach();
    };
  }, [file]);

  /**
   * - Runs a shortcut of the editor while the focus is in the find bar
   *
   * @param event - the key press
   * @example
   * Input: F3 in the find field
   * Output: the next match is selected, and the page does nothing else with the key
   */
  function handleFindKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (file.runFindKey(event.nativeEvent)) {
      event.preventDefault();
    }
  }

  return (
    <div className={styles.area}>
      {find.isOpen ? (
        <FindBar
          count={find.count}
          errorMessage={find.errorMessage}
          focusRequest={find.focusRequest}
          onClose={() => file.closeFind()}
          onKeyDown={handleFindKeyDown}
          onNext={() => file.findNext()}
          onPrevious={() => file.findPrevious()}
          onQueryChange={(query) => file.changeFind({ query })}
          query={find.query}
          replace={
            find.isReplaceShown && !isReadOnly
              ? {
                  replacement: find.replacement,
                  onReplacementChange: (replacement) =>
                    file.changeFind({ replacement }),
                  onReplace: () => file.replaceNext(),
                  onReplaceAll: () => file.replaceAll(),
                }
              : undefined
          }
          switches={{
            isMatchCase: find.isMatchCase,
            isRegex: find.isRegex,
            onMatchCaseChange: (isMatchCase) =>
              file.changeFind({ isMatchCase }),
            onRegexChange: (isRegex) => file.changeFind({ isRegex }),
          }}
        />
      ) : null}
      <div className={styles.text} ref={hostRef} />
    </div>
  );
}
