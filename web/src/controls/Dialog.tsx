//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useLayoutEffect,
  useId,
  useRef,
} from "react";

import bandStyles from "./Band.module.css";
import styles from "./Dialog.module.css";
import { KeyCap } from "./KeyCap";
import { Ribbon } from "./Ribbon";
import shared from "./shared.module.css";
import { useFocusReturn } from "./useFocusReturn";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Picks the controls that the keyboard reaches with Tab. */
const REACHABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** How wide a dialog is. */
export type DialogSize = "normal" | "medium" | "wide";

/** Where a dialog sits: in the middle of the window, or near its top edge. */
export type DialogPlacement = "center" | "top";

/** Props of `Dialog`. */
export interface DialogProps {
  readonly title: string;
  readonly isTitleHidden?: boolean;
  readonly isBodyDescription?: boolean;
  readonly size?: DialogSize;
  readonly placement?: DialogPlacement;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly actionList?: ReactNode;
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
  /** Draws the title in a band head with the ribbon and the Esc key cap, as Settings does. */
  readonly isBanded?: boolean;
  /** A quiet line at the start of the row of actions. */
  readonly footNote?: string;
}

//////////////////////////////////////////////////////////////////////
// DIALOG COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the controls inside a dialog that the keyboard can reach, in page order
 *
 * @param dialog - the dialog element
 * @returns the reachable controls
 * @example
 * Input: a dialog with a disabled button, a field, and a button
 * Output: [field, button]
 */
function dlgReachableList(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(REACHABLE_SELECTOR));
}

/**
 * - Wraps `Tab` from the last control to the first, and `Shift+Tab` from the first to the last
 *
 * @param event - the key press inside the dialog
 * @param dialog - the dialog element
 * @example
 * Input: Tab pressed on the last button
 * Output: the focus moves to the first control, and the browser's own move is cancelled
 */
function dlgKeepTab(
  event: KeyboardEvent<HTMLElement>,
  dialog: HTMLElement,
): void {
  const reachableList = dlgReachableList(dialog);
  const first = reachableList[0];
  const last = reachableList[reachableList.length - 1];
  if (first === undefined || last === undefined) {
    event.preventDefault();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * - Draws a titled box over a dark cover, as a modal dialog
 * - Reads its body as the description of the dialog when `isBodyDescription` is true, for a short message
 * - Takes the focus when it opens, keeps `Tab` inside, and gives the focus back when it goes away
 * - Closes through `onClose` on `Escape`, which it takes on the key press and again on the browser's cancel
 * - A click on the dark cover does nothing
 *
 * @param props - the title, the look, the close handler, the body, the buttons, and the first focus
 * @returns a `dialog` element named by its title
 * @example
 * Input: <Dialog title="Delete the folder drafts?" onClose={back} actionList={buttons}>14 items</Dialog>
 * Output: a modal box with the title, the text "14 items", and the buttons
 */
export function Dialog({
  title,
  isTitleHidden = false,
  isBodyDescription = false,
  size = "normal",
  placement = "center",
  onClose,
  children,
  actionList,
  initialFocusRef,
  isBanded = false,
  footNote,
}: DialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();

  // Declared before useFocusReturn, so on unmount the dialog closes first and the opener can take the focus
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) {
      return undefined;
    }
    if (!dialog.open) {
      dialog.showModal();
    }
    (initialFocusRef?.current ?? dlgReachableList(dialog)[0])?.focus();
    return () => {
      dialog.close();
    };
  }, [initialFocusRef]);
  useFocusReturn(dialogRef);

  /**
   * - Asks the screen to close, and keeps the browser from closing the dialog on its own
   *
   * @param event - the cancel event of the dialog
   * @example
   * Input: the browser's cancel after an Escape
   * Output: onClose() runs, and the dialog stays until the screen removes it
   */
  function handleCancel(event: SyntheticEvent<HTMLDialogElement>): void {
    event.preventDefault();
    onClose();
  }

  /**
   * - Closes through the screen on `Escape`
   * - Keeps `Tab` inside the dialog
   *
   * @param event - the key press in the dialog
   * @example
   * Input: Tab on the last button
   * Output: the first control has the focus
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDialogElement>): void {
    if (event.key === "Escape") {
      // The browser may close a modal dialog on its own after a second cancelled Escape
      event.preventDefault();
      onClose();
    } else if (event.key === "Tab" && dialogRef.current !== null) {
      dlgKeepTab(event, dialogRef.current);
    }
  }

  return (
    <dialog
      aria-describedby={isBodyDescription ? bodyId : undefined}
      aria-labelledby={titleId}
      className={styles.cover}
      data-placement={placement}
      onCancel={handleCancel}
      onKeyDown={handleKeyDown}
      ref={dialogRef}
    >
      <div className={styles.panel} data-size={size}>
        {isBanded ? (
          <div className={[bandStyles.band, styles.head].join(" ")}>
            <span className={[bandStyles.ribbon, styles.ribbon].join(" ")}>
              <Ribbon size="settings" />
            </span>
            <h2 className={styles.headTitle} id={titleId}>
              {title}
            </h2>
            <KeyCap keyName="Esc" />
          </div>
        ) : (
          <h2
            className={isTitleHidden ? shared.visuallyHidden : styles.title}
            id={titleId}
          >
            {title}
          </h2>
        )}
        <div className={styles.body} id={bodyId}>
          {children}
        </div>
        {actionList === undefined ? null : (
          <div className={styles.actions}>
            {footNote === undefined ? null : (
              <p className={styles.footNote}>{footNote}</p>
            )}
            {actionList}
          </div>
        )}
      </div>
    </dialog>
  );
}
