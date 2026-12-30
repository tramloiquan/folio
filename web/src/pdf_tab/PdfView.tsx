//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import {
  Button,
  IconButton,
  NoticeBar,
  splitHiddenMarks,
  TextField,
} from "../controls";
import { FindBar } from "../editor";

import type { PdfSnapshot, PdfTab } from "./pdf_tab";
import { PdfPageFrame } from "./pdf_page_frame";
import {
  DAMAGED_SENTENCE,
  describeProgress,
  LOCKED_SENTENCE,
  readPageNumber,
} from "./pdf_words";
import styles from "./PdfView.module.css";
import { usePdfTab } from "./usePdfTab";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `PdfView`. */
export interface PdfViewProps {
  readonly tab: PdfTab;
  /** False for a tab that is not on the screen; the view then takes no room. */
  readonly isShown?: boolean;
}

/** What the page field, the toolbar, and the panel draw from. */
interface PdfViewPartProps {
  readonly tab: PdfTab;
  readonly snapshot: PdfSnapshot;
}

//////////////////////////////////////////////////////////////////////
// PDF VIEW COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the page field: a text that shows the page, and jumps on `Enter`
 * - Keeps what the operator types until `Enter`, `Escape`, or leaving the field
 *
 * @param props - the tab and its snapshot
 * @returns the field
 * @example
 * Input: <PdfViewPageField tab={tab} snapshot={snapshot} /> at page 3
 * Output: a field that holds "3"
 */
function PdfViewPageField({ tab, snapshot }: PdfViewPartProps): ReactNode {
  const [draft, setDraft] = useState<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const { pageFocusRequest } = snapshot;
  const isReady = snapshot.load.status === "ready";
  const shown = isReady ? (draft ?? String(snapshot.pageNumber)) : "";

  useEffect(() => {
    if (pageFocusRequest > 0) {
      fieldRef.current?.focus();
      fieldRef.current?.select();
    }
  }, [pageFocusRequest]);

  /**
   * - Jumps to the typed page, or puts the shown page back when the text is no page
   *
   * @example
   * Input: Enter with "12" typed in a file of 24 pages
   * Output: the frame goes to page 12
   */
  function handleEnter(): void {
    const page =
      draft === null ? null : readPageNumber(draft, snapshot.pageCount);
    if (page !== null) {
      tab.goToPage(page);
    }
    setDraft(null);
  }

  return (
    <div
      className={styles.pageField}
      onBlur={() => {
        setDraft(null);
      }}
    >
      <TextField
        isDisabled={!isReady}
        isLabelHidden
        label="Page"
        onChange={setDraft}
        onEnter={handleEnter}
        onEscape={() => {
          setDraft(null);
        }}
        ref={fieldRef}
        value={shown}
      />
    </div>
  );
}

/**
 * - Draws the toolbar, from left to right: the page field with the page
 *   count, Zoom out, the zoom value, Zoom in, Fit width, Find, and Open in
 *   browser at the right end
 *
 * @param props - the tab and its snapshot
 * @returns the toolbar
 * @example
 * Input: <PdfViewToolbar tab={tab} snapshot={snapshot} /> with 24 pages at 120%
 * Output: "3" "of 24", "−", "120%", "+", "Fit width", "Find", "Open in browser"
 */
function PdfViewToolbar({ tab, snapshot }: PdfViewPartProps): ReactNode {
  const isReady = snapshot.load.status === "ready";
  return (
    <div aria-label="PDF" className={styles.toolbar} role="toolbar">
      <div className={styles.group}>
        <PdfViewPageField snapshot={snapshot} tab={tab} />
        <span className={styles.pageOf}>
          {isReady ? `of ${snapshot.pageCount.toLocaleString("en")}` : ""}
        </span>
      </div>
      <div className={styles.group}>
        <IconButton
          iconName="minus"
          isDisabled={!isReady}
          name="Zoom out"
          onClick={() => {
            tab.zoomOut();
          }}
        />
        <output aria-label="Zoom" className={styles.zoomValue}>
          {isReady ? `${String(snapshot.zoomPercent)}%` : ""}
        </output>
        <IconButton
          iconName="plus"
          isDisabled={!isReady}
          name="Zoom in"
          onClick={() => {
            tab.zoomIn();
          }}
        />
      </div>
      <Button
        isDisabled={!isReady}
        label="Fit width"
        onClick={() => {
          tab.fitWidth();
        }}
        variant="second"
      />
      <Button
        isDisabled={!isReady}
        label="Find"
        onClick={() => {
          tab.openFind();
        }}
        variant="second"
      />
      <div className={styles.spacer} />
      <Button
        iconName="external"
        label="Open in browser"
        onClick={() => {
          void tab.openInBrowser();
        }}
        variant="second"
      />
    </div>
  );
}

