//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";

import { CoreManager, type OpenedFolder } from "../bridge_client";
import { cssFontFamily, NoticeBar } from "../controls";
import { readCommandKey } from "../frame_link";
import { StartScreen } from "../start";

import styles from "./App.module.css";
import { LaterConnectScreen, LaterReconnectPanel } from "./connect_loader";
import { LaterSettingsPanel } from "./settings_loader";
import type { WindowSession } from "./window_session";
import { LaterWorkspaceScreen } from "./workspace_loader";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** macOS draws the window over its title bar, so the page draws the title strip; a test page has no window. */
const IS_TITLE_STRIP_DRAWN =
  navigator.platform.startsWith("Mac") && new CoreManager().isInWindow();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `App`. */
export interface AppProps {
  readonly session: WindowSession;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the title of a window as the core writes it: the folder, its
 *   server when it has one, and the name of the program
 *
 * @param folder - the open folder, or null
 * @returns the title
 * @example
 * Input: titleOf({ folder_number: 1, path: "/srv/site", host: "web-01" })
 * Output: "site on web-01 — Folio"
 */
function titleOf(folder: OpenedFolder | null): string {
  let title = "Folio";
  if (folder !== null) {
    const name = folder.path.slice(folder.path.lastIndexOf("/") + 1);
    const place = folder.host === null ? "" : ` on ${folder.host}`;
    title = `${name === "" ? folder.path : name}${place} — Folio`;
  }
  return title;
}

//////////////////////////////////////////////////////////////////////
// APP COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a message in the middle of the window
 *
 * @param props - the heading and the sentence
 * @returns the message
 * @example
 * Input: <AppMessage title="Folio" text="Folio could not start this window." />
 * Output: a heading and a line in an alert
 */
function AppMessage({
  title,
  text,
}: {
  readonly title: string;
  readonly text: string;
}): ReactNode {
  return (
    <main className={styles.message}>
      <div className={styles.column} role="alert">
        <h1 className={styles.title}>{title}</h1>
        <p className={styles.text}>{text}</p>
      </div>
    </main>
  );
}

/**
 * - Draws the title strip of macOS: the window title over the top edge, which
 *   moves the window when dragged, as a title bar does
 * - Hidden from a screen reader, which reads the title of the window itself
 *
 * @param props - the title of the window
 * @returns the strip
 * @example
 * Input: <AppTitleStrip title="notes — Folio" />
 * Output: a 28 px strip with the centred title
 */
function AppTitleStrip({ title }: { readonly title: string }): ReactNode {
  return (
    <div
      aria-hidden="true"
      className={styles.titleStrip}
      data-tauri-drag-region
    >
      <span className={styles.titleText} data-tauri-drag-region>
        {title}
      </span>
    </div>
  );
}

/**
 * - Starts the session once, then draws Start, Connect, the workspace of the
 *   open folder, or a plain message, as the session says
 * - Draws the reconnect panel over the workspace of a lost server, and Settings
 *   over any screen
 * - Gives the page and the workspace the font and the page mode of the settings
 * - Shows the notice of a folder that did not open from the menu above it
 * - On Ubuntu runs the keys whose lines the menu bar does not show
 * - On macOS draws the title strip over the top edge of every screen
 *
 * @param props - the session of this window
 * @returns the page of the window
 * @example
 * Input: <App session={session} /> in a window with no folder
 * Output: the Start screen with the recent folders
 */
export function App({ session }: AppProps): ReactNode {
  const {
    state,
    openingFailure,
    reconnectHost,
    font,
    fontSize,
    isPageLight,
    isContentsShown,
    isSettingsShown,
  } = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const workspace = state.status === "workspace" ? state.workspace : null;

  useEffect(() => {
    void session.start();
  }, [session]);

  // After the editor and the shell, which mark a key they used
  useEffect(() => {
    const isMac = navigator.platform.startsWith("Mac");
    const handleKeyDown = (event: KeyboardEvent): void => {
      const command = readCommandKey(event, isMac);
      if (command !== null && session.runKeyCommand(command)) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [session]);

  // The tokens come first, since an open editor measures itself against them
  useLayoutEffect(() => {
    const family = cssFontFamily(font);
    const { style } = document.documentElement;
    style.setProperty("--font-code", family);
    style.setProperty("--text-editor", `${String(fontSize / 16)}rem`);
    workspace?.setFont({ family, sizePx: fontSize });
  }, [font, fontSize, workspace]);

  useEffect(() => {
    workspace?.setPageLight(isPageLight);
  }, [isPageLight, workspace]);

  useEffect(() => {
    workspace?.setContentsShown(isContentsShown);
  }, [isContentsShown, workspace]);

  useLayoutEffect(() => {
    if (IS_TITLE_STRIP_DRAWN) {
      document.documentElement.setAttribute("data-title-strip", "");
    }
  }, []);

  let screen: ReactNode = null;
  switch (state.status) {
    case "loading":
      break;
    case "failed":
      screen = <AppMessage text={state.message} title="Folio" />;
      break;
    case "start":
      screen = (
        <StartScreen
          onConnect={(address, path) => {
            session.openConnect(address, path);
          }}
          onOpened={(folder) => {
            void session.showFolder(folder);
          }}
          recentFolders={state.recentFolders}
        />
      );
      break;
    case "connect":
      screen = (
        <LaterConnectScreen
          initialAddress={state.address}
          initialPath={state.path}
          onCancel={() => {
            session.closeConnect();
          }}
          onOpened={(folder) => {
            void session.showFolder(folder);
          }}
        />
      );
      break;
    case "workspace":
      screen = (
        <LaterWorkspaceScreen
          key={state.workspace.folder.folder_number}
          onReconnect={() => {
            session.openReconnect();
          }}
          workspace={state.workspace}
        />
      );
      break;
  }

  return (
    <>
      {IS_TITLE_STRIP_DRAWN ? (
        <AppTitleStrip title={titleOf(workspace?.folder ?? null)} />
      ) : null}
      {openingFailure === null ? null : (
        <div className={styles.notice}>
          <NoticeBar
            message={openingFailure}
            onDismiss={() => {
              session.dismissOpeningFailure();
            }}
            tone="red"
          />
        </div>
      )}
      {screen}
      {reconnectHost === null ? null : (
        <LaterReconnectPanel
          host={reconnectHost}
          onClose={() => {
            session.closeReconnect();
          }}
          onConnected={() => {
            session.finishReconnect();
          }}
        />
      )}
      {isSettingsShown ? (
        <LaterSettingsPanel
          font={font}
          fontSize={fontSize}
          onClose={() => {
            session.closeSettings();
          }}
        />
      ) : null}
    </>
  );
}
