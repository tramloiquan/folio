//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useState } from "react";

import { CoreManager, type RecentFolder } from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/start/useRecentRemoval.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** What the screen says when the core could not save the list. */
const REMOVAL_FAILURE = "Folio could not change the list of recent folders.";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the screen reads and calls. */
export interface RecentRemoval {
  /** The sentence of a removal that failed, or null. */
  readonly failure: string | null;
  readonly removeFolder: (folder: RecentFolder) => void;
  readonly clearFolders: () => void;
  readonly dismissFailure: () => void;
}

//////////////////////////////////////////////////////////////////////
// USE RECENT REMOVAL HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Asks the core to take one recent folder, or all of them, off the list
 * - Changes no list itself: the list comes back from the core as a notice, so
 *   every window shows the one list the settings file holds
 * - The folder itself is never touched, and no call here names more than the
 *   path and the host of a row
 *
 * @returns the failure to show, and what removes
 * @example
 * Input: removeFolder({ path: "/home/an/notes", host: null })
 * Output: the core gets remove_recent_folder, and the next notice has no notes
 */
export function useRecentRemoval(): RecentRemoval {
  const [failure, setFailure] = useState<string | null>(null);

  /**
   * - Runs one request, and keeps the sentence of a failure
   *
   * @param name - the request
   * @param args - its arguments
   * @example
   * Input: "clear_recent_folders", null
   * Output: the list of every window is empty
   */
  async function urrAsk(
    name: "remove_recent_folder" | "clear_recent_folders",
    args: { path: string; host: string | null } | null,
  ): Promise<void> {
    try {
      if (name === "remove_recent_folder" && args !== null) {
        await coreManager.request(name, args);
      } else {
        await coreManager.request("clear_recent_folders", null);
      }
      setFailure(null);
    } catch (error) {
      logger.error("recent_list_not_changed", { name, error });
      setFailure(REMOVAL_FAILURE);
    }
  }

  return {
    failure,
    removeFolder: (folder) => {
      void urrAsk("remove_recent_folder", {
        path: folder.path,
        host: folder.host,
      });
    },
    clearFolders: () => {
      void urrAsk("clear_recent_folders", null);
    },
    dismissFailure: () => {
      setFailure(null);
    },
  };
}
