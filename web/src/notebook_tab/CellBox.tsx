//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  memo,
  type ReactNode,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { type Choice, ChoiceSwitch, IconButton, WaitBar } from "../controls";
import { CellEditor, type CellMarks } from "../editor";

import styles from "./CellBox.module.css";
import { BLOCK_GAP } from "./cell_layout";
import { describeNotebookKey, isMacPlatform } from "./notebook_keys";
import type { NotebookTab } from "./notebook_tab";
import type { CellKind, NotebookCell } from "./notebook_types";
import {
  type CellRunState,
  describeCell,
  describeRunNumber,
  isEditedSinceRun,
} from "./notebook_words";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The file name that gives a cell the colors of its kind. */
const LANGUAGE_PATH_MAP: Readonly<Record<CellKind, string | null>> = {
  code: "cell.py",
  markdown: "cell.md",
  raw: null,
};

/** A box of fewer px has no room for "edited" under its number and its button. */
const MIN_EDITED_BOX_HEIGHT = 68;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `CellBox`. */
export interface CellBoxProps {
  readonly tab: NotebookTab;
  readonly cell: NotebookCell;
  readonly index: number;
  readonly count: number;
  readonly isChosen: boolean;
  readonly isInEditMode: boolean;
  /** Whether a Markdown cell shows its source: in edit mode, or with the current match of Find. */
  readonly isSourceShown: boolean;
  /** What Find found in the cell, or null. */
  readonly marks: CellMarks | null;
  /** Whether the cell runs, waits its turn, or neither. */
  readonly runState: CellRunState;
  /** Why no cell can run now, or null when one can. */
  readonly runBlockReason: string | null;
  readonly isDraft: boolean;
  /** Whether the cell is near enough to the view to hold an editor. */
  readonly isNear: boolean;
  readonly boxHeight: number;
  readonly blockHeight: number;
  /** The size of the code font, after whose change an editor measures anew. */
  readonly fontSizePx: number;
  /** Read a key of edit mode; true when it was a notebook key. */
  readonly onKey: (event: KeyboardEvent) => boolean;
  /** Report the height of an open source that wraps. */
  readonly onSourceHeight: (key: string, height: number) => void;
  /** Tell which editor draws the cell, or null when none does any more. */
  readonly onEditor: (key: string, editor: CellEditor | null) => void;
}

//////////////////////////////////////////////////////////////////////
// CELL BOX COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the two kinds between which a cell switches, each with its key
 *
 * @param isMac - whether the keys are those of macOS
 * @returns the code choice and the Markdown choice
 * @example
 * Input: cbKindChoices(true)
 * Output: Code with "Esc, then Y", and Markdown with "Esc, then M"
 */
function cbKindChoices(isMac: boolean): readonly Choice<CellKind>[] {
  const codeHint = describeNotebookKey("make_code", isMac);
  const markdownHint = describeNotebookKey("make_markdown", isMac);
  return [
    {
      id: "code",
      label: "Code",
      ...(codeHint === null ? {} : { hint: codeHint }),
    },
    {
      id: "markdown",
      label: "Markdown",
      ...(markdownHint === null ? {} : { hint: markdownHint }),
    },
  ];
}

/** Props of `CellBoxGutter`. */
interface CellBoxGutterProps extends CellBoxProps {
  readonly isHovered: boolean;
}

/**
 * - Draws the run number of a code cell, and its run button under the pointer
 *   and on the chosen cell; a running cell has its stop button instead
 * - Says **edited** when the code changed after the run that gave the number
 * - A click on the gutter of any cell chooses it
 *
 * @param props - the cell, and whether the pointer is over it
 * @returns the gutter
 * @example
 * Input: <CellBoxGutter cell={a cell that ran as 3} isChosen ... />
 * Output: [3], with the run button under it
 */
