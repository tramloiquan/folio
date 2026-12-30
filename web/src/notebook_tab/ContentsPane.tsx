//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useEffectEvent, useLayoutEffect, useRef } from "react";

import { ContentsPageFrame } from "./contents_page_frame";
import styles from "./ContentsPane.module.css";
import type { NotebookTab } from "./notebook_tab";
import type { NotebookSnapshot } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `ContentsPane`. */
export interface ContentsPaneProps {
  readonly tab: NotebookTab;
  readonly snapshot: NotebookSnapshot;
  /** The width of the column in px, which grows with the font size. */
  readonly width: number;
  /** Whether the cells keep their full width beside the column. */
  readonly hasRoom: boolean;
  /** The room that the scroll bar of the cells takes at the right, in px. */
  readonly end: number;
}

//////////////////////////////////////////////////////////////////////
// CONTENTS PANE COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Holds the frame with the contents of a notebook: a column beside the
 *   cells, or over all of them while its panel is open, where the page of the
 *   frame is clear around the panel
 * - Is hidden while neither shows, and never moved, since a moved frame loads again
 * - Gives the focus back to the chosen cell when the panel closes, with no scroll
 *
 * @param props - the tab and what it shows, and the size of the column
 * @returns the place of the frame
 * @example
 * Input: <ContentsPane tab={tab} snapshot={snapshot} width={272} hasRoom end={0} />
 * Output: the headings of the notebook at the right of its cells
 */
export function ContentsPane({
  tab,
  snapshot,
  width,
  hasRoom,
  end,
}: ContentsPaneProps): ReactNode {
  const { cellList, contents, fontSizePx } = snapshot;
  const holderRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<ContentsPageFrame | null>(null);
  const isListed = (contents.count ?? 0) > 0;
  let place = "hidden";
  if (isListed && contents.isOpen) {
    place = "panel";
  } else if (isListed && contents.isShown && hasRoom) {
    place = "side";
  }

  const open = useEffectEvent((holder: HTMLElement) => {
    return new ContentsPageFrame({
      container: holder,
      title: `Contents of ${tab.title}`,
      font: tab.font,
      isShown: contents.isShown,
      hasRoom,
      openEntryList: tab.contents.openEntryList,
      place: tab.contentsPlace,
      listener: {
        onState: (state) => {
          tab.contents.noteState(state);
        },
        onOpenEntries: (idList) => {
          tab.contents.noteOpenEntries(idList);
        },
        onHeading: (key, index) => {
          tab.goToHeading(key, index);
        },
        onTabKey: (key) => {
          tab.runTabKey(key);
        },
        onFailed: (message) => {
          tab.showProblem(message);
        },
      },
    });
  });

  useLayoutEffect(() => {
    const holder = holderRef.current;
    if (holder === null) {
      return undefined;
    }
    const frame = open(holder);
    frameRef.current = frame;
    const detach = tab.contents.attach(frame);
    return () => {
      detach();
      frame.close();
      frameRef.current = null;
    };
  }, [tab]);

  useLayoutEffect(() => {
    frameRef.current?.showCells(cellList);
  }, [tab, cellList]);

  useLayoutEffect(() => {
    frameRef.current?.setShown(contents.isShown);
  }, [tab, contents.isShown]);

  useLayoutEffect(() => {
    frameRef.current?.setRoom(hasRoom);
  }, [tab, hasRoom]);

  useLayoutEffect(() => {
    if (tab.font !== undefined) {
      frameRef.current?.setFont(tab.font);
    }
  }, [tab, fontSizePx]);

  // The frame would keep the focus out of sight, where no key of the notebook works
  useLayoutEffect(() => {
    if (place === "hidden" && frameRef.current?.hasFocus() === true) {
      // In the notebook of this list alone, since another one may stay drawn behind it
      holderRef.current?.parentElement
        ?.querySelector<HTMLElement>('[data-cell][data-chosen="true"]')
        ?.focus({ preventScroll: true });
    }
  }, [place]);

  return (
    <div
      className={styles.holder}
      data-place={place}
      ref={holderRef}
      style={{
        insetInlineEnd: `${String(end)}px`,
        ...(place === "panel" ? {} : { width: `${String(width)}px` }),
      }}
    />
  );
}