/**
 * - Draws the panel over the pages for what cannot be read yet or at all:
 *   the loading with its progress and Cancel, a stopped or failed load, a
 *   locked file, and a damaged one
 *
 * @param props - the tab and its snapshot
 * @returns the panel, or nothing once the pages show
 * @example
 * Input: <PdfViewPanel tab={tab} snapshot={snapshot} /> while 12.3 of 40.1 MB are read
 * Output: "Loading a.pdf", a progress bar, "12.3 MB of 40.1 MB", and Cancel
 */
function PdfViewPanel({ tab, snapshot }: PdfViewPartProps): ReactNode {
  const { load } = snapshot;
  const name = <bdi>{splitHiddenMarks(tab.title).join("")}</bdi>;
  const openButton = (
    <Button
      iconName="external"
      label="Open in browser"
      onClick={() => {
        void tab.openInBrowser();
      }}
      variant="second"
    />
  );
  let body: ReactNode = null;
  switch (load.status) {
    case "ready":
      break;
    case "loading":
      body = load.isSlow ? (
        <>
          <p className={styles.panelTitle}>Loading {name}</p>
          <progress
            aria-label="Loading progress"
            className={styles.progress}
            max={load.byteCount > 0 ? load.byteCount : undefined}
            value={load.byteCount > 0 ? load.readByteCount : undefined}
          />
          {load.byteCount > 0 ? (
            <p className={styles.panelText}>
              {describeProgress(load.readByteCount, load.byteCount)}
            </p>
          ) : null}
          <Button
            label="Cancel"
            onClick={() => {
              tab.cancel();
            }}
            variant="second"
          />
        </>
      ) : null;
      break;
    case "opening":
      body = <p className={styles.panelTitle}>Opening {name}</p>;
      break;
    case "cancelled":
      body = (
        <>
          <p className={styles.panelTitle}>Loading was cancelled.</p>
          <Button
            label="Load again"
            onClick={() => {
              tab.retry();
            }}
            variant="main"
          />
        </>
      );
      break;
    case "locked":
    case "damaged":
      body = (
        <>
          <p className={styles.panelTitle}>
            {load.status === "locked" ? LOCKED_SENTENCE : DAMAGED_SENTENCE}
          </p>
          {openButton}
        </>
      );
      break;
    case "failed":
      body = (
        <>
          <p className={styles.panelTitle}>{load.message}</p>
          <div className={styles.actions}>
            <Button
              label="Try again"
              onClick={() => {
                tab.retry();
              }}
              variant="main"
            />
            {openButton}
          </div>
        </>
      );
      break;
  }
  return load.status === "ready" ? null : (
    <div className={styles.panel} role="status">
      <div className={styles.panelBody}>{body}</div>
    </div>
  );
}

/**
 * - Draws a PDF file under a toolbar, with a find bar and a panel for what
 *   cannot be read
 * - Makes the frame when it mounts and removes it when it unmounts, and starts
 *   the load of the tab if nobody did
 *
 * @param props - the tab, and whether it is on the screen
 * @returns the view, which fills the area around it
 * @example
 * Input: <PdfView tab={tab} />
 * Output: the toolbar, and the pages of the file under it
 */
export function PdfView({ tab, isShown = true }: PdfViewProps): ReactNode {
  const snapshot = usePdfTab(tab);
  const holderRef = useRef<HTMLDivElement>(null);
  const { find, notice } = snapshot;

  // Makes the frame, and gives it to the tab, which hands it the file
  useLayoutEffect(() => {
    const holder = holderRef.current;
    if (holder === null) {
      return undefined;
    }
    const frame = new PdfPageFrame({
      container: holder,
      title: `PDF pages of ${splitHiddenMarks(tab.title).join("")}`,
      place: tab.framePlace,
      onMessage: (message) => {
        tab.hearFrame(message);
      },
    });
    const detach = tab.attachFrame(frame);
    tab.start();
    return () => {
      detach();
      frame.close();
    };
  }, [tab]);

  return (
    <div className={styles.view} data-shown={isShown ? "true" : "false"}>
      <PdfViewToolbar snapshot={snapshot} tab={tab} />
      {notice === null ? null : (
        <NoticeBar
          message={notice.message}
          onDismiss={() => {
            tab.showNotice(null);
          }}
          tone={notice.tone}
        />
      )}
      <div className={styles.page}>
        {/* Never moved or removed, since a moved frame loads again */}
        <div className={styles.holder} ref={holderRef} />
        <PdfViewPanel snapshot={snapshot} tab={tab} />
        {find.isOpen ? (
          <FindBar
            count={find.count}
            errorMessage={find.message}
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
      </div>
    </div>
  );
}
