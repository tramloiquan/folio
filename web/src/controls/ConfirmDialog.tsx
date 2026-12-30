//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useRef } from "react";

import { Button } from "./Button";
import { Dialog } from "./Dialog";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `ConfirmDialog`. */
export interface ConfirmDialogProps {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly isDanger?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

//////////////////////////////////////////////////////////////////////
// CONFIRM DIALOG COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a question with a button that names the action and a button that backs out
 * - Starts with the focus on the button that backs out, so an early `Enter` loses nothing
 * - Makes the action button red when `isDanger` is true
 *
 * @param props - the title, the message, the two button names, and the two handlers
 * @returns a `Dialog` with the two buttons
 * @example
 * Input: title "Delete the folder drafts?", confirmLabel "Delete", cancelLabel "Cancel", isDanger
 * Output: a dialog with a red Delete and a Cancel that has the focus
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  isDanger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps): ReactNode {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      actionList={
        <>
          <Button
            label={cancelLabel}
            onClick={onCancel}
            ref={cancelRef}
            variant="quiet"
          />
          <Button
            label={confirmLabel}
            onClick={onConfirm}
            variant={isDanger ? "danger" : "main"}
          />
        </>
      }
      initialFocusRef={cancelRef}
      isBodyDescription
      onClose={onCancel}
      title={title}
    >
      <p>{message}</p>
    </Dialog>
  );
}