function CellBoxGutter(props: CellBoxGutterProps): ReactNode {
  const { tab, cell, runState, runBlockReason, isChosen, isHovered } = props;
  const isEdited = isEditedSinceRun(cell) && runState === "none";
  const runKey = describeNotebookKey("run", isMacPlatform());
  const runHint = runKey === null ? {} : { hint: runKey };
  const isRunning = runState === "running";
  const isButtonShown =
    cell.kind === "code" &&
    !props.isDraft &&
    (isRunning || ((isChosen || isHovered) && runState === "none"));
  return (
    <div className={styles.gutter} data-gutter="">
      {cell.kind === "code" ? (
        <span className={styles.run} data-edited={isEdited}>
          {describeRunNumber(cell, runState)}
        </span>
      ) : null}
      {isButtonShown ? (
        <div className={styles.runButton}>
          <IconButton
            disabledReason={isRunning ? null : runBlockReason}
            {...(isRunning ? {} : runHint)}
            iconName={isRunning ? "square" : "play"}
            name={isRunning ? "Stop this cell" : "Run this cell"}
            onClick={() => {
              if (isRunning) {
                void tab.stopRun();
              } else {
                tab.runCell(cell.key, "stay");
              }
            }}
            tipSide="above"
          />
        </div>
      ) : null}
      {isEdited && props.boxHeight >= MIN_EDITED_BOX_HEIGHT ? (
        <span className={styles.edited}>edited</span>
      ) : null}
    </div>
  );
}

/**
 * - Holds the editor of the cell in a shadow root, where its styles pass the
 *   content policy of the window
 * - Its undo history and cursor go to the tab when the cell leaves the view,
 *   and come back with the next editor
 *
 * @param props - the cell, and who hears its keys and its height
 * @returns the host of the editor
 * @example
 * Input: <CellBoxEditor cell={cell} ... />
 * Output: the code of the cell in the colors of Python
 */
function CellBoxEditor(props: CellBoxProps): ReactNode {
  const { tab, cell, index, count, isInEditMode, isDraft, fontSizePx } = props;
  const { marks } = props;
  const { key, kind, source } = cell;
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<CellEditor | null>(null);

  const open = useEffectEvent((host: HTMLElement) => {
    const editor = new CellEditor({
      root: host.shadowRoot ?? host.attachShadow({ mode: "open" }),
      text: source,
      languagePath: LANGUAGE_PATH_MAP[kind],
      isWrapped: kind === "markdown",
      isReadOnly: false,
      label: `Text of ${describeCell(cell, index, count)}`,
      hint: isDraft ? "Type Python, or press M for Markdown" : null,
      memory: tab.readEditorMemory(key),
      onChange: (text) => {
        tab.changeSource(key, text);
      },
      onKey: props.onKey,
      onFocus: () => {
        tab.chooseCell(key, "edit", false);
      },
      onHeight: (height) => {
        props.onSourceHeight(key, height);
      },
    });
    props.onEditor(key, editor);
    return editor;
  });
  const close = useEffectEvent((editor: CellEditor) => {
    tab.keepEditorMemory(key, editor.close());
    props.onEditor(key, null);
  });

  // A cell of another kind has other colors, so it gets another editor
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return undefined;
    }
    const editor = open(host);
    editorRef.current = editor;
    return () => {
      editorRef.current = null;
      close(editor);
    };
  }, [key, kind]);

  // A text that an undo or another program brought is shown; a typed one is there already
  useLayoutEffect(() => {
    editorRef.current?.setText(source);
  }, [source]);

  // After the text, since a match counts its letters
  useLayoutEffect(() => {
    editorRef.current?.setMarks(marks);
  }, [marks, source, kind]);

  useLayoutEffect(() => {
    editorRef.current?.remeasure();
  }, [fontSizePx]);

  useLayoutEffect(() => {
    if (isInEditMode) {
      editorRef.current?.focus();
    }
  }, [isInEditMode, kind]);

  return <div className={styles.editor} ref={hostRef} />;
}

/**
 * - Draws Move up, Move down, the switch between code and Markdown, and
 *   Delete over the top right corner of a cell
 *
 * @param props - the cell and its place in the list
 * @returns the menu
 * @example
 * Input: <CellBoxMenu cell={cell} index={0} count={3} ... />
 * Output: the four controls, with Move up dim
 */
