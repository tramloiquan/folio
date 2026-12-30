//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from "react";

import type { OpenedFolder, RecentFolder } from "../bridge_client";
import {
  bandStyles,
  FileIcon,
  Icon,
  IconButton,
  type IconName,
  NoticeBar,
  Ribbon,
  splitHiddenMarks,
} from "../controls";

import { folderName } from "./folder_opening";
import styles from "./StartScreen.module.css";
import { useFolderOpening } from "./useFolderOpening";
import { useRecentRemoval } from "./useRecentRemoval";
import { useStartHosts } from "./useStartHosts";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A home folder of macOS or Linux at the start of a path, which a row shows as `~`. */
const HOME_PATTERN = /^\/(?:Users|home)\/[^/]+(?=\/|$)/;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `StartScreen`. */
export interface StartScreenProps {
  /** Newest first, as `load_window` gives it. */
  readonly recentFolders: readonly RecentFolder[];
  readonly onOpened: (folder: OpenedFolder) => void;
  /** Show the Connect screen: with its host step when both are null, or with the login to a host, and then that folder. */
  readonly onConnect: (address: string | null, path: string | null) => void;
}

/** Props of `StartScreenRecent`. */
interface StartScreenRecentProps {
  readonly folder: RecentFolder;
  readonly isOpening: boolean;
  readonly onOpen: (folder: RecentFolder) => void;
  /** Takes the row off the list; the folder itself stays where it is. */
  readonly onRemove: (folder: RecentFolder) => void;
}

/** Props of `StartScreenCard`. */
interface StartScreenCardProps {
  readonly title: string;
  readonly line: string;
  readonly iconName: IconName;
  readonly isMain: boolean;
  readonly onClick: () => void;
}

/** Props of `StartScreenHost`. */
interface StartScreenHostProps {
  readonly host: string;
  readonly onConnect: (host: string) => void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Names a row of the recent list, for React and for the focus
 *
 * @param folder - the row
 * @returns the host and the path, which no other row shares
 * @example
 * Input: { path: "/srv/data", host: "web-01" }
 * Output: "web-01\n/srv/data"
 */
function rowKey(folder: RecentFolder): string {
  return `${folder.host ?? ""}\n${folder.path}`;
}

//////////////////////////////////////////////////////////////////////
// START SCREEN COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a name or a path with its hidden characters as codes, on its own
 *   for the direction of writing
 *
 * @param props - the text
 * @returns the text
 * @example
 * Input: <StartScreenText text={"a\u202Etxt"} />
 * Output: a⟨U+202E⟩txt
 */
function StartScreenText({ text }: { readonly text: string }): ReactNode {
  return <bdi>{splitHiddenMarks(text).join("")}</bdi>;
}

/**
 * - Draws a path in the code font, with the home folder as `~`, losing its
 *   middle when the row is too narrow, so its last folder always shows
 *
 * @param props - the path
 * @returns the path in two parts: the head that may shrink, and the last folder
 * @example
 * Input: <StartScreenPath path="/home/an/projects/notes" />
 * Output: "~/projects/" and "notes", shown as "~/proj…/notes" in a narrow row
 */
function StartScreenPath({ path }: { readonly path: string }): ReactNode {
  const shown = path.replace(HOME_PATTERN, "~");
  const cut = shown.lastIndexOf("/") + 1;
  return (
    <span className={styles.path}>
      <span className={styles.pathHead}>
        <StartScreenText text={shown.slice(0, cut)} />
      </span>
      <span className={styles.pathTail}>
        <StartScreenText text={shown.slice(cut)} />
      </span>
    </span>
  );
}

/**
 * - Draws one recent folder: its icon, its name, its path, and its machine,
 *   with a small button that takes the row off the list
 * - **Delete** and **Backspace** on the row do the same as the button
 * - Taking a row off the list never touches the folder, so the button is named
 *   for the list and no word says delete
 *
 * @param props - the folder, whether it is being opened, and what a click and a removal do
 * @returns a list item with the row button and the removal button
 * @example
 * Input: { path: "/srv/data", host: "web-01" }
 * Output: a button "data /srv/data web-01" and a button "Remove from this list"
 */
function StartScreenRecent({
  folder,
  isOpening,
  onOpen,
  onRemove,
}: StartScreenRecentProps): ReactNode {
  const { path, host } = folder;
  const machine = host ?? "This computer";

  /**
   * - Takes the row off the list on Delete or Backspace
   *
   * @param event - the key
   * @example
   * Input: Delete on the row
   * Output: onRemove(folder)
   */
  function handleKey(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onRemove(folder);
    }
  }

