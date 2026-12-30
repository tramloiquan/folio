//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useRef, useState } from "react";

import {
  Button,
  ConfirmDialog,
  Icon,
  IconButton,
  type IconName,
} from "../controls";

import { EnvironmentPicker } from "./EnvironmentPicker";
import styles from "./NotebookToolbar.module.css";
import { describeNotebookKey, isMacPlatform } from "./notebook_keys";
import type { NotebookTab } from "./notebook_tab";
import type { NotebookSnapshot } from "./notebook_types";
import { describeChip } from "./notebook_words";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `NotebookToolbar`. */
export interface NotebookToolbarProps {
  readonly tab: NotebookTab;
  readonly snapshot: NotebookSnapshot;
}

/** Props of `NotebookToolbarAction`. */
interface NotebookToolbarActionProps {
  readonly label: string;
  /** What the icon alone says in a narrow tab. */
  readonly name: string;
  readonly iconName: IconName;
  /** The shortcut that does the same, such as `Esc, then B`, or null when there is none. */
  readonly hint?: string | null;
  /** Whether what it shows is on the screen, for a button that shows and hides. */
  readonly isPressed?: boolean;
  /** Why it cannot run now, or null when it can. */
  readonly disabledReason?: string | null;
  readonly onClick: () => void;
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK TOOLBAR COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws one action as a word button and as an icon button, of which the
 *   stylesheet shows one by the width of the tab
 *
 * @param props - the label, the icon, and the click
 * @returns both buttons
 * @example
 * Input: <NotebookToolbarAction label="Code" name="Add a code cell" iconName="plus" onClick={add} />
 * Output: "+ Code" in a wide tab, and + in a narrow one; the pointer over either names it and its shortcut
 */
function NotebookToolbarAction({
  label,
  name,
  iconName,
  hint = null,
  isPressed,
  disabledReason = null,
  onClick,
}: NotebookToolbarActionProps): ReactNode {
  const extraProps = {
    ...(hint === null ? {} : { hint }),
    ...(isPressed === undefined ? {} : { isPressed }),
  };
  return (
    <>
      <span className={styles.wide}>
        <Button
          disabledReason={disabledReason}
          iconName={iconName}
          label={label}
          onClick={onClick}
          tipName={name}
          {...extraProps}
        />
      </span>
      <span className={styles.narrow}>
        <IconButton
          disabledReason={disabledReason}
          iconName={iconName}
          name={name}
          onClick={onClick}
          {...extraProps}
        />
      </span>
    </>
  );
}

/**
 * - Draws the Python chip: the state, the environment, and its version, which
 *   a screen reader hears at each change
 * - A click opens the list of environments; a pick that would end a running
 *   Python asks first, because its variables are lost
 *
 * @param props - the tab and what it shows
 * @returns the chip, and the list while it is open
 * @example
 * Input: <NotebookToolbarChip tab={tab} snapshot={a notebook whose Python is idle} />
 * Output: ● Idle · research · 3.12
 */
function NotebookToolbarChip({
  tab,
  snapshot,
}: NotebookToolbarProps): ReactNode {
  const { python } = snapshot;
  const { environments, running, state } = python;
  const [isOpen, setIsOpen] = useState(false);
  const [askedFolder, setAskedFolder] = useState<string | null>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const { text, dot } = describeChip(python);
  const isLive = state !== "not_started" && state !== "stopped";

  /**
   * - Closes the list, and gives the focus back to the chip
   *
   * @example
   * Input: Escape in the list
   * Output: the chip has the focus
   */
  function handleClose(): void {
    setIsOpen(false);
    chipRef.current?.focus();
  }

  return (
    <div className={styles.chipHolder}>
      <button
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-label={`Python: ${text}`}
        className={styles.chip}
        onClick={() => {
          setIsOpen(!isOpen);
        }}
        ref={chipRef}
        type="button"
      >
        {dot === null ? null : <span className={styles.dot} data-dot={dot} />}
        <span className={styles.chipText}>{text}</span>
        <Icon name="chevron_down" />
      </button>
      <span className={styles.spoken} role="status">
        {text}
      </span>
      {isOpen ? (
        <EnvironmentPicker
          environments={environments}
          isSearching={python.isSearching}
          onClose={handleClose}
          onPick={(folder) => {
            handleClose();
            if (isLive && running?.folder !== folder) {
              setAskedFolder(folder);
            } else if (folder !== environments?.used_folder) {
              void tab.pickEnvironment(folder);
            }
          }}
          onSearchAgain={() => {
            void tab.searchAgain();
          }}
          rootName={tab.rootName}
        />
      ) : null}
      {askedFolder === null ? null : (
        <ConfirmDialog
          cancelLabel="Keep this Python"
          confirmLabel="Change environment"
          message="Python stops, and its variables are lost. The next run starts in the other environment."
          onCancel={() => {
            setAskedFolder(null);
          }}
          onConfirm={() => {
            setAskedFolder(null);
            // The cells take the focus back, so the next key can run one
            void tab.pickEnvironment(askedFolder).then(() => {
              tab.focus();
            });
          }}
          title="Change the environment?"
        />
      )}
    </div>
  );
}

/**
 * - Draws the toolbar of a notebook: Run all, Stop, Restart, the buttons that
 *   add a cell under the chosen one, the Python chip, and the Contents button
 * - Restart asks first while a cell runs, because the variables are lost
 * - The Contents button shows when the notebook has contents, and is pressed
 *   while they are on the screen, beside the cells or in the panel
 *
 * @param props - the tab and what it shows
 * @returns the toolbar
 * @example
 * Input: <NotebookToolbar tab={tab} snapshot={snapshot} />
 * Output: Run all, Stop, Restart, + Code, + Markdown, the chip, and Contents
 */
export function NotebookToolbar({
  tab,
  snapshot,
}: NotebookToolbarProps): ReactNode {
  const { python, runBlock, contents } = snapshot;
  const { runningKey, waitingKeys, state } = python;
  const [isAsking, setIsAsking] = useState(false);
  const isBusy = runningKey !== null || waitingKeys.length > 0;
  return (
    <div aria-label="Notebook" className={styles.toolbar} role="toolbar">
      <div className={styles.actions}>
        <NotebookToolbarAction
          disabledReason={runBlock?.reason ?? null}
          iconName="fast_forward"
          label="Run all"
          name="Run all cells"
          onClick={() => {
            tab.runAll();
          }}
        />
        <NotebookToolbarAction
          disabledReason={isBusy ? null : "No cell runs"}
          iconName="square"
          label="Stop"
          name="Stop the running cell"
          onClick={() => {
            void tab.stopRun();
          }}
        />
        <NotebookToolbarAction
          disabledReason={
            state === "not_started" ? "Python has not started" : null
          }
          iconName="rotate_ccw"
          label="Restart"
          name="Restart Python"
          onClick={() => {
            if (isBusy) {
              setIsAsking(true);
            } else {
              void tab.restart();
            }
          }}
        />
        <NotebookToolbarAction
          hint={describeNotebookKey("add_below", isMacPlatform())}
          iconName="plus"
          label="Code"
          name="Add a code cell"
          onClick={() => {
            tab.addCell("code", "under_chosen");
          }}
        />
        <NotebookToolbarAction
          iconName="notebook_text"
          label="Markdown"
          name="Add a Markdown cell"
          onClick={() => {
            tab.addCell("markdown", "under_chosen");
          }}
        />
      </div>
      <div className={styles.end}>
        <NotebookToolbarChip snapshot={snapshot} tab={tab} />
        {(contents.count ?? 0) > 0 ? (
          <NotebookToolbarAction
            iconName="list_tree"
            isPressed={contents.hasRoom ? contents.isShown : contents.isOpen}
            label="Contents"
            name="Contents"
            onClick={() => {
              tab.contents.press();
            }}
          />
        ) : null}
      </div>
      {isAsking ? (
        <ConfirmDialog
          cancelLabel="Keep it running"
          confirmLabel="Restart Python"
          message="A cell still runs. Python ends, and its variables are lost; the outputs stay until their cells run again."
          onCancel={() => {
            setIsAsking(false);
          }}
          onConfirm={() => {
            setIsAsking(false);
            void tab.restart().then(() => {
              tab.focus();
            });
          }}
          title="Restart Python?"
        />
      ) : null}
    </div>
  );
}
