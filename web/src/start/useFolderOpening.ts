//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useRef, useState } from "react";

import { CoreError, CoreManager, type OpenedFolder } from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

import { openingFailureText } from "./folder_opening";

const logger = rootLogger.bind({ src: "src/start/useFolderOpening.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Where an opening stands; a null path is a choice of the folder dialog. */
export type OpeningState =
  | { readonly status: "idle" }
  | { readonly status: "opening"; readonly path: string | null }
  | { readonly status: "failed"; readonly message: string };

/** What the screen reads and calls. */
export interface FolderOpening {
  readonly state: OpeningState;
  readonly pickFolder: () => void;
  readonly reopenFolder: (path: string) => void;
  readonly dismissFailure: () => void;
}

//////////////////////////////////////////////////////////////////////
// USE FOLDER OPENING HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Opens a folder by the folder dialog or from the recent list, one at a time
 * - Does nothing while an opening runs, so a second click shows no second dialog
 *
 * @param onOpened - takes the folder that the core opened
 * @returns where the opening stands, and what starts one
 * @example
 * Input: reopenFolder("/home/an/notes")
 * Output: onOpened({ folder_number: 1, path: "/home/an/notes", host: null })
 */
export function useFolderOpening(
  onOpened: (folder: OpenedFolder) => void,
): FolderOpening {
  const [state, setState] = useState<OpeningState>({ status: "idle" });
  /** Set at once, since two clicks can come before the next draw. */
  const isOpeningRef = useRef(false);

  /**
   * - Asks the core for a folder, and reports the folder or the failure
   *
   * @param path - the folder of the recent list, or `null` to show the dialog
   * @example
   * Input: null, and the operator cancels the dialog
   * Output: the state is idle again, with no message
   */
  async function ufoOpen(path: string | null): Promise<void> {
    if (isOpeningRef.current) {
      return;
    }
    isOpeningRef.current = true;
    setState({ status: "opening", path });
    try {
      const { answer } =
        path === null
          ? await coreManager.request("pick_folder", null)
          : await coreManager.request("open_recent_folder", { path });
      setState({ status: "idle" });
      if (answer !== null) {
        onOpened(answer);
      }
    } catch (error) {
      const failure = error instanceof CoreError ? error.failure : null;
      logger.error("folder_open_failed", { path, failure, error });
      setState({
        status: "failed",
        message: openingFailureText(path, failure),
      });
    } finally {
      isOpeningRef.current = false;
    }
  }

  return {
    state,
    pickFolder: () => {
      void ufoOpen(null);
    },
    reopenFolder: (path) => {
      void ufoOpen(path);
    },
    dismissFailure: () => {
      setState({ status: "idle" });
    },
  };
}
