//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "../controls";
import type { CellEditor } from "../editor";

import { CellBox } from "./CellBox";
import styles from "./CellList.module.css";
import {
  CELL_GAP,
  type CellSize,
  countAnchorShift,
  countBoxHeight,
  findReading,
  isSourceOpen,
  layoutCells,
  LIST_END,
  LIST_START,
  listNearKeys,
  measureContents,
  type NotebookLayout,
} from "./cell_layout";
import { ContentsPane } from "./ContentsPane";
import {
  createNotebookKeyReader,
  isMacPlatform,
  isTypingKey,
} from "./notebook_keys";
import { NotebookPageFrame } from "./notebook_page_frame";
import type { NotebookTab, PlaceWish } from "./notebook_tab";
import type { NotebookSnapshot } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The size of the code font of the design, in px. */
const DESIGN_FONT_PX = 14;

/** The height of a line of code, as a multiple of its size, as `--line-editor` says. */
const LINE_HEIGHT = 22 / 14;

/** The parts of a view height after which the cells near the view are listed again. */
const NEAR_STEPS = 4;

/** The room over the first line of a code box, in px. */
const BOX_PADDING = 12;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `CellList`. */
export interface CellListProps {
  readonly tab: NotebookTab;
  readonly snapshot: NotebookSnapshot;
}

/** A place that was brought into view, and where the list then stood, until the operator scrolls. */
interface HeldPlace {
  readonly wish: PlaceWish;
  readonly scrollTop: number;
}

/** Props of `CellListAddBar`. */
interface CellListAddBarProps {
  readonly tab: NotebookTab;
  /** Where the new cell goes. */
  readonly index: number;
  /** Whether the bar stands after the last cell, where it always shows. */
  readonly isLast: boolean;
}

//////////////////////////////////////////////////////////////////////
// CELL LIST COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the frame of a tab, and passes what the operator does in it to the tab
 *
 * @param container - the element that receives the frame
 * @param tab - the tab
 * @returns the frame
 * @example
 * Input: clMakeFrame(holder, tab)
 * Output: a NotebookPageFrame in the holder
 */
function clMakeFrame(
  container: HTMLElement,
  tab: NotebookTab,
): NotebookPageFrame {
  return new NotebookPageFrame({
    container,
    title: `Text and outputs of ${tab.title}`,
    folderNumber: tab.file.folderNumber,
    path: tab.file.path,
    font: tab.font,
    readBlocks: () => tab.readBlocks(),
    readBox: (key) => tab.readBox(key),
    readMark: () => tab.readMark(),
    place: tab.framePlace,
    listener: {
      onHeights: (heights) => {
        tab.noteHeights(heights);
      },
      onCellClick: (key, isDouble, hasSelection, isInBox) => {
        tab.noteCellClick(key, isDouble, hasSelection, isInBox);
      },
      onBoxChange: (key, state) => {
        tab.noteBox(key, state);
      },
      onBoxEscape: (key) => {
        tab.escapeBox(key);
      },
      onLinkClick: (target) => {
        void tab.openLink(target);
      },
      onLinkHover: (target) => {
        tab.hoverLink(target);
      },
      onTabKey: (key) => {
        tab.runTabKey(key);
      },
      onFailed: (message) => {
        tab.showProblem(message);
      },
    },
  });
}

/**
 * - Gives the heights of every cell: code from its lines, an open Markdown
 *   source from its editor, and a block from the frame
 *
 * @param snapshot - the cells and the heights of their blocks
 * @param lineHeight - the height of a line of code, in px
 * @param sourceHeightMap - the heights that the open sources reported
 * @returns the sizes in the order of the cells
 * @example
 * Input: clListSizes(a code cell of two lines whose output is 40 px high)
 * Output: [{ key: "a1", boxHeight: 68, blockHeight: 40 }]
 */
