//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type ReactNode,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import {
  Button,
  type Choice,
  ChoiceSwitch,
  IconButton,
  NoticeBar,
  Switch,
} from "../controls";
import { Editor, FindBar } from "../editor";
import { createModeKeyReader, endsModeChord } from "../frame_link";

import type { MarkdownMode, MarkdownTab } from "./markdown_tab";
import styles from "./MarkdownView.module.css";
import { PageFrame } from "./page_frame";
import { ScrollSync } from "./scroll_sync";
import { useMarkdownTab } from "./useMarkdownTab";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Whether the keys of this computer are the `Cmd` ones. */
const IS_MAC = navigator.platform.startsWith("Mac");

/** The word of the command key on this computer. */
const COMMAND_KEY = IS_MAC ? "Cmd" : "Ctrl";

/** The order of the switch, from reading to editing, each with the shortcut that no menu carries. */
const MODE_CHOICES: readonly Choice<MarkdownMode>[] = [
  { id: "page", label: "Page", hint: `${COMMAND_KEY}+Shift+V` },
  {
    id: "side_by_side",
    label: "Side by side",
    hint: `${COMMAND_KEY}+K, then V`,
  },
  { id: "source", label: "Source", hint: `${COMMAND_KEY}+Shift+V` },
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `MarkdownView`. */
export interface MarkdownViewProps {
  readonly tab: MarkdownTab;
  /** False while another tab is on the screen, and this page only stays drawn; true when left out. */
  readonly isShown?: boolean;
}

//////////////////////////////////////////////////////////////////////
// MARKDOWN VIEW COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the frame of a tab, and passes what the operator does in it to the tab
 *
 * @param container - the element that receives the frame
 * @param tab - the tab
 * @param sync - which scroll reports are the operator's own
 * @returns the frame
 * @example
 * Input: mvMakeFrame(holder, tab, new ScrollSync())
 * Output: a PageFrame in the holder
 */
function mvMakeFrame(
  container: HTMLElement,
  tab: MarkdownTab,
  sync: ScrollSync,
): PageFrame {
  return new PageFrame({
    container,
    title: `Rendered page of ${tab.title}`,
    folderNumber: tab.file.folderNumber,
    path: tab.file.path,
    readText: () => tab.file.readText(),
    place: tab.framePlace,
    isPageLight: tab.getSnapshot().isPageLight,
    isContentsShown: tab.getSnapshot().isContentsShown,
    openEntryList: tab.openEntryList,
    ...(tab.font === undefined ? {} : { font: tab.font }),
    listener: {
      onLine: (line) => {
        const verdict = sync.judgePage(
          tab.getSnapshot().mode,
          performance.now(),
        );
        if (verdict.isKept) {
          tab.noteLine(line);
        }
        if (verdict.isOtherDriven) {
          tab.file.scrollToLine(line);
        }
      },
      onLinkClick: (target) => {
        void tab.openLink(target);
      },
      onLinkHover: (target) => {
        tab.hoverLink(target);
      },
      onModeKey: (key) => {
        tab.runModeKey(key);
      },
      onTabKey: (key) => {
        tab.runTabKey(key);
      },
      onFindResult: (count, index) => {
        tab.noteFindResult(count, index);
      },
      onContents: (state) => {
        tab.noteContents(state);
      },
      onOpenEntries: (idList) => {
        tab.noteOpenEntries(idList);
      },
      onFailed: (message) => {
        tab.showNotice(message);
      },
    },
  });
}

/**
 * - Draws a Markdown file as a page, as source, or as both, under a toolbar with
 *   the mode switch, the Contents button, the Light page switch, and Open in
 *   browser
 * - The Contents button shows when the page has contents and is on the
 *   screen; it is pressed while the contents are on the screen, beside the
 *   page or in the panel
 * - Keeps the reading position across a change of mode, and moves both halves of
 *   Side by side to the same section
 * - Takes `Cmd+Shift+V`, `Cmd+K`, `V`, and `Cmd+K`, `L`, which no menu carries
 *
 * @param props - the tab
 * @returns the view, which fills the area around it
 * @example
 * Input: <MarkdownView tab={tab} />
 * Output: the toolbar with Page chosen, and the rendered page under it
 */
export function MarkdownView({
  tab,
  isShown = true,
}: MarkdownViewProps): ReactNode {
  const { mode, find, notice, isPageLight, isContentsShown, contents } =
    useMarkdownTab(tab);
  const isContentsButtonShown = contents.count > 0 && mode !== "source";
  const isContentsOnScreen = contents.hasRoom
    ? isContentsShown
    : contents.isOpen;
  const viewRef = useRef<HTMLDivElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<PageFrame | null>(null);
  const [sync] = useState(() => new ScrollSync());

  const isOnScreen = useEffectEvent(() => isShown);

  // Connects the tab, and removes the frame when the view goes
  useLayoutEffect(() => {
    const holder = holderRef.current;
    if (holder === null) {
      return undefined;
    }
    const detach = tab.attachView({
      buildBody: () => {
        frameRef.current ??= mvMakeFrame(holder, tab, sync);
        return frameRef.current.buildBody();
      },
      find: (query, direction) => {
        frameRef.current?.find(query, direction);
      },
      scrollToHeading: (anchor) => {
        frameRef.current?.scrollToHeading(anchor);
      },
      focusPage: () => {
        frameRef.current?.focus();
      },
      setFont: (font) => {
        frameRef.current?.setFont(font);
      },
      setPageLight: (isLight) => {
        frameRef.current?.setPageLight(isLight);
      },
      setContentsShown: (isShown) => {
        frameRef.current?.setContentsShown(isShown);
      },
      toggleContents: () => {
        frameRef.current?.toggleContents();
      },
    });
    const stopText = tab.file.subscribeText(() => {
      sync.noteEdit(performance.now());
      frameRef.current?.noteTextChanged();
    });
    const readModeKey = createModeKeyReader(
      navigator.platform.startsWith("Mac"),
    );
    let chordEndMs = 0;
    const isHere = (event: Event): boolean => {
      const view = viewRef.current;
      return (
        isOnScreen() &&
        (event.target === document.body ||
          (view !== null && event.composedPath().includes(view)))
      );
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!isHere(event)) {
        return;
      }
      const verdict = readModeKey(event, performance.now());
      chordEndMs = verdict.chordEndMs;
      if (verdict.isUsed) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (verdict.key !== null) {
        tab.runModeKey(verdict.key);
      }
    };
    // An input method types the V of the chord before its key press comes, so the text itself is refused
    const handleBeforeInput = (event: InputEvent): void => {
      const isChordLetter = endsModeChord(
        event.data,
        chordEndMs,
        performance.now(),
      );
      if (isHere(event) && event.inputType === "insertText" && isChordLetter) {
        event.preventDefault();
      }
    };
    // Before the editor sees the key, so the V of the chord is not typed
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("beforeinput", handleBeforeInput, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("beforeinput", handleBeforeInput, true);
      stopText();
      detach();
      frameRef.current?.close();
      frameRef.current = null;
    };
  }, [tab, sync]);

  // Puts both halves at the reading position after a change of mode
  useLayoutEffect(() => {
    const holder = holderRef.current;
    const isPageShown = mode !== "source";
    if (isPageShown && holder !== null) {
      frameRef.current ??= mvMakeFrame(holder, tab, sync);
    }
    frameRef.current?.setShown(isPageShown);
    const line = tab.readLine();
    sync.hold();
    const place = (): void => {
      if (line !== null && mode !== "page") {
        tab.file.scrollToLine(line);
      }
      if (line !== null && isPageShown) {
        frameRef.current?.scrollToLine(line);
      }
      if (tab.takeFocusRequest()) {
        if (mode === "page") {
          frameRef.current?.focus();
        } else {
          tab.file.focus();
        }
      }
      request = requestAnimationFrame(() => {
        sync.release();
      });
    };
    // Two frames of the screen, so both halves have their new size
    let request = requestAnimationFrame(() => {
      request = requestAnimationFrame(place);
    });
    return () => {
      cancelAnimationFrame(request);
      sync.release();
    };
  }, [tab, sync, mode]);

  // A page behind another tab is not drawn anew until it is back, and the text goes to the core as when it leaves the screen
  useLayoutEffect(() => {
    frameRef.current?.setShown(isShown && mode !== "source");
    if (!isShown) {
      void tab.file.handOver();
      if (tab.getSnapshot().contents.isOpen) {
        // The panel over a narrow page belongs to the moment, not to the page
        frameRef.current?.toggleContents();
      }
    }
  }, [tab, isShown, mode]);

  /**
   * - Follows a scroll of the editor, and moves the page in Side by side
   *
   * @param line - the first line on the screen
   * @example
   * Input: the editor scrolls to line 40 in Side by side
   * Output: the page shows the part of line 40
   */
  function handleSourceScroll(line: number): void {
    const verdict = sync.judgeSource(mode, performance.now());
    if (verdict.isKept) {
      tab.noteLine(line);
    }
    if (verdict.isOtherDriven) {
      frameRef.current?.scrollToLine(line);
    }
  }

  return (
    <div className={styles.view} ref={viewRef}>
      <div className={styles.toolbar}>
        <ChoiceSwitch
          choiceList={MODE_CHOICES}
          label="Markdown view"
          onChange={(next) => {
            tab.setMode(next);
          }}
          value={mode}
        />
        <div className={styles.tools}>
          {/* A narrow tab shows the icon alone, with its name on hover and on focus */}
          {isContentsButtonShown ? (
            <>
              <span className={styles.wide}>
                <Button
                  iconName="list_tree"
                  isPressed={isContentsOnScreen}
                  label="Contents"
                  onClick={() => {
                    tab.pressContents();
                  }}
                  variant="second"
                />
              </span>
              <span className={styles.narrow}>
                <IconButton
                  iconName="list_tree"
                  isPressed={isContentsOnScreen}
                  name="Contents"
                  onClick={() => {
                    tab.pressContents();
                  }}
                />
              </span>
            </>
          ) : null}
          <Switch
            iconName="sun"
            isOn={isPageLight}
            label="Light page"
            look="track"
            onChange={() => {
              tab.flipPageLight();
            }}
          />
          <span className={styles.wide}>
            <Button
              iconName="external"
              label="Open in browser"
              onClick={() => {
                void tab.openInBrowser();
              }}
              variant="second"
            />
          </span>
          <span className={styles.narrow}>
            <IconButton
              iconName="external"
              name="Open in browser"
              onClick={() => {
                void tab.openInBrowser();
              }}
              tipSide="below"
            />
          </span>
        </div>
      </div>
      {notice === null ? null : (
        <NoticeBar
          message={notice}
          onDismiss={() => {
            tab.showNotice(null);
          }}
          tone="red"
        />
      )}
      <div
        className={styles.content}
        data-mode={mode}
        data-page={isPageLight ? "light" : "dark"}
      >
        {mode === "page" ? null : (
          <div className={styles.source}>
            <Editor file={tab.file} onScroll={handleSourceScroll} />
          </div>
        )}
        {/* Never moved or removed, since a moved frame loads again */}
        <div className={styles.page}>
          {mode === "page" && find.isOpen ? (
            <FindBar
              count={find.count}
              focusRequest={find.focusRequest}
              onClose={() => {
                tab.closeFind();
              }}
              onNext={() => {
                tab.findNext();
              }}
              onPrevious={() => {
                tab.findPrevious();
              }}
              onQueryChange={(query) => {
                tab.changeFind(query);
              }}
              query={find.query}
            />
          ) : null}
          <div className={styles.holder} ref={holderRef} />
        </div>
      </div>
    </div>
  );
}
