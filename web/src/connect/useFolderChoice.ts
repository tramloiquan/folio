//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useCallback, useEffect, useRef, useState } from "react";

import {
  type CallError,
  CoreError,
  CoreManager,
  type OpenedFolder,
} from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

import { folderFailureText } from "./connect_words";
import {
  childPath,
  HOME_PATH,
  matchingNames,
  openedPath,
  openName,
  splitTypedPath,
} from "./typed_text";

const logger = rootLogger.bind({ src: "src/connect/useFolderChoice.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** The wait after the last key before a typed path is listed, in ms. */
const LISTING_DELAY_MS = 300;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the folder step reads and calls. */
export interface FolderChoice {
  readonly typed: string;
  /** The folders of the listing whose names start with what follows the last slash. */
  readonly names: readonly string[];
  /** The full path of the listing on the screen; null before the first one. */
  readonly listedPath: string | null;
  readonly isCut: boolean;
  /** `opening` while an open call runs, and `listing` while a listing runs. */
  readonly status: "ready" | "listing" | "opening";
  /** Why the last listing or opening failed; the list stays at the last folder that listed. */
  readonly message: string | null;
  /** The name of the folder that Open opens, such as `notes`. */
  readonly buttonName: string;
  readonly changeTyped: (text: string) => void;
  readonly stepInto: (name: string) => void;
  readonly open: () => void;
}

/** A listing that the core gave, with the typed folder that asked for it. */
interface Listing {
  readonly requestedParent: string;
  readonly path: string;
  readonly names: readonly string[];
  readonly isCut: boolean;
}

//////////////////////////////////////////////////////////////////////
// USE FOLDER CHOICE HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the folders of a typed path while the operator types, one listing
 *   at a time, and opens the chosen folder
 * - Lists 0.3 seconds after the last key, and at once for a click on a folder
 * - Starts at the home folder, or opens a recent remote folder first and falls
 *   back to its surroundings when that fails
 *
 * @param host - the address of the server, for the words of a failure
 * @param initialPath - the folder of a recent remote folder, or null
 * @param onOpened - takes the folder that the core opened
 * @returns what the step shows, and what its controls call
 * @example
 * Input: useFolderChoice("web-01", null, onOpened), then "/srv/da" typed
 * Output: names ["data"] once /srv is listed, buttonName "da"
 */
export function useFolderChoice(
  host: string,
  initialPath: string | null,
  onOpened: (folder: OpenedFolder) => void,
): FolderChoice {
  const [typed, setTyped] = useState(initialPath ?? "");
  const [listing, setListing] = useState<Listing | null>(null);
  const [status, setStatus] = useState<FolderChoice["status"]>(
    initialPath === null ? "listing" : "opening",
  );
  const [message, setMessage] = useState<string | null>(null);
  /** The folder to list next; the newest typed one replaces an older one. */
  const wantedRef = useRef<string | null>(null);
  const isListingRef = useRef(false);
  const isOpeningRef = useRef(false);
  const isShownRef = useRef(false);
  /** The folder asked for last, so a key inside the same folder lists nothing. */
  const askedParentRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onOpenedRef = useRef(onOpened);

  useEffect(() => {
    onOpenedRef.current = onOpened;
  }, [onOpened]);

  /**
   * - Lists the wanted folder, and again while a newer one is wanted
   *
   * @example
   * Input: wantedRef is "/srv/"
   * Output: the listing holds the folders of /srv, and status is ready
   */
  const ufcList = useCallback(async (): Promise<void> => {
    if (isListingRef.current) {
      return;
    }
    isListingRef.current = true;
    setStatus("listing");
    while (wantedRef.current !== null && isShownRef.current) {
      const parent = wantedRef.current;
      wantedRef.current = null;
      try {
        const { answer } = await coreManager.request("list_remote_folders", {
          path: parent,
        });
        setListing({
          requestedParent: parent,
          path: answer.path,
          names: answer.folder_list,
          isCut: answer.is_cut,
        });
      } catch (error) {
        const failure: CallError | null =
          error instanceof CoreError ? error.failure : null;
        logger.warn("folder_list_failed", { kind: failure?.kind ?? "unknown" });
        setMessage(folderFailureText(failure, parent, host));
      }
    }
    isListingRef.current = false;
    if (!isOpeningRef.current) {
      setStatus("ready");
    }
  }, [host]);

  /**
   * - Asks for a listing of a folder, after the delay or at once
   *
   * @param parent - the folder to list, with its closing slash
   * @param isAtOnce - true for a click, false while the operator types
   * @example
   * Input: ufcAsk("/srv/", false)
   * Output: 0.3 seconds later, /srv is listed, unless a key came before
   */
  const ufcAsk = useCallback(
    (parent: string, isAtOnce: boolean): void => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (parent !== askedParentRef.current) {
        const ask = (): void => {
          timerRef.current = null;
          askedParentRef.current = parent;
          wantedRef.current = parent;
          void ufcList();
        };
        if (isAtOnce) {
          ask();
        } else {
          timerRef.current = setTimeout(ask, LISTING_DELAY_MS);
        }
      }
    },
    [ufcList],
  );

  /**
   * - Opens a folder, and reports it; a failure becomes the message and the
   *   list stays at the last folder that listed
   * - The caller has set the status to `opening`, which a recent folder has from the start
   *
   * @param path - the path to send
   * @param isFirst - true for the recent folder that opens by itself, which lists its surroundings when it fails
   * @example
   * Input: ufcOpen("/srv/data", false), and the account may not read it
   * Output: message "This account cannot open /srv/data."
   */
  const ufcOpen = useCallback(
    async (path: string, isFirst: boolean): Promise<void> => {
      if (isOpeningRef.current) {
        return;
      }
      isOpeningRef.current = true;
      try {
        const { answer } = await coreManager.request("open_remote_folder", {
          path,
        });
        onOpenedRef.current(answer);
      } catch (error) {
        const failure: CallError | null =
          error instanceof CoreError ? error.failure : null;
        logger.warn("folder_open_failed", { kind: failure?.kind ?? "unknown" });
        isOpeningRef.current = false;
        setStatus("ready");
        setMessage(folderFailureText(failure, path, host));
        if (isFirst) {
          ufcAsk(splitTypedPath(path).parent, true);
        }
      }
    },
    [host, ufcAsk],
  );

  useEffect(() => {
    isShownRef.current = true;
    if (initialPath === null) {
      ufcAsk(HOME_PATH, true);
    } else {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the recent folder opens when the step shows, and the call sets state only after it ends
      void ufcOpen(openedPath(initialPath), true);
    }
    return () => {
      isShownRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [initialPath, ufcAsk, ufcOpen]);

  const { parent, prefix } = splitTypedPath(typed);
  const names =
    listing === null
      ? []
      : listing.requestedParent === parent
        ? matchingNames(listing.names, prefix)
        : listing.names;

  return {
    typed,
    names,
    listedPath: listing?.path ?? null,
    isCut: listing?.isCut ?? false,
    status,
    message,
    buttonName: openName(typed, listing?.path ?? null),
    changeTyped: (text) => {
      setTyped(text);
      setMessage(null);
      ufcAsk(splitTypedPath(text).parent, false);
    },
    stepInto: (name) => {
      if (listing !== null) {
        const path = childPath(listing.path, name);
        setTyped(path);
        setMessage(null);
        ufcAsk(path, true);
      }
    },
    open: () => {
      if (!isOpeningRef.current) {
        setStatus("opening");
        setMessage(null);
        void ufcOpen(openedPath(typed), false);
      }
    },
  };
}