function clListSizes(
  snapshot: NotebookSnapshot,
  lineHeight: number,
  sourceHeightMap: ReadonlyMap<string, number>,
): CellSize[] {
  const { cellList, blockHeightMap } = snapshot;
  return cellList.map((cell) => {
    const { key, kind, source, outputs } = cell;
    const isOpen = isSourceOpen(cell, snapshot);
    const isDrawn = kind === "markdown" && !isOpen && source.trim() !== "";
    const counted = isDrawn ? 0 : countBoxHeight(source, lineHeight);
    const boxHeight =
      kind === "markdown" && isOpen
        ? Math.ceil(sourceHeightMap.get(key) ?? counted)
        : counted;
    const hasBlock = isDrawn || (kind === "code" && outputs.length > 0);
    // A block that is still on its way holds one line, so the cell can be chosen
    const blockHeight = hasBlock
      ? (blockHeightMap.get(key) ?? Math.ceil(lineHeight))
      : 0;
    return { key, boxHeight, blockHeight };
  });
}

/**
 * - Gives the place of a letter of a code cell in the list, from its line,
 *   since code does not wrap; the source of a Markdown cell wraps, so its line
 *   is a first guess
 *
 * @param layout - where the cells stand
 * @param source - the text of the cell
 * @param wish - the letter
 * @param lineHeight - the height of a line, in px
 * @returns the px of the top of its line in the list
 * @example
 * Input: clPlaceOfLetter(layout, "a\nb", { kind: "text", key: "a1", from: 2, to: 3 }, 22) with a1 at 40 px
 * Output: 74
 */
function clPlaceOfLetter(
  layout: NotebookLayout,
  source: string,
  wish: Extract<PlaceWish, { readonly kind: "text" }>,
  lineHeight: number,
): number {
  const lineCount = source.slice(0, wish.from).split("\n").length - 1;
  const top = layout.topMap.get(wish.key) ?? 0;
  return top + BOX_PADDING + lineCount * lineHeight;
}

/**
 * - Tells the tab which heading is being read, from the drawing of its cell,
 *   or from its editor while the source is open
 *
 * @param tab - the tab
 * @param layout - where the cells stand
 * @param area - the scroll area
 * @param editorMap - the editors on the screen, by the key of their cell
 * @example
 * Input: clNoteReading(tab, layout, area, editorMap) after a scroll
 * Output: the list marks the last heading in the upper third
 */
function clNoteReading(
  tab: NotebookTab,
  layout: NotebookLayout,
  area: HTMLElement,
  editorMap: ReadonlyMap<string, CellEditor>,
): void {
  const snapshot = tab.getSnapshot();
  const { reading, height } = findReading(
    layout,
    snapshot.cellList,
    { top: area.scrollTop, height: area.clientHeight },
    (key) => tab.readHeadingTops(key),
  );
  const cell = snapshot.cellList.find(({ key }) => key === reading.key);
  const line =
    cell !== undefined && isSourceOpen(cell, snapshot)
      ? (editorMap.get(cell.key)?.readLineAt(height) ?? null)
      : null;
  tab.contents.noteReading({ ...reading, line });
}

/**
 * - Draws the bar in the gap over a cell, with + Code and + Markdown under
 *   the pointer
 * - Takes no stop of `Tab`, since the toolbar and the keys `A` and `B` add
 *   cells by keyboard
 *
 * @param props - the tab, and where the new cell goes
 * @returns the bar
 * @example
 * Input: <CellListAddBar tab={tab} index={2} isLast={false} />
 * Output: a bar whose + Code adds a cell at the third place
 */
function CellListAddBar({
  tab,
  index,
  isLast,
}: CellListAddBarProps): ReactNode {
  const gap = index === 0 ? LIST_START : CELL_GAP;
  return (
    <div
      className={styles.addBar}
      data-last={isLast}
      style={{ height: `${String(isLast ? LIST_END : gap)}px` }}
    >
      <div className={styles.addButtons}>
        <Button
          iconName="plus"
          label="Code"
          onClick={() => {
            tab.addCell("code", { index });
          }}
        />
        <Button
          iconName="plus"
          label="Markdown"
          onClick={() => {
            tab.addCell("markdown", { index });
          }}
        />
      </div>
    </div>
  );
}

/**
 * - Draws the cells of a notebook over its frame, in one scroll area: the
 *   frame is as high as the list and lies under it, so both scroll together
 * - Counts the place of every cell and block from known heights, sends the
 *   places and the view to the frame, and moves the view when something
 *   above it grows
 * - Reads the notebook keys, and brings the chosen cell, a heading, or a
 *   letter into view when the tab asks for it
 * - Leaves the contents their column beside the cells when there is room
 * - In command mode no letter reaches a cell: a press or an input method
 *   that would type is stopped, and the editor of the cell takes its cursor
 *   away when the cell takes the focus
 *
 * @param props - the tab and what it shows
 * @returns the scroll area
 * @example
 * Input: <CellList tab={tab} snapshot={snapshot} />
 * Output: a list of cells for a screen reader, with the drawings behind it
 */
