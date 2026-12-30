//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { bandStyles, Icon, splitHiddenMarks } from "../controls";

import styles from "./FolderCover.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `FolderCover`. */
export interface FolderCoverProps {
  readonly folderName: string;
  /** The server's name, or null for this computer. */
  readonly host: string | null;
  /** The connection to the server is gone, so its dot turns amber. */
  readonly isConnectionLost?: boolean;
}

//////////////////////////////////////////////////////////////////////
// FOLDER COVER COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the folder cover at the top of the sidebar: the band gradient, the
 *   folder name in the heading serif, and the machine with its icon
 * - Plays the main success once as it first shows: the gradient sweeps in from
 *   the left, and for a server its dot gives one ring; less motion shows it at once
 * - Hidden from a screen reader, since the tree and the status bar name both
 *
 * @param props - the folder name, the server, and whether its connection is gone
 * @returns the cover
 * @example
 * Input: <FolderCover folderName="notes" host="web-01" />
 * Output: "notes" over "web-01", with a green dot that rings once
 */
export function FolderCover({
  folderName,
  host,
  isConnectionLost = false,
}: FolderCoverProps): ReactNode {
  return (
    <div
      aria-hidden="true"
      className={[bandStyles.band, styles.cover].join(" ")}
    >
      <p className={styles.name}>{splitHiddenMarks(folderName).join("")}</p>
      <p className={styles.machine}>
        <Icon name={host === null ? "laptop" : "server"} />
        <span className={styles.machineName}>
          {host === null ? "This computer" : splitHiddenMarks(host).join("")}
        </span>
        {host === null ? null : (
          <span className={styles.dot} data-lost={isConnectionLost} />
        )}
      </p>
    </div>
  );
}
