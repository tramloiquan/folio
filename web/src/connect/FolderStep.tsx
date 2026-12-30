//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useEffect, useRef } from "react";

import type { OpenedFolder } from "../bridge_client";
import { Button, TextField } from "../controls";

import { shownText } from "./connect_words";
import styles from "./FolderStep.module.css";
import { useFolderChoice } from "./useFolderChoice";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `FolderStep`. */
export interface FolderStepProps {
  readonly host: string;
  /** The folder of a recent remote folder, opened at once; null to start at the home folder. */
  readonly initialPath: string | null;
  readonly onOpened: (folder: OpenedFolder) => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
}

//////////////////////////////////////////////////////////////////////
// FOLDER STEP COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws step 4: a path field that starts at the home folder, the folders
 *   inside that path, and a button that names its result
 * - A click on a folder steps into it, and a failure keeps the list at the
 *   last folder that opened
 *
 * @param props - the host, the folder to open first, and what each control does
 * @returns the step
 * @example
 * Input: a server whose home folder holds notes, and a click on notes
 * Output: the field holds "/home/folio/notes/", and the button says "Open notes"
 */
export function FolderStep({
  host,
  initialPath,
  onOpened,
  onBack,
  onCancel,
}: FolderStepProps): ReactNode {
  const choice = useFolderChoice(host, initialPath, onOpened);
  const fieldRef = useRef<HTMLInputElement>(null);
  const isOpening = choice.status === "opening";

  useEffect(() => {
    fieldRef.current?.focus();
  }, []);

  return (
    <div className={styles.step}>
      <TextField
        errorMessage={choice.message ?? undefined}
        hint="A path on the server. Names complete as you type."
        label="Folder"
        onChange={choice.changeTyped}
        onEnter={choice.open}
        placeholder="Home folder"
        ref={fieldRef}
        value={choice.typed}
      />
      {choice.listedPath === null ? null : (
        <p className={styles.note}>
          Folders in <code>{shownText(choice.listedPath)}</code>
        </p>
      )}
      <ul aria-label="Folders" className={styles.list}>
        {choice.names.map((name) => (
          <li key={name}>
            <button
              className={styles.row}
              onClick={() => {
                choice.stepInto(name);
              }}
              type="button"
            >
              <span className={styles.name}>{shownText(name)}</span>
            </button>
          </li>
        ))}
      </ul>
      {choice.listedPath !== null &&
      choice.names.length === 0 &&
      choice.status === "ready" ? (
        <p className={styles.note}>No folders here.</p>
      ) : null}
      {choice.isCut ? (
        <p className={styles.note}>
          This folder holds more entries than Folio lists.
        </p>
      ) : null}
      {isOpening ? (
        <p className={styles.note} role="status">
          Opening…
        </p>
      ) : null}
      <div className={styles.buttons}>
        <Button
          isDisabled={isOpening}
          label={`Open ${shownText(choice.buttonName)}`}
          onClick={choice.open}
          variant="main"
        />
        <Button label="Back" onClick={onBack} />
        <Button label="Cancel" onClick={onCancel} />
      </div>
    </div>
  );
}