export function CellList({ tab, snapshot }: CellListProps): ReactNode {
  const { cellList, chosenKey, mode, isDraft, python } = snapshot;
  const { focusRequest, placeRequest, contents } = snapshot;
  const waitingSet = new Set(python.waitingKeys);
  const areaRef = useRef<HTMLDivElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<NotebookPageFrame | null>(null);
  const layoutRef = useRef<NotebookLayout | null>(null);
  const editorMapRef = useRef(new Map<string, CellEditor>());
  const heldRef = useRef<HeldPlace | null>(null);
  const [area, setArea] = useState({ width: 0, height: 0, end: 0 });
  const [nearTop, setNearTop] = useState(() => tab.readScrollTop());
  const [sourceHeightMap, setSourceHeightMap] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const [readKey] = useState(() => createNotebookKeyReader(isMacPlatform()));
  const fontSizePx = snapshot.fontSizePx ?? DESIGN_FONT_PX;
  const lineHeight = fontSizePx * LINE_HEIGHT;
  // Counted again only when a height can have changed, and not for a scroll
  const sizeList = useMemo(
    () => clListSizes(snapshot, lineHeight, sourceHeightMap),
    [snapshot, lineHeight, sourceHeightMap],
  );
  const { width: contentsWidth, hasRoom } = measureContents(
    area.width,
    fontSizePx / DESIGN_FONT_PX,
  );
  // Also before the frame has counted, so the cells do not jump when the list appears
  const isBesideContents =
    contents.isWanted && contents.isShown && hasRoom && contents.count !== 0;
  const cellsWidth = area.width - (isBesideContents ? contentsWidth : 0);
  const layout = useMemo(
    () => layoutCells(sizeList, cellsWidth),
    [sizeList, cellsWidth],
  );
  const nearKeys = listNearKeys(layout, nearTop, area.height);

  // A letter that is no command is stopped too, so it types nowhere
  const runKey = useEffectEvent((event: KeyboardEvent): void => {
    const command = readKey(event, mode, performance.now());
    if (command !== null || (mode === "command" && isTypingKey(event))) {
      event.preventDefault();
    }
    if (command !== null) {
      tab.runKey(command);
    }
  });

  // Connects the tab, and removes the frame when the cells leave the screen
  useLayoutEffect(() => {
    const [areaElement, holder] = [areaRef.current, holderRef.current];
    if (areaElement === null || holder === null) {
      return undefined;
    }
    const measure = (): void => {
      setArea({
        width: areaElement.clientWidth,
        height: areaElement.clientHeight,
        end: areaElement.offsetWidth - areaElement.clientWidth,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(areaElement);
    frameRef.current = clMakeFrame(holder, tab);
    const detach = tab.attachScreen({
      readFrame: () => frameRef.current,
      stepTyping: (direction) => {
        const { chosenKey: key } = tab.getSnapshot();
        return editorMapRef.current.get(key ?? "")?.[direction]() ?? false;
      },
      readSelectedText: () => {
        const { chosenKey: key, mode: now } = tab.getSnapshot();
        const editor = editorMapRef.current.get(key ?? "");
        return now === "edit" ? (editor?.readSelectedText() ?? "") : "";
      },
    });
    const handleKeyDown = (event: KeyboardEvent): void => {
      // The keys of command mode belong to a cell that has the focus, not to a button in it
      if (
        event.target instanceof HTMLElement &&
        event.target.hasAttribute("data-cell")
      ) {
        runKey(event);
      }
    };
    // An input method may type before its key press is heard, so command mode refuses the text itself
    const handleBeforeInput = (event: InputEvent): void => {
      if (tab.getSnapshot().mode === "command") {
        event.preventDefault();
      }
    };
    areaElement.addEventListener("keydown", handleKeyDown);
    areaElement.addEventListener("beforeinput", handleBeforeInput, true);
    return () => {
      areaElement.removeEventListener("keydown", handleKeyDown);
      areaElement.removeEventListener("beforeinput", handleBeforeInput, true);
      observer.disconnect();
      detach();
      frameRef.current?.close();
      frameRef.current = null;
      layoutRef.current = null;
    };
  }, [tab]);

  useLayoutEffect(() => {
    if (area.width > 0) {
      tab.contents.noteRoom(hasRoom);
    }
  }, [tab, hasRoom, area.width]);

  // Scrolls to the place that is held; a heading stands at the top, and a letter comes to the middle when it is out of view
  const showHeld = useEffectEvent((wish: PlaceWish) => {
    const areaElement = areaRef.current;
    const cellTop = layout.topMap.get(wish.key);
    if (areaElement === null || cellTop === undefined) {
      return;
    }
    if (wish.kind === "heading") {
      const top = cellTop + (tab.readHeadingTops(wish.key)?.[wish.index] ?? 0);
      areaElement.scrollTop = top - CELL_GAP;
    } else {
      const source = cellList.find(({ key }) => key === wish.key)?.source ?? "";
      const top = clPlaceOfLetter(layout, source, wish, lineHeight);
      const { scrollTop } = areaElement;
      const isInView =
        top >= scrollTop + 2 * lineHeight &&
        top <= scrollTop + area.height - 3 * lineHeight;
      if (!isInView) {
        areaElement.scrollTop = top - area.height / 2;
      }
      editorMapRef.current.get(wish.key)?.showPlace(wish);
    }
    heldRef.current = { wish, scrollTop: areaElement.scrollTop };
  });

  // Places the blocks after each change of a height, and keeps the view on the cell at its top
  useLayoutEffect(() => {
    const areaElement = areaRef.current;
    if (areaElement === null || area.width === 0) {
      return;
    }
    const before = layoutRef.current;
    const held = heldRef.current;
    const snapshotNow = tab.getSnapshot();
    if (
      held !== null &&
      (held.wish.key !== snapshotNow.chosenKey || snapshotNow.mode === "edit")
    ) {
      heldRef.current = null;
    }
    if (before === null) {
      areaElement.scrollTop = tab.readScrollTop();
    } else if (heldRef.current?.wish.kind === "heading") {
      // Blocks near the heading are drawn only now, and each new height would push it away
      showHeld(heldRef.current.wish);
    } else {
      const shift = countAnchorShift(before, layout, areaElement.scrollTop);
      if (shift !== 0) {
        areaElement.scrollTop += shift;
      }
    }
    layoutRef.current = layout;
    frameRef.current?.place(layout);
    frameRef.current?.setView(areaElement.scrollTop, area.height);
    clNoteReading(tab, layout, areaElement, editorMapRef.current);
  }, [tab, layout, area]);

  const showChosen = useEffectEvent(() => {
    const areaElement = areaRef.current;
    const top = layout.topMap.get(chosenKey ?? "");
    const end = layout.endMap.get(chosenKey ?? "");
    if (areaElement === null || top === undefined || end === undefined) {
      return;
    }
    const { scrollTop } = areaElement;
    const viewEnd = scrollTop + area.height;
    if (heldRef.current?.wish.key === chosenKey) {
      // The place in the cell is in view already
    } else if (top < scrollTop || end - top > area.height - 2 * CELL_GAP) {
      const isInView = top < viewEnd && end > scrollTop;
      const isTopSeen = top >= scrollTop && top < viewEnd - CELL_GAP;
      if (!isTopSeen && !(isInView && mode === "edit")) {
        areaElement.scrollTop = top <= LIST_START ? 0 : top - CELL_GAP;
      }
    } else if (end > viewEnd) {
      areaElement.scrollTop = end - area.height + CELL_GAP;
    }
    if (mode === "command") {
      areaElement
        .querySelector<HTMLElement>(`[data-cell="${chosenKey ?? ""}"]`)
        ?.focus({ preventScroll: true });
    } else {
      editorMapRef.current.get(chosenKey ?? "")?.focus();
    }
  });

  // Waits for the first size of the area, since no place is known before it
  const isMeasured = area.height > 0;
  useLayoutEffect(() => {
    const wish = isMeasured ? tab.takePlaceWish() : null;
    if (wish !== null) {
      showHeld(wish);
    }
    if (isMeasured && tab.takeFocusRequest()) {
      showChosen();
    }
  }, [tab, focusRequest, placeRequest, isMeasured]);

  /**
   * - Follows a scroll: the frame draws near the new view, and the editors
   *   are listed again after each quarter of a view
   *
   * @example
   * Input: a wheel turn over the list
   * Output: the frame gets set_view with the new first px
   */
  function handleScroll(): void {
    const areaElement = areaRef.current;
    if (areaElement !== null) {
      const { scrollTop } = areaElement;
      tab.noteScrollTop(scrollTop);
      frameRef.current?.setView(scrollTop, area.height);
      const held = heldRef.current;
      // The editor of the cell may move a letter into view a little later, which is no scroll of the operator
      const slack = held?.wish.kind === "text" ? area.height : 1;
      if (held !== null && Math.abs(scrollTop - held.scrollTop) > slack) {
        heldRef.current = null;
      }
      clNoteReading(tab, layout, areaElement, editorMapRef.current);
      const step = Math.max(1, area.height / NEAR_STEPS);
      setNearTop(Math.round(scrollTop / step) * step);
    }
  }

  const handleSourceHeight = useCallback((key: string, height: number) => {
    setSourceHeightMap((map) =>
      map.get(key) === height ? map : new Map(map).set(key, height),
    );
  }, []);

  const handleEditor = useCallback((key: string, editor: CellEditor | null) => {
    if (editor === null) {
      editorMapRef.current.delete(key);
    } else {
      editorMapRef.current.set(key, editor);
      const wish = heldRef.current?.wish;
      if (wish?.kind === "text" && wish.key === key) {
        // The cell came into view only now, and its editor knows the exact place
        editor.showPlace(wish);
      }
    }
  }, []);

  const [handleKey] = useState(() => (event: KeyboardEvent): boolean => {
    const command = readKey(event, "edit", performance.now());
    if (command !== null) {
      event.preventDefault();
      tab.runKey(command);
    }
    return command !== null;
  });

  return (
    <div className={styles.frame}>
      <div className={styles.area} onScroll={handleScroll} ref={areaRef}>
        <div
          className={styles.sheet}
          style={{ height: `${String(layout.height)}px` }}
        >
          {/* Never moved or removed, since a moved frame loads again */}
          <div className={styles.holder} ref={holderRef} />
          <div
            aria-label={`Cells of ${tab.title}`}
            className={styles.list}
            role="list"
            style={{
              left: `${String(layout.left)}px`,
              width: `${String(layout.width)}px`,
            }}
          >
            {cellList.map((cell, index) => {
              const isNear = nearKeys.has(cell.key);
              const isChosen = cell.key === chosenKey;
              return (
                <Fragment key={cell.key}>
                  {isNear ? (
                    <CellListAddBar index={index} isLast={false} tab={tab} />
                  ) : (
                    <div
                      style={{
                        height: `${String(index === 0 ? LIST_START : CELL_GAP)}px`,
                      }}
                    />
                  )}
                  <CellBox
                    blockHeight={sizeList[index]?.blockHeight ?? 0}
                    boxHeight={sizeList[index]?.boxHeight ?? 0}
                    cell={cell}
                    count={cellList.length}
                    fontSizePx={fontSizePx}
                    index={index}
                    isChosen={isChosen}
                    isDraft={isDraft}
                    isInEditMode={isChosen && mode === "edit"}
                    isNear={isNear}
                    isSourceShown={isSourceOpen(cell, snapshot)}
                    marks={snapshot.find.markMap.get(cell.key) ?? null}
                    runBlockReason={snapshot.runBlock?.reason ?? null}
                    runState={
                      cell.key === python.runningKey
                        ? "running"
                        : waitingSet.has(cell.key)
                          ? "waiting"
                          : "none"
                    }
                    onEditor={handleEditor}
                    onKey={handleKey}
                    onSourceHeight={handleSourceHeight}
                    tab={tab}
                  />
                </Fragment>
              );
            })}
            <CellListAddBar index={cellList.length} isLast tab={tab} />
          </div>
        </div>
      </div>
      {contents.isWanted ? (
        <ContentsPane
          end={area.end}
          hasRoom={hasRoom}
          snapshot={snapshot}
          tab={tab}
          width={contentsWidth}
        />
      ) : null}
    </div>
  );
}