function CellBoxMenu({ tab, cell, index, count }: CellBoxProps): ReactNode {
  const isMac = isMacPlatform();
  const upKey = describeNotebookKey("move_up", isMac) ?? undefined;
  const downKey = describeNotebookKey("move_down", isMac) ?? undefined;
  const deleteKey = describeNotebookKey("delete", isMac) ?? undefined;
  return (
    <div
      aria-label="Cell actions"
      className={styles.menu}
      data-first={index === 0}
      role="toolbar"
    >
      <IconButton
        hint={upKey}
        iconName="arrow_up"
        isDisabled={index === 0}
        name="Move up"
        onClick={() => {
          tab.moveCell(cell.key, -1);
        }}
        tipSide="below"
      />
      <IconButton
        hint={downKey}
        iconName="arrow_down"
        isDisabled={index === count - 1}
        name="Move down"
        onClick={() => {
          tab.moveCell(cell.key, 1);
        }}
        tipSide="below"
      />
      <ChoiceSwitch
        choiceList={cbKindChoices(isMac)}
        label="Kind of cell"
        onChange={(kind) => {
          tab.switchCell(cell.key, kind);
        }}
        value={cell.kind}
      />
      <IconButton
        hint={deleteKey}
        iconName="trash_2"
        name="Delete"
        onClick={() => {
          tab.deleteCell(cell.key);
        }}
        tipSide="below"
      />
    </div>
  );
}

/**
 * - Draws one cell of a notebook: its gutter, its code or its open source,
 *   its menu, and the room of its block, which the frame under it fills
 * - Is drawn again only when its own cell or its own state changes, so a
 *   letter or an output redraws one cell of a long notebook
 *
 * @param props - the cell, its state, and its heights
 * @returns the cell, as high as its box and its block together
 * @example
 * Input: <CellBox cell={cell} index={2} count={12} isChosen ... />
 * Output: the cell with its chosen bar, named "Code cell 3 of 12, ran as 5"
 */
export const CellBox = memo(function CellBox(props: CellBoxProps): ReactNode {
  const { tab, cell, index, count, isChosen, isInEditMode, isNear } = props;
  const { boxHeight, blockHeight, isDraft, runState, isSourceShown } = props;
  const [isHovered, setIsHovered] = useState(false);
  const isMenuShown = (isChosen || isHovered) && !isDraft;
  const isEmptyMarkdown =
    cell.kind === "markdown" && !isSourceShown && boxHeight > 0;
  const gap = boxHeight > 0 && blockHeight > 0 ? BLOCK_GAP : 0;

  return (
    <div
      aria-current={isChosen}
      aria-label={describeCell(cell, index, count, runState)}
      className={styles.cell}
      data-cell={cell.key}
      data-chosen={isChosen}
      data-mode={isInEditMode ? "edit" : "command"}
      onDoubleClick={() => {
        if (isEmptyMarkdown) {
          tab.chooseCell(cell.key, "edit");
        }
      }}
      onPointerDown={(event) => {
        // A click into the text gives the cell the focus and edit mode by itself
        const isInText =
          event.target instanceof Element &&
          event.target.closest(`.${styles.editor ?? ""}, button`) !== null;
        if (!isInText) {
          event.preventDefault();
          tab.chooseCell(cell.key);
        }
      }}
      onPointerEnter={() => {
        setIsHovered(true);
      }}
      onPointerLeave={() => {
        setIsHovered(false);
      }}
      role="listitem"
      style={{ height: `${String(boxHeight + gap + blockHeight)}px` }}
      // One stop of Tab for the whole list, at the chosen cell
      tabIndex={isChosen ? 0 : -1}
    >
      <CellBoxGutter {...props} isHovered={isHovered} />
      {boxHeight === 0 ? null : (
        <div
          className={styles.box}
          data-kind={cell.kind}
          style={{ height: `${String(boxHeight)}px` }}
        >
          {isEmptyMarkdown ? (
            <p className={styles.empty}>Empty Markdown cell</p>
          ) : isNear || isInEditMode ? (
            <CellBoxEditor {...props} />
          ) : null}
        </div>
      )}
      {runState === "running" && cell.outputs.length === 0 ? (
        <div
          className={styles.wait}
          style={{ insetBlockStart: `${String(boxHeight)}px` }}
        >
          <WaitBar />
        </div>
      ) : null}
      {isMenuShown ? <CellBoxMenu {...props} /> : null}
    </div>
  );
});