  return (
    <li className={styles.item} onKeyDown={handleKey}>
      <button
        aria-busy={isOpening}
        className={styles.row}
        data-row-key={rowKey(folder)}
        onClick={() => {
          onOpen(folder);
        }}
        title={splitHiddenMarks(path).join("")}
        type="button"
      >
        <span className={styles.square}>
          <FileIcon kind="folder" />
        </span>
        <span className={styles.words}>
          <span className={styles.name}>
            <StartScreenText text={folderName(path)} />
          </span>
          <StartScreenPath path={path} />
        </span>
        <span className={styles.machine}>
          <Icon name={host === null ? "laptop" : "server"} />
          {isOpening ? "Opening…" : <StartScreenText text={machine} />}
        </span>
      </button>
      <span className={styles.remove}>
        <IconButton
          iconName="close"
          name="Remove from this list"
          onClick={() => {
            onRemove(folder);
          }}
          tipSide="below"
        />
      </span>
    </li>
  );
}

/**
 * - Draws one host of the SSH settings, which connects on a click
 *
 * @param props - the host, and what a click does
 * @returns a list item with one button
 * @example
 * Input: host "web-01", then a click
 * Output: onConnect("web-01")
 */
function StartScreenHost({ host, onConnect }: StartScreenHostProps): ReactNode {
  return (
    <li className={styles.item}>
      <button
        className={styles.row}
        onClick={() => {
          onConnect(host);
        }}
        type="button"
      >
        <span className={styles.square}>
          <Icon name="server" />
        </span>
        <span className={styles.words}>
          <span className={styles.name}>
            <StartScreenText text={host} />
          </span>
        </span>
        <span className={styles.chevron}>
          <Icon name="chevron_right" />
        </span>
      </button>
    </li>
  );
}

/**
 * - Draws one action card: an icon square, the title, and the line under it
 * - The whole card takes the click; the title names the button and the line
 *   describes it
 *
 * @param props - the words, the icon, whether it is the main action, and what a click does
 * @returns a button
 * @example
 * Input: <StartScreenCard title="Open a folder" line="On this computer" iconName="folder_open" isMain onClick={pick} />
 * Output: the iris card "Open a folder", described as "On this computer"
 */
function StartScreenCard({
  title,
  line,
  iconName,
  isMain,
  onClick,
}: StartScreenCardProps): ReactNode {
  const lineId = useId();
  return (
    <button
      aria-describedby={lineId}
      className={styles.card}
      data-main={isMain}
      onClick={onClick}
      type="button"
    >
      <span className={styles.cardIcon}>
        <Icon name={iconName} />
      </span>
      <span className={styles.cardWords}>
        <span className={styles.cardTitle}>{title}</span>
        <span aria-hidden="true" className={styles.cardLine} id={lineId}>
          {line}
        </span>
      </span>
    </button>
  );
}

/**
 * - Draws the first screen of a window as a title page: the band with the
 *   ribbon and the name, the cards **Open a folder** and **Connect to a
 *   server**, and the recent folders of every machine
 * - With no recent folder, lists the hosts of the SSH settings in their place,
 *   and with neither, a dashed card that says where folders will appear
 * - Shows why a folder did not open in a red bar, and keeps the list
 *
 * @param props - the recent folders, what takes the opened folder, and what connects
 * @returns the screen
 * @example
 * Input: <StartScreen recentFolders={[{ path: "/home/an/notes", host: null }]} onOpened={show} onConnect={connect} />,
 *   then a click on "notes"
 * Output: show({ folder_number: 1, path: "/home/an/notes", host: null })
 */
export function StartScreen({
  recentFolders,
  onOpened,
  onConnect,
}: StartScreenProps): ReactNode {
  const { state, pickFolder, reopenFolder, dismissFailure } =
    useFolderOpening(onOpened);
  const {
    failure,
    removeFolder,
    clearFolders,
    dismissFailure: dismissRemoval,
  } = useRecentRemoval();
  const headingId = useId();
  const screenRef = useRef<HTMLElement>(null);
  /** The row that gets the focus once the list changes, or "" for the first card. */
  const nextFocusRef = useRef<string | null>(null);
  const hasRecent = recentFolders.length > 0;
  const hosts = useStartHosts(!hasRecent);

  // The list changes when the core's notice comes, so the focus moves then
  useEffect(() => {
    const wanted = nextFocusRef.current;
    if (wanted !== null) {
      nextFocusRef.current = null;
      const rows = [
        ...(screenRef.current?.querySelectorAll<HTMLElement>(
          "[data-row-key]",
        ) ?? []),
      ];
      const row = rows.find((element) => element.dataset.rowKey === wanted);
      const card =
        screenRef.current?.querySelector<HTMLElement>("[data-main='true']");
      (row ?? card)?.focus();
    }
  }, [recentFolders]);

  /**
   * - Takes a row off the list, and keeps the focus in the list by naming
   *   the row that gets it: the next one, or the one above for the last row
   *
   * @param folder - the row
   * @example
   * Input: the second of three rows
   * Output: remove_recent_folder, and the third row gets the focus when the list changes
   */
  function handleRemove(folder: RecentFolder): void {
    const index = recentFolders.findIndex(
      (row) => rowKey(row) === rowKey(folder),
    );
    const neighbour = recentFolders[index + 1] ?? recentFolders[index - 1];
    nextFocusRef.current = neighbour === undefined ? "" : rowKey(neighbour);
    removeFolder(folder);
  }

  /**
   * - Takes every row off the list, and puts the focus on the first card
   *
   * @example
   * Input: a click on Clear all
   * Output: clear_recent_folders, and Open a folder gets the focus
   */
  function handleClear(): void {
    nextFocusRef.current = "";
    clearFolders();
  }

  /**
   * - Opens a folder of this computer here, and connects for one of a server
   *
   * @param folder - the clicked folder
   * @example
   * Input: { path: "/srv/data", host: "web-01" }
   * Output: onConnect("web-01", "/srv/data")
   */
  function handleRecent(folder: RecentFolder): void {
    if (folder.host === null) {
      reopenFolder(folder.path);
    } else {
      onConnect(folder.host, folder.path);
    }
  }

  let list: ReactNode = null;
  if (hasRecent) {
    list = (
      <section aria-labelledby={headingId}>
        <div className={styles.headingLine}>
          <h2 className={styles.heading} id={headingId}>
            Recent folders
          </h2>
          <button className={styles.clear} onClick={handleClear} type="button">
            Clear all
          </button>
        </div>
        <ul className={styles.list}>
          {recentFolders.map((folder) => (
            <StartScreenRecent
              folder={folder}
              isOpening={
                state.status === "opening" &&
                folder.host === null &&
                state.path === folder.path
              }
              key={rowKey(folder)}
              onOpen={handleRecent}
              onRemove={handleRemove}
            />
          ))}
        </ul>
      </section>
    );
  } else if (hosts !== null && hosts.length > 0) {
    list = (
      <section aria-labelledby={headingId}>
        <h2 className={styles.heading} id={headingId}>
          Hosts of your SSH settings
        </h2>
        <ul className={styles.list}>
          {hosts.map((host) => (
            <StartScreenHost
              host={host}
              key={host}
              onConnect={(chosen) => {
                onConnect(chosen, null);
              }}
            />
          ))}
        </ul>
      </section>
    );
  } else if (hosts !== null) {
    list = (
      <p className={styles.empty}>
        <Icon name="folder" />
        Folders you open appear here
      </p>
    );
  }

  return (
    <main className={styles.screen} ref={screenRef}>
      <div className={[bandStyles.band, styles.band].join(" ")}>
        <div className={styles.bandColumn}>
          <span className={[bandStyles.ribbon, styles.ribbon].join(" ")}>
            <Ribbon size="start" />
          </span>
          <h1 className={styles.title}>Folio</h1>
          <p className={styles.line}>
            Code and documents, on this computer or on a server.
          </p>
        </div>
      </div>
      <div className={styles.column}>
        <div className={styles.cards}>
          <StartScreenCard
            iconName="folder_open"
            isMain
            line="On this computer"
            onClick={pickFolder}
            title="Open a folder"
          />
          <StartScreenCard
            iconName="server"
            isMain={false}
            line="Over SSH"
            onClick={() => {
              onConnect(null, null);
            }}
            title="Connect to a server"
          />
        </div>
        {state.status === "failed" ? (
          <NoticeBar
            message={state.message}
            onDismiss={dismissFailure}
            tone="red"
          />
        ) : null}
        {failure === null ? null : (
          <NoticeBar message={failure} onDismiss={dismissRemoval} tone="red" />
        )}
        {list}
      </div>
    </main>
  );
}
